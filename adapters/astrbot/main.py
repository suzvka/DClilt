import asyncio
import inspect
import json
import subprocess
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

PLUGIN = 'astrbot_plugin_dclilt'
ROOT = Path(__file__).resolve().parent
CLI = ROOT / 'vendor' / 'bin' / 'svs.mjs'
API = ROOT / 'vendor' / 'bin' / 'svs-api.mjs'
SEED = ROOT / 'vendor' / 'bin' / 'seed.mjs'

WRITE_OPS = frozenset({'edit', 'delete', 'create', 'config.save', 'media.clear'})

# `svs` commands that never write the library. They skip the lock so a model's
# parallel reads really run in parallel; everything else is serialized because
# two `svs` processes rewriting library.json at once would lose one edit.
READ_COMMANDS = frozenset({
    ('help', ''), ('caps', ''),
    ('song', 'list'), ('song', 'show'), ('song', 'brief'),
    ('lyrics', 'show'), ('notes', 'show'), ('annotations', 'show'),
})


def _is_read_command(command):
    """True when a `svs` command string cannot write the library."""
    parts = str(command or '').split()
    if not parts or parts[0].startswith('-'):
        return True  # an empty command prints help
    if parts[0] == 'guide':
        return len(parts) < 2 or parts[1] not in ('install', 'remove')
    return (parts[0], parts[1] if len(parts) > 1 else '') in READ_COMMANDS


# A score the chat flow can learn: same extensions the importer claims.
SCORE_SUFFIXES = {'.mid', '.midi', '.kar'}
# Mirrors the library's default maxMidiBytes; the bridge enforces the real one.
SCORE_LIMIT = 4 * 1024 * 1024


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
    """The File segments of a message chain that look like score files."""
    out = []
    for seg in chain:
        if not isinstance(seg, File) and seg.__class__.__name__ != 'File':
            continue
        suffix = Path(str(getattr(seg, 'name', '') or '')).suffix.lower()
        if suffix in SCORE_SUFFIXES:
            out.append(seg)
    return out


def _read_capped(path):
    if path.stat().st_size > SCORE_LIMIT:
        raise ValueError(f'文件超过 {SCORE_LIMIT // 1024 // 1024} MB 上限')
    return path.read_bytes()


def _fetch_capped(url):
    with urllib.request.urlopen(url, timeout=30) as response:  # noqa: S310 — the URL comes from the platform adapter
        data = response.read(SCORE_LIMIT + 1)
    if len(data) > SCORE_LIMIT:
        raise ValueError(f'文件超过 {SCORE_LIMIT // 1024 // 1024} MB 上限')
    return data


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


@dataclass
class SvsTool(FunctionTool[AstrAgentContext]):
    plugin: Any = None
    # 4.29 has no per-tool timeout; declaring it keeps the constructor valid there.
    execution_timeout: float | None = None

    async def call(self, context: ContextWrapper[AstrAgentContext], **kwargs):
        return await self.plugin.invoke(self.name, kwargs, context.context)


class SingingPlugin(Star):
    """Expose the shared `svs` command router as blocking AstrBot tools.

    A call starts one Node process with the plugin's library, waits for it and
    (for `svs_sing`) sends the produced audio into the calling conversation.
    """

    def __init__(self, context, config=None):
        super().__init__(context)
        cfg = config if isinstance(config, dict) else {}
        node = str(cfg.get('node_path') or 'node').strip() or 'node'
        data_dir = cfg.get('data_dir')
        data_dir = data_dir.strip() if isinstance(data_dir, str) else ''
        self.node = node
        self.home = (Path(data_dir).expanduser().resolve() if data_dir
                     else (StarTools.get_data_dir(PLUGIN) / 'svs').resolve())
        self.wait = self._clamp(cfg.get('wait_ms'), 90_000, 1_000, 2_147_483_647)
        self.writes = cfg.get('allow_writes') is True
        self.lock = asyncio.Lock()
        self.active = set()
        self.closed = False
        self.names = set()
        self.seen = set()
        self._seed_examples()

        specs = json.loads((ROOT / 'catalog.json').read_text(encoding='utf-8'))
        tools = []
        for spec in specs:
            name = spec['name']
            if name == 'svs_sing':
                # Blocking mode has no job to collect: the call itself waits and
                # delivers the audio, so a model must not retry or poll.
                spec['parameters']['properties'].pop('jobId', None)
                spec['parameters']['required'] = ['songId', 'lines', 'language']
                spec['parameters']['properties']['songId']['description'] = '歌曲 id 或歌名（精确或不歧义的前缀）'
                spec['description'] = (
                    '演唱曲库中的歌曲或变体，按行提交歌词：lines 为每行一项 {"line": 2, "syllables": "wan feng chuan guo"}，'
                    '每行一个音符一个发音音节，数量必须与该行音符数一致；必须显式传 language（歌词语言短码，如 zh、en，须为所选声库支持的演唱语言）：'
                    'zh 写无声调拼音（汉字被拒），en 写英文音节（一音符一音节、多音节词拆开填写，如 "hel lo"），其他语言同理；'
                    '休止写 SP、呼吸写 AP。'
                    '行号、每行音符数与 range 取自 svs 的 "song brief <id 或歌名>"；不传 range 时按 lines 覆盖的行推断。'
                    '可选 breatheAfter 只取 brief 末行 breathe 列出的音符号（行末静音要先让 0.3 秒给下一句，不可用的位置会被拒绝）。'
                    '等待合成结束并自动把音频发送到当前会话，成功后不要重复调用。'
                )
            elif name == 'svs' and not self.writes:
                spec['description'] = (
                    '只读曲库。唱一首歌：先 "song brief <id 或歌名>" 一屏看全（每行歌词/音符数/静音/标注 + range 与每行音节数），'
                    '再交给 svs_sing。notes show 是音高视图，演唱不需要。'
                )
            if name in ('svs_edit', 'svs_compose') and not self.writes:
                continue
            timeout = self.wait / 1000 + 15 if name == 'svs_sing' else 60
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

    def _seed_examples(self):
        """Run the one-off seed script before tools run.

        `svs` also seeds on first use, but seeding once at plugin load keeps
        that write ahead of the parallel read-only tool calls that skip the lock.
        """
        if (self.home / 'library.json').exists():
            return
        try:
            subprocess.run(
                [self.node, str(SEED), '--data-dir', str(self.home)],
                capture_output=True, timeout=60, check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            logger.warning('SVS: example seeding skipped (%s)', type(exc).__name__)

    @staticmethod
    def _clamp(value, fallback, low, high):
        try:
            number = int(value)
        except (TypeError, ValueError):
            return fallback
        return max(low, min(number, high))

    async def run(self, name, args):
        if self.closed:
            raise RuntimeError('插件已关闭')
        cmd = [self.node, str(CLI), '--data-dir', str(self.home), 'tool', name]
        if name == 'svs_sing':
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
                detail = err.decode('utf-8', 'replace').replace(str(self.home), '<svs>')[:300]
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
        payload = json.dumps({'op': op, **fields}, ensure_ascii=False).encode('utf-8')
        command = [self.node, str(API), '--data-dir', str(self.home)]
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
        if op == 'capabilities':
            value = dict(await self._api('capabilities') or {})
            value['songEditor'] = {'syllableEdits': True, 'annotations': True}
            value['writable'] = self._can_write()
            return value
        if op == 'songs':
            return await self._api('songs')
        if op == 'song':
            return await self._api('song', id=payload.get('id'))
        if op == 'edit':
            return await self._api('edit', id=payload.get('id'), patch=payload.get('patch') or {})
        if op == 'delete':
            return await self._api('delete', id=payload.get('id'))
        if op == 'preview':
            return await self._api('preview', body=payload.get('body') or {})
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
            if op in WRITE_OPS and not self._can_write():
                raise BridgeError('需要登录 AstrBot WebUI（或开启 allow_writes）后才能修改曲库。', 'unauthorized')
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
            name = Path(str(getattr(seg, 'name', '') or 'upload.mid')).name or 'upload.mid'
            if not self.writes:
                blocks.append(f'[SVS] 收到曲谱 {name}，但曲库当前只读（未开启 allow_writes），无法学习新曲。')
                continue
            try:
                data = await self._score_bytes(seg)
            except ValueError as exc:
                blocks.append(f'[SVS] 收到曲谱 {name}，但{exc}。')
                continue
            if data is None:
                blocks.append(f'[SVS] 收到曲谱 {name}，但读不到文件内容；可以在「SVS 曲库」页面手动上传。')
                continue
            blocks.append(await self._score_block(name, data))
        return '\n'.join(blocks) if blocks else None

    async def _score_bytes(self, seg):
        """The bytes of one File segment: a local path, else a URL, else None."""
        getter = getattr(seg, 'get_file', None)
        if callable(getter):
            try:
                path = await getter()
            except Exception:
                path = ''
            if path and Path(path).is_file():
                return _read_capped(Path(path))
        # File.path is a sync getter that cannot download inside a running loop;
        # read the raw storage field instead when the host has one.
        raw = str(getattr(seg, 'file_', None) or '')
        if raw == '' and not hasattr(seg, 'file_'):
            raw = str(getattr(seg, 'file', '') or '')
        if raw.startswith(('http://', 'https://')):
            return await asyncio.to_thread(_fetch_capped, raw)
        if raw != '':
            path = Path(raw)
            if path.is_file():
                return _read_capped(path)
        url = str(getattr(seg, 'url', '') or '')
        if url.startswith(('http://', 'https://')):
            return await asyncio.to_thread(_fetch_capped, url)
        return None

    async def _score_block(self, name, data):
        """Analyze one upload and describe it as a model-facing hint block."""
        folder = self.home / 'uploads'
        folder.mkdir(parents=True, exist_ok=True)
        target = folder / f'{uuid.uuid4().hex}{Path(name).suffix or ".mid"}'
        try:
            target.write_bytes(data)
            try:
                async with self.lock:
                    value = await self._api('analyze', file=str(target), name=name)
            except BridgeError as exc:
                return f'[SVS] 收到曲谱 {name}，但解析失败：{exc}'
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

    async def invoke(self, name, args, agent):
        try:
            if name not in self.names:
                return 'SVS: 未知工具。'
            if name == 'svs_sing':
                if not getattr(agent, 'send_to_user', True):
                    return '当前会话禁止发送语音。'
                data = await self.run(name, args)
            else:
                # Usage is a read too: it must not wait for a library write.
                if name == 'svs_usage' or (name == 'svs' and _is_read_command(args.get('command'))):
                    data = await self.run(name, args)
                else:
                    async with self.lock:
                        data = await self.run(name, args)
                if 'output' in data:
                    return data['output']
                return json.dumps(data, ensure_ascii=False)
            if data.get('status') == 'failed':
                return '合成失败：' + str(data.get('error') or '未知错误')[:300]
            if data.get('status') != 'ready':
                return '合成未完成，请稍后重试。'
            if not data.get('file'):
                if data.get('url'):
                    return '音频链接：' + str(data['url'])
                return '合成结果没有音频文件。'
            try:
                path = Path(data['file']).resolve(strict=True)
            except OSError:
                return '音频文件不存在。'
            media = (self.home / 'media').resolve()
            if path.parent != media or not path.is_file():
                return '无效的音频路径。'
            item = Record.fromFileSystem(path) if path.suffix.lower() == '.wav' \
                else File(name=path.name, file=str(path))
            chain = MessageChain(chain=[item])
            sent = await self.context.send_message(agent.event.unified_msg_origin, chain)
            if sent is False:
                return '音频已生成，但当前平台未接受发送。'
            title = data.get('title') or '这首歌'
            detail = _sung_receipt(data, args.get('lines'))
            warning = data.get('warning')
            tail = f'：{detail}' if detail else ''
            note = f'（注意：{warning}）' if warning else ''
            return f'已发送《{title}》到当前会话{tail}{note}。'
        except asyncio.TimeoutError:
            return '合成等待超时。'
        except FileNotFoundError:
            return '找不到 Node.js，请检查插件配置 node_path。'
        except RuntimeError as exc:
            return 'SVS: ' + str(exc)
        except Exception as exc:
            logger.exception('SVS: %s failed', name)
            return 'SVS 调用或发送失败：' + type(exc).__name__

    async def terminate(self):
        self.closed = True
        for proc in list(self.active):
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        self.active.clear()
