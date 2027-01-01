import asyncio
import base64
import inspect
import json
import re
import shlex
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

from pydantic.dataclasses import dataclass
from astrbot.api import FunctionTool, logger
from astrbot.api.event import MessageChain
from astrbot.api.message_components import File, Record
from astrbot.api.star import Star, StarTools

try:  # AstrBot >= 4.30
    from astrbot.api.agents import AstrAgentContext, ContextWrapper, TextPart
except ImportError:  # 4.29
    from astrbot.core.agent.run_context import ContextWrapper
    from astrbot.core.astr_agent_context import AstrAgentContext
    from astrbot.core.agent.message import TextPart

try:  # the event listener registry, wherever this build exports it
    from astrbot.api.event import filter as event_filter
except ImportError:
    from astrbot.api import filter as event_filter

try:  # AstrBot >= 4.30 plugin Web API
    from astrbot.api.web import error_response, json_response, request as web_request
except ImportError:  # 4.29: the documented Quart compatibility surface
    from quart import jsonify, request as web_request

    def json_response(value):
        return jsonify(value)

    def error_response(message, status_code=400):
        return jsonify({'error': message}), status_code

try:  # AstrBot >= 4.30 programmatic agent wakeup
    from astrbot.core.agent_wakeup import wake_main_agent
except ImportError:  # 4.29
    wake_main_agent = None

try:  # Optional on builds that predate exported AgentSessionRef; never disable wakeup with it.
    from astrbot.api.agents import AgentSessionRef
except ImportError:
    AgentSessionRef = None

try:  # AstrBot >= 4.30 background task tracking & stop signal
    from astrbot.core.utils.active_event_registry import active_event_registry
except ImportError:  # 4.29
    active_event_registry = None

PLUGIN = 'astrbot_plugin_dclilt'
ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
import node_runtime  # noqa: E402  (bundled alongside main.py in the plugin package)

CLI = ROOT / 'vendor' / 'bin' / 'svs.mjs'
API = ROOT / 'vendor' / 'bin' / 'svs-api.mjs'
SEED = ROOT / 'vendor' / 'bin' / 'seed.mjs'

WRITE_OPS = frozenset({'edit', 'score.save', 'canvas.save', 'delete', 'create', 'config.save', 'media.clear'})

# Ops that spend external synthesis quota without mutating the library: they
# still require a logged-in dashboard user (or allow_writes), but skip self.lock
# so omni-score's multi-lane prewarm queue is not serialized by Python.
SYNTH_RPC_OPS = frozenset({'segment.render', 'segment.predict'})

# Web RPC ops that only read the library or ask external services. They skip the
# lock so a slow quota probe or segment render cannot hold up library edits.
# `canvases` / `canvas.get` are public read-only like `songs` / `song`; writes
# (`canvas.save`, `score.save`) and `segment.render` / `segment.predict` still require login.
UNLOCKED_RPC_OPS = frozenset({
    'capabilities', 'songs', 'song', 'export.midi', 'config.get', 'voicebanks', 'lexicon', 'usage', 'media.usage',
    'canvases', 'canvas.get', 'segment.render', 'segment.predict', 'runtime.status', 'runtime.ensure',
})

# Web RPC ops that change host runtime state and need a logged-in dashboard user
# (or allow_writes); they skip self.lock because they hold their own download lock.
ADMIN_RPC_OPS = frozenset({'runtime.ensure'})

# `svs` commands that never write the library. They skip the lock so a model's
# parallel reads really run in parallel; everything else is serialized because
# two `svs` processes rewriting library.json at once would lose one edit.
READ_COMMANDS = frozenset({
    ('help', ''), ('caps', ''), ('version', ''), ('usage', ''),
    ('song', 'list'), ('song', 'show'), ('song', 'brief'),
    ('lyrics', 'show'), ('notes', 'show'), ('annotations', 'show'),
})


JOB_ID_RE = re.compile(r'^[A-Za-z0-9_-]+$')


def _is_read_command(command):
    """True when a `svs` command string cannot write the library."""
    parts = [part for part in str(command or '').split() if not part.startswith('-')]
    if not parts:
        return True  # an empty command prints help
    if parts[0] == 'audio':
        return True
    if parts[0] == 'guide':
        return len(parts) < 2 or parts[1] not in ('install', 'remove')
    return (parts[0], parts[1] if len(parts) > 1 else '') in READ_COMMANDS


def _parse_audio_command(command):
    """Parse an `svs` CLI command if it invokes `audio`; else return None."""
    text = str(command or '').strip()
    if not text:
        return None
    try:
        tokens = shlex.split(text)
    except ValueError as exc:
        if text.split(None, 1)[0] == 'audio':
            return f'svs audio 命令格式错误：{exc}'
        return None
    if not tokens or tokens[0] != 'audio':
        return None
    positionals = []
    mode = 'voice'
    index = 1
    while index < len(tokens):
        token = tokens[index]
        if token == '--':
            positionals.extend(tokens[index + 1:])
            break
        if token == '--json':
            index += 1
            continue
        if token == '--mode':
            if index + 1 >= len(tokens):
                return 'svs audio --mode 需要值："voice" 或 "file"。'
            mode = tokens[index + 1]
            index += 2
            continue
        if token.startswith('--mode='):
            mode = token.split('=', 1)[1]
            index += 1
            continue
        if token.startswith('--'):
            return f'svs audio 不支持参数 {token}；用法：audio <jobId> [--mode voice|file]'
        positionals.append(token)
        index += 1
    if mode not in ('voice', 'file'):
        return 'svs audio --mode 只支持 "voice" 或 "file"。'
    if len(positionals) > 1:
        return '用法：audio <jobId> [--mode voice|file]'
    return {'jobId': positionals[0] if positionals else '', 'mode': mode}


# Mirrors the library's default maxMidiBytes; the bridge enforces the real one.
SCORE_LIMIT = 50 * 1024 * 1024


class BridgeError(RuntimeError):
    """A business failure from the Node bridge, with a transport-neutral code."""

    def __init__(self, message, code='internal'):
        super().__init__(message)
        self.code = code


async def _read_json_body():
    """Read the JSON body through either the AstrBot or the Quart request API."""
    json_api = getattr(web_request, 'json', None)
    if json_api is not None:
        try:
            value = json_api(default={})
        except Exception:
            value = None
        if inspect.isawaitable(value):
            value = await value
        if isinstance(value, dict):
            return value
    getter = getattr(web_request, 'get_json', None)
    if getter is not None:
        value = getter(force=True, silent=True)
        if inspect.isawaitable(value):
            value = await value
        if isinstance(value, dict):
            return value
    return {}


async def _read_files():
    files = getattr(web_request, 'files', None)
    if files is None:
        return {}
    value = files() if callable(files) else files
    if inspect.isawaitable(value):
        value = await value
    return value or {}


def _web_username():
    return getattr(web_request, 'username', None)


def _score_files(chain):
    """Every File segment in the chain; format detection belongs to importers, not suffixes."""
    return [seg for seg in chain if isinstance(seg, File) or seg.__class__.__name__ == 'File']


def _read_capped(path):
    if path.stat().st_size > SCORE_LIMIT:
        raise ValueError(f'文件超过 {SCORE_LIMIT // 1024 // 1024} MB 上限')
    return path.read_bytes()


def _fetch_capped(url):
    with urllib.request.urlopen(url, timeout=60) as response:  # noqa: S310 — the URL comes from the platform adapter
        data = response.read(SCORE_LIMIT + 1)
    if len(data) > SCORE_LIMIT:
        raise ValueError(f'文件超过 {SCORE_LIMIT // 1024 // 1024} MB 上限')
    return data


def _http_url(value):
    """A syntactically valid http(s) URL, or '' (NapCat can emit http://undefined:undefined...)."""
    text = str(value or '')
    if not text.startswith(('http://', 'https://')):
        return ''
    try:
        parts = urllib.parse.urlsplit(text)
        parts.port  # raises ValueError on non-numeric or out-of-range ports
        host = parts.hostname or ''
    except ValueError:
        return ''
    return text if host and host != 'undefined' else ''


def _onebot_file_id(message, seg):
    """The raw OneBot file_id behind an AstrBot File segment, when present."""
    raw = getattr(message, 'raw_message', None)
    getter = getattr(raw, 'get', None)
    items = getter('message') if callable(getter) else getattr(raw, 'message', None)
    if not isinstance(items, list):
        return ''
    files = [item for item in items
             if isinstance(item, dict) and item.get('type') == 'file']
    name = str(getattr(seg, 'name', '') or '')
    for item in files:
        data = item.get('data') or {}
        if name and name in (data.get('file'), data.get('file_name')):
            return str(data.get('file_id') or '')
    return str((files[0].get('data') or {}).get('file_id') or '') if files else ''


def _sung_receipt(data, lines):
    """What was actually rendered, in one short line a model can check itself.

    Three facts are enough to tell a real render from a stub: which lines came
    back, how many notes were sung, and how long the audio is. A flat syllable
    sequence has no line numbers, and a pending block has no audio, so each part
    is dropped rather than printed empty.
    """
    span = None
    if isinstance(lines, list):
        numbers = sorted({entry['line'] for entry in lines
                          if isinstance(entry, dict) and isinstance(entry.get('line'), int)})
        if numbers:
            span = f'第 {numbers[0]} 行' if numbers[0] == numbers[-1] else f'第 {numbers[0]}–{numbers[-1]} 行'
    notes = data.get('notes')
    seconds = data.get('seconds')
    facts = [part for part in [
        span,
        f'{notes} 个音符' if isinstance(notes, int) else '',
        f'{seconds:.1f}s 音频' if isinstance(seconds, (int, float)) else '',
    ] if part]
    return '，'.join(facts)


def _session_of(agent):
    """Host-level session id for canvas isolation (AstrBot unified_msg_origin)."""
    event = getattr(agent, 'event', None) if agent is not None else None
    umo = getattr(event, 'unified_msg_origin', None) if event is not None else None
    return str(umo) if umo else None


def _chat_context(agent):
    """(is_group, is_admin) of the calling chat event, used to tailor credential guidance."""
    event = getattr(agent, 'event', None) if agent is not None else None
    message = getattr(event, 'message_obj', None) if event is not None else None
    group_id = getattr(message, 'group_id', None) if message is not None else None
    umo = str(getattr(event, 'unified_msg_origin', '') or '').lower() if event is not None else ''
    is_group = bool(group_id) or (':group' in umo or 'groupmessage' in umo)
    role = str(getattr(event, 'role', '') or '').lower() if event is not None else ''
    is_admin = role in ('admin', 'administrator', 'owner')
    return is_group, is_admin


def _error_excerpt(value, home=None):
    """Trim stderr/job error text, keeping full guidance for credential errors."""
    detail = str(value or '')
    if home is not None:
        detail = detail.replace(str(home), '<svs>')
    limit = 2000 if ('[MISSING_CREDENTIAL]' in detail or '[INVALID_CREDENTIAL]' in detail) else 300
    return detail[:limit]


def _wake_session(agent):
    """Main runtime conversation to wake after a background job.

    A subagent's agent_session is its own native conversation, which the main
    runtime refuses to open; wake the owning main conversation instead.
    """
    session = getattr(agent, 'agent_session', None)
    if session is None or not getattr(agent, 'is_subagent', False):
        return session
    scope = getattr(agent, 'subagent_scope', None)
    conversation_id = getattr(scope, 'conversation_id', None)
    if not conversation_id or AgentSessionRef is None:
        return None
    return AgentSessionRef(session.runtime, conversation_id)


@dataclass
class SvsTool(FunctionTool[AstrAgentContext]):
    plugin: Any = None
    # 4.29 has no per-tool timeout; declaring it keeps the constructor valid there.
    execution_timeout: float | None = None

    async def call(self, context: ContextWrapper[AstrAgentContext], **kwargs):
        return await self.plugin.invoke(self.name, kwargs, context.context)


class SingingPlugin(Star):
    """Expose the shared `svs` tool catalog to AstrBot.

    `svs_sing` validates synchronously, returns a registered `jobId` immediately,
    renders in the background into `media/<jobId>.<ext>`, and wakes the main
    agent when settled so the model decides how to deliver via `svs` (`audio <jobId>`).
    """

    def __init__(self, context, config=None):
        super().__init__(context)
        cfg = config if isinstance(config, dict) else {}
        self._configured_node = str(cfg.get('node_path') or 'node').strip() or 'node'
        self.home = StarTools.get_data_dir(PLUGIN).resolve()
        self._node_lock = None
        self._node_info = None
        self.node = self._quick_node_path()
        self.wait = self._clamp(cfg.get('wait_ms'), 90_000, 1_000, 2_147_483_647)
        self.writes = cfg.get('allow_writes') is True
        self.lock = asyncio.Lock()
        self.active = set()
        self.tasks = set()
        self.jobs = {}
        self.closed = False
        self.names = set()
        self.seen = set()
        self._seed_examples()

        specs = json.loads((ROOT / 'catalog.json').read_text(encoding='utf-8'))
        tools = []
        for spec in specs:
            name = spec['name']
            # Melody generation and canvas edits write into the session's canvas
            # scratch files, so like the other write verbs they need allow_writes.
            # svs_canvas_read is read-only and stays available without allow_writes.
            if name in ('svs_melody', 'svs_canvas', 'svs_canvas_edit') and not self.writes:
                continue
            # Tool descriptions and schemas come straight from the shared core
            # catalog (catalog.json); only the read-only hint is appended here.
            if name == 'svs' and not self.writes:
                spec['description'] += (
                    '（当前曲库只读：写曲库命令不可用；可用 song list/song brief/lyrics show/notes show 查询，'
                    '用 audio <jobId> 发送音频。）'
                )
            if name == 'svs_melody':
                timeout = max(120, self.wait / 1000 + 15)
            elif name in ('svs_canvas', 'svs_canvas_read', 'svs_canvas_edit'):
                timeout = 60
            else:
                timeout = 60 if (name != 'svs_sing' or wake_main_agent is not None) else self.wait / 1000 + 15
            tools.append(SvsTool(name=name, description=spec['description'],
                                 parameters=spec['parameters'], plugin=self,
                                 execution_timeout=timeout))
            self.names.add(name)
        context.add_llm_tools(*tools)
        register_web_api = getattr(context, 'register_web_api', None)
        if callable(register_web_api):
            register_web_api(f'/{PLUGIN}/rpc', self.web_rpc, ['POST'], 'SVS library RPC')
            register_web_api(f'/{PLUGIN}/analyze', self.web_analyze, ['POST'], 'SVS score analysis')
        else:
            logger.info('SVS: plugin Web APIs are unavailable on this AstrBot; the library page is disabled')
        logger.info('SVS ready: %s tools, data %s, writes %s', len(tools), self.home, self.writes)

    def _quick_node_path(self):
        """Best-effort sync Node resolution (no network download) for early seeding."""
        found = node_runtime.find_usable_node(self.home, configured=self._configured_node)
        if found is not None:
            self._node_info = found
            return found['node']
        return self._configured_node

    def _seed_examples(self):
        """Run the one-off seed script before tools run.

        `svs` also seeds on first use, but seeding once at plugin load keeps
        that write ahead of the parallel read-only tool calls that skip the lock.
        """
        self._run_seed_sync(self.node)

    def _run_seed_sync(self, node_path):
        if (self.home / 'library.json').exists():
            return
        try:
            subprocess.run(
                [str(node_path), str(SEED), '--data-dir', str(self.home)],
                capture_output=True, timeout=60, check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            logger.warning('SVS: example seeding skipped (%s)', type(exc).__name__)

    async def ensure_node(self, refresh=False):
        """Resolve a working Node >= 22.19, auto-downloading a private copy if needed.

        Download time is spent here (outside the CLI's synthesis `wait_ms`), so a
        slow first download never gets misreported as a synthesis timeout.
        """
        cached = self._node_info
        if not refresh and cached is not None and Path(cached['node']).is_file():
            return cached['node']
        if self._node_lock is None:
            self._node_lock = asyncio.Lock()
        async with self._node_lock:
            if not refresh and self._node_info is not None and Path(self._node_info['node']).is_file():
                return self._node_info['node']
            try:
                info = await asyncio.to_thread(
                    node_runtime.ensure_node,
                    self.home,
                    configured=self._configured_node,
                    allow_download=True,
                    timeout_seconds=240,
                    log=lambda message: logger.info('SVS runtime: %s', message),
                )
            except Exception as exc:
                detail = str(exc).replace(str(self.home), '<svs>')[:400]
                raise RuntimeError(
                    '找不到可用的 Node.js（需要 >= 22.19），自动下载便携运行时也未成功：' + detail
                    + '。请勿让用户反复重试唱歌。请告诉管理员任选其一：在「DClilt 曲库 → 合成服务设置」点'
                      '「检测/修复运行环境」重试自动下载；或在 AstrBot 运行环境（容器内）安装 Node.js >= 22.19，'
                      '并在插件配置 node_path 填绝对路径后重载插件。'
                ) from exc
            self._node_info = info
            self.node = info['node']
            if not (self.home / 'library.json').exists():
                await asyncio.to_thread(self._run_seed_sync, info['node'])
            return info['node']

    async def _runtime_status(self, refresh=False):
        if not refresh:
            info = await asyncio.to_thread(
                node_runtime.find_usable_node, self.home, configured=self._configured_node,
            )
            if info is not None:
                self._node_info = info
                self.node = info['node']
                return info
            return {
                'ok': False, 'node': '', 'version': '', 'source': 'missing', 'minVersion': '22.19',
                'message': '未找到 Node.js >= 22.19，可点击「检测/修复运行环境」自动下载便携运行时',
            }
        try:
            node_path = await self.ensure_node(refresh=True)
        except RuntimeError as exc:
            return {
                'ok': False, 'node': '', 'version': '', 'source': 'missing', 'minVersion': '22.19',
                'message': str(exc),
            }
        info = self._node_info or {}
        return {
            'ok': True, 'node': node_path, 'version': info.get('version', ''),
            'source': info.get('source', 'managed'), 'minVersion': '22.19',
            'message': info.get('message', 'Node.js 运行时可用'),
        }

    def _tailor_failure(self, message, agent):
        """Adapt missing/rejected credential failures to group vs private/admin context."""
        text = str(message or '')
        missing = '[MISSING_CREDENTIAL]' in text
        invalid = '[INVALID_CREDENTIAL]' in text
        if not (missing or invalid):
            return text
        is_group, is_admin = _chat_context(agent)
        if is_group and not is_admin:
            reason = '还没配置好声音服务 Token 或声库' if missing else '的声音服务 Token 已失效或被拒绝'
            return (
                f'唱歌服务{reason}。请停止重试，也切勿在群里向群友索要 Token。'
                '请简短回复用户：唱歌功能的声音服务凭证尚未就绪，请 bot 主或管理员登录 AstrBot WebUI 的'
                '「DClilt 曲库 → 合成服务设置」配置/更新 API Key 并确认声库（普通群友无需注册）。'
            )
        return text

    @staticmethod
    def _clamp(value, fallback, low, high):
        try:
            number = int(value)
        except (TypeError, ValueError):
            return fallback
        return max(low, min(number, high))

    async def run(self, name, args, session=None):
        if self.closed:
            raise RuntimeError('插件已关闭')
        node_path = await self.ensure_node()
        cmd = [node_path, str(CLI), '--data-dir', str(self.home), 'tool', name]
        if session:
            cmd += ['--session', str(session)]
        if name in ('svs_sing', 'svs_melody'):
            cmd += ['--wait', str(self.wait)]
        elif not self.writes:
            cmd.append('--read-only')
        proc = await asyncio.create_subprocess_exec(*cmd, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.active.add(proc)
        try:
            if self.closed:
                raise RuntimeError('插件已关闭')
            payload = json.dumps(args, ensure_ascii=False).encode('utf-8')
            out, err = await asyncio.wait_for(proc.communicate(payload), self.wait / 1000 + 5)
            if proc.returncode and not out:
                detail = _error_excerpt(err.decode('utf-8', 'replace'), self.home)
                raise RuntimeError(detail or f'exit code {proc.returncode}')
            try:
                return json.loads(out)
            except json.JSONDecodeError:
                raise RuntimeError('svs 返回了无法解析的结果') from None
        finally:
            self.active.discard(proc)
            if proc.returncode is None:
                proc.kill()
                await proc.wait()

    def _can_write(self):
        """Writes need a logged-in dashboard user, or the explicit admin flag."""
        return bool(_web_username()) or self.writes

    async def _api(self, op, **fields):
        """Run one JSON op through the Node bridge; raise BridgeError on failure."""
        if self.closed:
            raise BridgeError('插件已关闭。', 'closed')
        try:
            node_path = await self.ensure_node()
        except RuntimeError as exc:
            raise BridgeError(str(exc), 'node-missing') from exc
        payload = json.dumps({'op': op, **fields}, ensure_ascii=False).encode('utf-8')
        command = [node_path, str(API), '--data-dir', str(self.home)]
        try:
            proc = await asyncio.create_subprocess_exec(
                *command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except FileNotFoundError as exc:
            raise BridgeError('找不到 Node.js，请检查插件配置 node_path。', 'node-missing') from exc
        self.active.add(proc)
        try:
            # `segment.render` / `segment.predict` are bounded to 100s inside bin/svs-api.mjs, so this
            # 120s wait stays a safety net instead of racing the provider timeout.
            out, err = await asyncio.wait_for(proc.communicate(payload), 120)
        except asyncio.TimeoutError as exc:
            raise BridgeError('SVS 桥接超时。', 'timeout') from exc
        finally:
            self.active.discard(proc)
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        text = out.decode('utf-8', 'replace').strip()
        if text == '':
            detail = err.decode('utf-8', 'replace').replace(str(self.home), '<svs>')[:300]
            raise BridgeError(detail or f'Node 桥接退出码 {proc.returncode}', 'bridge')
        try:
            body = json.loads(text)
        except json.JSONDecodeError as exc:
            raise BridgeError('SVS 桥接返回了无法解析的结果。', 'bridge') from exc
        if not isinstance(body, dict) or body.get('ok') is not True:
            error = body.get('error') if isinstance(body, dict) else None
            message = error.get('message') if isinstance(error, dict) else 'SVS 请求失败'
            code = error.get('code') if isinstance(error, dict) else 'bridge'
            raise BridgeError(str(message or 'SVS 请求失败'), str(code or 'internal'))
        return body.get('value')

    async def _rpc(self, op, payload):
        if op == 'runtime.status':
            return await self._runtime_status(refresh=False)
        if op == 'runtime.ensure':
            return await self._runtime_status(refresh=True)
        if op == 'capabilities':
            value = dict(await self._api('capabilities') or {})
            value['songEditor'] = {
                **(value.get('songEditor') or {}),
                'syllableEdits': True, 'annotations': True, 'languages': True,
                'scoreEditor': True, 'canvases': True, 'segmentRender': True,
            }
            value['writable'] = self._can_write()
            return value
        if op == 'songs':
            return await self._api('songs')
        if op == 'song':
            return await self._api('song', id=payload.get('id'))
        if op == 'export.midi':
            return await self._api('export.midi', id=payload.get('id'))
        if op == 'edit':
            return await self._api('edit', id=payload.get('id'), patch=payload.get('patch') or {})
        if op == 'delete':
            return await self._api('delete', id=payload.get('id'))
        if op == 'preview':
            return await self._api('preview', body=payload.get('body') or {})
        if op == 'canvases':
            return await self._api('canvases')
        if op == 'canvas.get':
            return await self._api('canvas.get', key=payload.get('key'))
        if op == 'canvas.save':
            return await self._api('canvas.save', key=payload.get('key'), patch=payload.get('patch') or {})
        if op == 'score.save':
            return await self._api('score.save', id=payload.get('id'), patch=payload.get('patch') or {})
        if op == 'segment.render':
            return await self._api('segment.render', body=payload.get('body') or {})
        if op == 'segment.predict':
            return await self._api('segment.predict', body=payload.get('body') or {})
        if op == 'create':
            return await self._api('create', body=payload.get('body') or {})
        if op == 'config.get':
            return await self._api('config.get')
        if op == 'config.save':
            return await self._api('config.save', patch=payload.get('patch') or {})
        if op == 'voicebanks':
            provider_id = payload.get('providerId')
            if isinstance(provider_id, str) and provider_id != '':
                return await self._api('voicebanks', providerId=provider_id)
            return await self._api('voicebanks')
        if op == 'lexicon':
            language = payload.get('language')
            if isinstance(language, str) and language != '':
                return await self._api('lexicon', language=language)
            return await self._api('lexicon')
        if op == 'usage':
            provider_id = payload.get('providerId')
            if isinstance(provider_id, str) and provider_id != '':
                return await self._api('usage', providerId=provider_id)
            return await self._api('usage')
        if op == 'media.usage':
            return await self._api('media.usage')
        if op == 'media.clear':
            return await self._api('media.clear')
        raise BridgeError(f'未知操作 {op!r}。', 'invalid')

    async def web_rpc(self):
        """One JSON-RPC-style endpoint for the shared library page."""
        try:
            payload = await _read_json_body()
            op = payload.get('op')
            if not isinstance(op, str) or op == '':
                raise BridgeError('缺少 op。', 'invalid')
            if (op in WRITE_OPS or op in SYNTH_RPC_OPS or op in ADMIN_RPC_OPS) and not self._can_write():
                if op in SYNTH_RPC_OPS:
                    raise BridgeError('需要登录 AstrBot WebUI（或开启 allow_writes）后才能发起合成试听。', 'unauthorized')
                if op in ADMIN_RPC_OPS:
                    raise BridgeError('需要登录 AstrBot WebUI（或开启 allow_writes）后才能修复运行环境。', 'unauthorized')
                raise BridgeError('需要登录 AstrBot WebUI（或开启 allow_writes）后才能修改曲库。', 'unauthorized')
            if op in UNLOCKED_RPC_OPS:
                value = await self._rpc(op, payload)
            else:
                async with self.lock:
                    value = await self._rpc(op, payload)
            return json_response({'ok': True, 'value': value})
        except BridgeError as exc:
            return json_response({'ok': False, 'error': {'code': exc.code, 'message': str(exc)}})
        except Exception as exc:
            logger.exception('SVS web RPC failed')
            return error_response(f'SVS 桥接失败：{type(exc).__name__}', status_code=500)

    async def web_analyze(self):
        """Upload one score file, analyze it and answer with the candidate list."""
        target = None
        try:
            if not self._can_write():
                raise BridgeError('需要登录 AstrBot WebUI（或开启 allow_writes）后才能导入曲谱。', 'unauthorized')
            files = await _read_files()
            upload = files.get('file') if hasattr(files, 'get') else None
            if upload is None:
                raise BridgeError('缺少曲谱文件。', 'invalid')
            raw_name = getattr(upload, 'filename', None) or getattr(upload, 'name', None) or 'upload.mid'
            name = Path(str(raw_name)).name or 'upload.mid'
            suffix = Path(name).suffix or '.mid'
            folder = self.home / 'uploads'
            folder.mkdir(parents=True, exist_ok=True)
            target = folder / f'{uuid.uuid4().hex}{suffix}'
            await upload.save(target)
            async with self.lock:
                value = await self._api('analyze', file=str(target), name=name)
            return json_response({'ok': True, 'value': value})
        except BridgeError as exc:
            return json_response({'ok': False, 'error': {'code': exc.code, 'message': str(exc)}})
        except Exception as exc:
            logger.exception('SVS score analysis failed')
            return error_response(f'SVS 曲谱分析失败：{type(exc).__name__}', status_code=500)
        finally:
            if target is not None:
                try:
                    target.unlink()
                except OSError:
                    pass

    @event_filter.event_message_type(event_filter.EventMessageType.ALL)
    async def score_upload_message(self, event):
        """Put the score hint into the message text before the pipeline runs.

        AstrBot >= 4.30 steers a message that arrives while a turn is running
        into that active turn. Such input never reaches on_llm_request, so the
        hint has to travel in the message text itself (which is also what the
        steered follow-up carries).
        """
        try:
            block = await self.score_hint(event)
        except Exception:
            logger.exception('SVS: score hint failed')
            return
        if block is None:
            return
        event.set_extra('svs_score_hint', block)
        current = str(getattr(event, 'message_str', '') or '')
        merged = f'{current}\n{block}' if current.strip() else block
        event.message_str = merged
        message = getattr(event, 'message_obj', None)
        if message is not None and hasattr(message, 'message_str'):
            message.message_str = merged

    @event_filter.on_llm_request()
    async def score_upload(self, event, req):
        """Offer score files sent with the message to the model as handles.

        The model never sees bytes: each upload is analyzed once and the
        request carries the sha256 handle plus the candidate lines, so learning
        is just "svs import learn <sha> <candidateId>" after the user chooses.
        """
        block = None
        getter = getattr(event, 'get_extra', None)
        if callable(getter):
            block = getter('svs_score_hint')
        if block is None:
            try:
                block = await self.score_hint(event)
            except Exception:
                logger.exception('SVS: score hint failed')
                return
        if block is None:
            return
        if block in str(getattr(req, 'prompt', '') or ''):
            return  # the message text already carries the hint
        parts = getattr(req, 'extra_user_content_parts', None)
        if not hasattr(parts, 'append'):
            logger.info('SVS: this agent cannot carry the score hint (no extra_user_content_parts)')
            return
        parts.append(TextPart(text=block))

    async def score_hint(self, event):
        """The context block for a message's score files, or None."""
        message = getattr(event, 'message_obj', None)
        chain = getattr(message, 'message', None) if message is not None else None
        if not chain:
            return None
        files = _score_files(chain)
        if not files:
            return None
        key = str(getattr(message, 'message_id', '') or '')
        if key != '':
            if key in self.seen:
                return None
            self.seen.add(key)
            if len(self.seen) > 64:
                self.seen.clear()
        blocks = []
        for seg in files:
            name = Path(str(getattr(seg, 'name', '') or 'upload')).name or 'upload'
            if not self.writes:
                if not self._local_score_path(seg) and not _http_url(getattr(seg, 'url', '')):
                    seg.url = ''
                blocks.append(f'[SVS] 收到文件 {name}，但曲库当前只读（未开启 allow_writes），无法学习新曲。')
                continue
            try:
                data = await self._score_bytes(seg)
                if data is None:
                    data = await self._recover_score_file(event, seg, name)
            except ValueError as exc:
                if not self._local_score_path(seg):
                    seg.url = ''
                blocks.append(f'[SVS] 收到文件 {name}，但{exc}。')
                continue
            if data is None:
                # AstrBot pre-downloads every File before the LLM call; leaving a
                # dead URL on the segment would fail the whole turn.
                if not self._local_score_path(seg):
                    seg.url = ''
                blocks.append(f'[SVS] 收到文件 {name}，但读不到文件内容；可以在「SVS 曲库」页面手动上传。')
                continue
            blocks.append(await self._score_block(name, data))
        return '\n'.join(blocks) if blocks else None

    @staticmethod
    def _local_score_path(seg):
        raw = str(getattr(seg, 'file_', None) or '')
        if raw == '' and not hasattr(seg, 'file_'):
            raw = str(getattr(seg, 'file', '') or '')
        if not raw or raw.startswith(('http://', 'https://')):
            return None
        try:
            path = Path(raw)
            return path if path.is_file() else None
        except OSError:
            return None

    @staticmethod
    def _bind_local_score(seg, path):
        seg.file_ = path
        try:
            seg.file = path  # File.file setter writes file_; keeps duck-typed mocks in sync
        except Exception:
            pass

    async def _fetch_score_url(self, url):
        url = _http_url(url)
        if not url:
            return None
        try:
            return await asyncio.to_thread(_fetch_capped, url)
        except ValueError:
            raise
        except Exception:
            return None

    async def _score_bytes(self, seg):
        """The bytes of one File segment: a local path, else a URL, else None."""
        getter = getattr(seg, 'get_file', None)
        if callable(getter) and (_http_url(getattr(seg, 'url', '')) or self._local_score_path(seg)):
            try:
                path = await getter()
            except Exception:
                path = ''
            if path and Path(path).is_file():
                try:
                    return _read_capped(Path(path))
                except OSError:
                    return None
        # File.file is a sync getter that cannot download inside a running loop;
        # read the raw storage field instead when the host has one.
        raw = str(getattr(seg, 'file_', None) or '')
        if raw == '' and not hasattr(seg, 'file_'):
            raw = str(getattr(seg, 'file', '') or '')
        if raw.startswith(('http://', 'https://')):
            return await self._fetch_score_url(raw)
        local = self._local_score_path(seg)
        if local is not None:
            try:
                return _read_capped(local)
            except OSError:
                return None
        return await self._fetch_score_url(getattr(seg, 'url', ''))

    async def _recover_score_file(self, event, seg, name):
        """Recover via OneBot get_file(file_id) when the File's download URL failed."""
        file_id = _onebot_file_id(getattr(event, 'message_obj', None), seg)
        caller = getattr(getattr(event, 'bot', None), 'call_action', None)
        if not file_id or not callable(caller):
            return None
        try:
            ret = caller(action='get_file', file_id=file_id)
            if inspect.isawaitable(ret):
                ret = await ret
        except Exception:
            return None
        if not isinstance(ret, dict):
            return None
        local = str(ret.get('file') or '')
        if local and not local.startswith(('http://', 'https://')):
            path = Path(local)
            if path.is_file():
                data = _read_capped(path)
                self._bind_local_score(seg, str(path))
                return data
        encoded = ret.get('base64')
        if encoded:
            try:
                data = base64.b64decode(encoded, validate=True)
            except Exception:
                data = b''
            if data and len(data) <= SCORE_LIMIT:
                path = Path(tempfile.gettempdir()) / f'dclilt-score-{uuid.uuid4().hex}{Path(name).suffix or ".mid"}'
                try:
                    path.write_bytes(data)
                except OSError:
                    return None
                self._bind_local_score(seg, str(path))
                return data
        url = _http_url(ret.get('url'))
        if url:
            data = await self._fetch_score_url(url)
            if data is not None:
                seg.url = url
                return data
        return None

    async def _score_block(self, name, data):
        """Analyze one upload and describe it as a model-facing hint block."""
        folder = self.home / 'uploads'
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f'{uuid.uuid4().hex}{Path(name).suffix or ".bin"}'
        try:
            target.write_bytes(data)
            try:
                async with self.lock:
                    value = await self._api('analyze', file=str(target), name=name)
            except BridgeError as exc:
                return f'[SVS] 收到文件 {name}，但无法解析为可学习的曲谱：{exc}'
        finally:
            try:
                target.unlink()
            except OSError:
                pass
        meta = value.get('meta') or {}
        meter = '/'.join(str(part) for part in (meta.get('meter') or []))
        summary = '；'.join(part for part in [
            f"{meta['bpm']} BPM" if meta.get('bpm') else '',
            meter,
            f"{meta['durationSec']} 秒" if meta.get('durationSec') is not None else '',
        ] if part)
        sha = value.get('sha256', '')
        candidates = value.get('candidates') or []
        return (
            f'[SVS] 本条消息附带曲谱 {name}，已解析为可学习的曲目（sha256：{sha}；{summary}）。'
            '候选声部如下（JSON）。哪条线是旋律是用户的决定：请把列表转述给用户、询问后，'
            f'再执行 "svs import learn {sha} <candidateId> --title <歌名>"；'
            f'重列候选可执行 "svs import analyze {sha}"。'
            '\n' + json.dumps(candidates, ensure_ascii=False)
        )

    def _remember_job(self, job_id, entry):
        self.jobs.pop(job_id, None)
        self.jobs[job_id] = entry
        while len(self.jobs) > 64:
            self.jobs.pop(next(iter(self.jobs)))

    async def _reap(self, proc):
        self.active.discard(proc)
        if proc.returncode is None:
            proc.kill()
            await proc.wait()

    async def _spawn_sing(self, args, session=None):
        """Start one async-streaming `svs_sing` Node process and read its submit line."""
        if self.closed:
            raise RuntimeError('插件已关闭')
        node_path = await self.ensure_node()
        cmd = [node_path, str(CLI), '--data-dir', str(self.home), 'tool', 'svs_sing', '--async', '--wait', str(self.wait)]
        if session:
            cmd += ['--session', str(session)]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        self.active.add(proc)
        try:
            if self.closed:
                raise RuntimeError('插件已关闭')
            payload = json.dumps(args, ensure_ascii=False).encode('utf-8')
            assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
            proc.stdin.write(payload)
            await proc.stdin.drain()
            proc.stdin.close()
            line = await asyncio.wait_for(proc.stdout.readline(), 30)
            if not line:
                err = await proc.stderr.read()
                await proc.wait()
                detail = _error_excerpt(err.decode('utf-8', 'replace'), self.home)
                raise RuntimeError(detail or f'exit code {proc.returncode}')
            try:
                first = json.loads(line)
            except json.JSONDecodeError:
                raise RuntimeError('svs 返回了无法解析的结果') from None
            return proc, first
        except Exception:
            await self._reap(proc)
            raise

    async def _read_settled(self, proc, job_id):
        """Read the second NDJSON line (final render result) and reap the child."""
        try:
            assert proc.stdout is not None and proc.stderr is not None
            line = await asyncio.wait_for(proc.stdout.readline(), self.wait / 1000 + 10)
            if not line:
                err = await proc.stderr.read()
                await proc.wait()
                detail = err.decode('utf-8', 'replace').replace(str(self.home), '<svs>')[:300]
                return {'status': 'failed', 'jobId': job_id, 'error': detail or '合成进程异常结束'}
            await proc.wait()
            try:
                return json.loads(line)
            except json.JSONDecodeError:
                return {'status': 'failed', 'jobId': job_id, 'error': 'svs 返回了无法解析的结果'}
        except asyncio.TimeoutError:
            return {'status': 'failed', 'jobId': job_id, 'error': '合成等待超时。'}
        finally:
            await self._reap(proc)

    def _settled_prompt(self, data, job_id, fallback_title, lines, agent=None):
        title = data.get('title') or fallback_title or '这首歌'
        if data.get('status') != 'ready':
            raw_error = data.get('error') or '未知错误'
            if '[MISSING_CREDENTIAL]' in str(raw_error) or '[INVALID_CREDENTIAL]' in str(raw_error):
                err = self._tailor_failure(_error_excerpt(raw_error, self.home), agent)
                advice = '这是声音服务凭证错误，请勿用原 Token 或原参数盲目重试；请按上述指引处理后再试。'
            else:
                err = _error_excerpt(raw_error, self.home)
                if data.get('retryable') is True:
                    advice = (
                        '这是服务端/网络类瞬时错误（5xx、超时或 GPU sidecar 未就绪），与谱面参数无关；'
                        '可直接原参数重试（已成功乐句命中缓存不会重算），不要为规避 5xx 修改旋律。'
                        '若再次失败再如实告知用户，不要打包票说“谱子肯定没问题”。'
                    )
                else:
                    advice = '请如实告知用户失败原因；只有报错明确指向谱面、音节或参数时才调整参数重试，不要盲目改旋律。'
            return f'[SVS] 《{title}》合成失败（jobId: {job_id}）：{err}。{advice}'
        detail = _sung_receipt(data, lines)
        tail = f'，{detail}' if detail else ''
        warning = data.get('warning')
        note = f'（注意：{warning}）' if warning else ''
        if data.get('file'):
            return (
                f'[SVS] 《{title}》合成完成（jobId: {job_id}{tail}）{note}。'
                '音频已存入缓存。请由你决定如何回复用户，并调用 svs 工具执行 '
                f'command="audio {job_id}"（发语音消息）或 command="audio {job_id} --mode file"（发音频文件）将音频发送给用户。'
            )
        if data.get('url'):
            return (
                f'[SVS] 《{title}》合成完成（jobId: {job_id}{tail}）{note}。'
                f'音频链接：{data["url"]}。请决定如何回复用户。'
            )
        return f'[SVS] 《{title}》合成结束（jobId: {job_id}），但未返回音频文件。'

    async def _watch_sing(self, proc, job_id, first, lines, umo, source_event, agent_session, role, stop_signal, agent=None):
        data = await self._read_settled(proc, job_id)
        title = data.get('title') or first.get('title') or '这首歌'
        self._remember_job(job_id, {
            'status': data.get('status') or 'failed',
            'title': title,
            'lines': lines,
            'notes': data.get('notes'),
            'seconds': data.get('seconds'),
            'warning': data.get('warning'),
            'file': data.get('file'),
            'url': data.get('url'),
            'error': data.get('error'),
        })
        if self.closed or (stop_signal is not None and stop_signal.is_set()):
            return
        if wake_main_agent is None or not umo:
            return
        prompt = self._settled_prompt(data, job_id, title, lines, agent=agent)
        try:
            await wake_main_agent(
                self.context,
                umo=umo,
                source='plugin',
                source_id=job_id,
                user_prompt=prompt,
                role=role,
                source_event=source_event,
                agent_session=agent_session,
                stop_signal=stop_signal,
            )
        except Exception:
            logger.exception('SVS: wake_main_agent failed for %s', job_id)

    async def _submit_sing(self, args, agent):
        if not getattr(agent, 'send_to_user', True):
            raise RuntimeError('当前会话禁止发送音频。')
        proc, first = await self._spawn_sing(args, session=_session_of(agent))
        status = first.get('status')
        job_id = first.get('jobId')
        title = first.get('title') or '这首歌'
        lines = args.get('syllableLines')
        if status == 'failed':
            await self._reap(proc)
            detail = self._tailor_failure(_error_excerpt(first.get('error') or '未知错误', self.home), agent)
            raise RuntimeError(detail if detail.startswith(('[MISSING_CREDENTIAL]', '[INVALID_CREDENTIAL]', '唱歌服务')) else '合成失败：' + detail)
        if status == 'ready' and job_id:
            await self._reap(proc)
            self._remember_job(job_id, {
                'status': 'ready',
                'title': title,
                'lines': lines,
                'notes': first.get('notes'),
                'seconds': first.get('seconds'),
                'warning': first.get('warning'),
                'file': first.get('file'),
                'url': first.get('url'),
            })
            return self._settled_prompt(first, job_id, title, lines)
        if status != 'pending' or not job_id:
            await self._reap(proc)
            raise RuntimeError('合成提交异常，请稍后重试。')

        self._remember_job(job_id, {'status': 'pending', 'title': title, 'lines': lines})
        event = getattr(agent, 'event', None)
        umo = getattr(event, 'unified_msg_origin', None) if event is not None else None
        if wake_main_agent is not None and umo:
            agent_session = _wake_session(agent)
            role = getattr(event, 'role', None) or 'member'
            stop_signal = (
                active_event_registry.get_background_stop_signal(event)
                if active_event_registry is not None and event is not None
                else None
            )
            task = asyncio.create_task(self._watch_sing(
                proc, job_id, first, lines, umo, event, agent_session, role, stop_signal, agent=agent
            ))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
            if active_event_registry is not None and event is not None:
                active_event_registry.register_background_task(event, task)
            eta = first.get('etaSeconds')
            eta_part = f'，预计约 {eta}s' if isinstance(eta, (int, float)) else ''
            return (
                f'已提交《{title}》合成任务（jobId: {job_id}{eta_part}）。'
                '后台合成完成后会自动唤醒你并提供缓存索引，届时请调用 svs 工具执行 "audio <jobId>"（可选 --mode file）决定发送语音或音频文件；请勿轮询。'
            )

        # Fallback for AstrBot < 4.30 (no wake_main_agent): wait for the second line
        # in this turn and return the cache index so the model still decides how to send.
        data = await self._read_settled(proc, job_id)
        self._remember_job(job_id, {
            'status': data.get('status') or 'failed',
            'title': data.get('title') or title,
            'lines': lines,
            'notes': data.get('notes'),
            'seconds': data.get('seconds'),
            'warning': data.get('warning'),
            'file': data.get('file'),
            'url': data.get('url'),
            'error': data.get('error'),
        })
        prompt = self._settled_prompt(data, job_id, title, lines, agent=agent)
        if data.get('status') != 'ready':
            raise RuntimeError(prompt)
        return prompt

    async def _deliver_audio(self, args, agent):
        if not getattr(agent, 'send_to_user', True):
            raise RuntimeError('当前会话禁止发送音频。')
        job_id = str(args.get('jobId') or '').strip()
        if not job_id:
            raise RuntimeError('svs audio 需要 jobId。')
        if not JOB_ID_RE.fullmatch(job_id):
            raise RuntimeError(f'未在缓存中找到任务 {job_id} 对应的音频文件。')
        mode = 'file' if args.get('mode') == 'file' else 'voice'
        tracked = self.jobs.get(job_id)
        if tracked is not None:
            if tracked.get('status') == 'pending':
                return f'任务 {job_id} 仍在后台合成中，完成后会自动唤醒你，请勿轮询。'
            if tracked.get('status') == 'failed':
                detail = self._tailor_failure(_error_excerpt(tracked.get('error'), self.home), agent)
                raise RuntimeError(f'任务 {job_id} 合成失败：' + detail)
            # A URL-only render never lands in media/, so the CLI lookup below
            # would report it missing; the link is the whole deliverable.
            if not tracked.get('file') and tracked.get('url'):
                return '音频链接：' + str(tracked['url'])

        raw = await self.run('svs', {'command': f'audio {job_id} --mode {mode} --json'})
        if isinstance(raw, dict) and isinstance(raw.get('output'), str):
            try:
                data = json.loads(raw['output'])
            except json.JSONDecodeError as exc:
                raise RuntimeError('音频缓存查询返回了无法解析的结果。') from exc
        elif isinstance(raw, dict) and 'status' in raw:
            data = raw
        else:
            raise RuntimeError('音频缓存查询返回了无法解析的结果。')
        status = data.get('status')
        if status == 'pending':
            return f'任务 {job_id} 仍在后台合成中，完成后会自动唤醒你，请勿轮询。'
        if status == 'failed':
            detail = self._tailor_failure(_error_excerpt(data.get('error'), self.home), agent)
            raise RuntimeError(f'任务 {job_id} 合成失败：' + detail)
        if status == 'missing':
            raise RuntimeError(str(data.get('error') or f'未在缓存中找到任务 {job_id} 对应的音频文件。'))
        if status != 'ready':
            raise RuntimeError(f'音频 {job_id} 状态异常，请稍后重试。')
        if not data.get('file'):
            if data.get('url'):
                return '音频链接：' + str(data['url'])
            raise RuntimeError('合成结果没有音频文件。')
        try:
            path = Path(data['file']).resolve(strict=True)
        except OSError as exc:
            raise RuntimeError('音频文件不存在。') from exc
        media = (self.home / 'media').resolve()
        if path.parent != media or not path.is_file():
            raise RuntimeError('无效的音频路径。')
        as_voice = mode == 'voice' and path.suffix.lower() == '.wav'
        item = Record.fromFileSystem(path) if as_voice else File(name=path.name, file=str(path))
        chain = MessageChain(chain=[item])
        sent = await self.context.send_message(agent.event.unified_msg_origin, chain)
        if sent is False:
            raise RuntimeError('音频已找到，但当前平台未接受发送。')
        title = (tracked.get('title') if tracked else None) or data.get('title') or job_id
        detail = _sung_receipt(tracked or data, tracked.get('lines') if tracked else None)
        warning = (tracked.get('warning') if tracked else None) or data.get('warning')
        kind = '语音' if as_voice else '音频文件'
        tail = f'：{detail}' if detail else ''
        note = f'（注意：{warning}）' if warning else ''
        return f'已以{kind}形式发送《{title}》到当前会话（jobId: {job_id}）{tail}{note}。'

    async def invoke(self, name, args, agent):
        try:
            if name not in self.names:
                raise RuntimeError(f'SVS 未知工具：{name}')
            if name == 'svs_sing':
                return await self._submit_sing(args, agent)
            if name == 'svs':
                audio_args = _parse_audio_command(args.get('command'))
                if audio_args is not None:
                    if isinstance(audio_args, str):
                        raise RuntimeError(audio_args)
                    return await self._deliver_audio(audio_args, agent)
            # Usage is a read too: it must not wait for a library write.
            if name == 'svs_canvas_read':
                data = await self.run(name, args, session=_session_of(agent))
            elif name == 'svs' and _is_read_command(args.get('command')):
                data = await self.run(name, args)
            else:
                async with self.lock:
                    data = await self.run(name, args, session=_session_of(agent))
            if 'output' in data:
                return data['output']
            # svs_melody returns summary metadata only (compact JSON below), never raw source text.
            if name in ('svs_canvas', 'svs_canvas_read', 'svs_canvas_edit') and isinstance(data.get('view'), str):
                warn = f"\n注意：{data['warning']}" if data.get('warning') else ''
                hint = f"\n{data['hint']}" if data.get('hint') else ''
                return data['view'] + warn + hint
            return json.dumps(data, ensure_ascii=False)
        except asyncio.TimeoutError as exc:
            raise RuntimeError('合成等待超时。') from exc
        except FileNotFoundError as exc:
            raise RuntimeError(
                'Node.js 执行文件启动失败（可能架构或平台不匹配）。请勿让用户反复重试；'
                '请管理员在「DClilt 曲库 → 合成服务设置」点「检测/修复运行环境」修复，或在插件配置 node_path 指定可用的 Node 22 绝对路径。'
            ) from exc
        except RuntimeError as exc:
            tailored = self._tailor_failure(str(exc), agent)
            if tailored != str(exc):
                raise RuntimeError(tailored) from exc
            raise
        except Exception as exc:
            logger.exception('SVS: %s failed', name)
            raise RuntimeError('SVS 调用或发送失败：' + type(exc).__name__) from exc

    async def terminate(self):
        self.closed = True
        for task in list(self.tasks):
            task.cancel()
        if self.tasks:
            await asyncio.gather(*list(self.tasks), return_exceptions=True)
        self.tasks.clear()
        for proc in list(self.active):
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        self.active.clear()
