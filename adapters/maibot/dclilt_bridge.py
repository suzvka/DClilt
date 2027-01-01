"""Subprocess and WebUI bridge between the MaiBot plugin and DClilt's Node core.

This module is pure Python standard library plus the bundled ``node_runtime``
sibling; it never imports MaiBot or ``src.*`` so it can be unit-tested offline.
All host-specific concerns stay in ``plugin.py``: tool selection, argument
filtering, config, proactive wake-ups and the two WebUI API handlers.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any, Optional

import node_runtime

ROOT = Path(__file__).resolve().parent
CLI = ROOT / 'vendor' / 'bin' / 'svs.mjs'
API = ROOT / 'vendor' / 'bin' / 'svs-api.mjs'
SEED = ROOT / 'vendor' / 'bin' / 'seed.mjs'

MIN_WAIT_MS = 10_000
MAX_WAIT_MS = 100_000
DEFAULT_WAIT_MS = 90_000
MAX_SESSION_CHARS = 200

TOOL_WAIT_SECONDS_SLACK = 10
API_TIMEOUT_SECONDS = 120
# Host WebUI gateway hard-caps calls at 10s and does not cancel Runner coroutines
# on timeout, so queued writes must give up (and cancel in-flight work) earlier.
WEB_ACTION_TIMEOUT_SECONDS = 6
SETTLE_SLACK_SECONDS = 20
FIRST_LINE_TIMEOUT_SECONDS = 30

UPLOAD_MAX_BYTES = 32 * 1024 * 1024
UPLOAD_MAX_CHUNKS = 2000
UPLOAD_MAX_CHUNK_B64_CHARS = 40_000
MAX_UPLOAD_SESSIONS = 8

RESULT_CHUNK_THRESHOLD_BYTES = 400_000
RESULT_CHUNK_CHARS = 120_000
CHUNK_TTL_SECONDS = 180

JOB_TTL_SECONDS = 300

# Large request bodies (score saves, previews, ...) are chunked into the bridge
# first so each WebUI call stays under the host gateway's 64 KiB argument cap.
PAYLOAD_MAX_BYTES = 8 * 1024 * 1024
PAYLOAD_MAX_CHUNKS = 512
PAYLOAD_MAX_CHUNK_B64_CHARS = 40_000
PAYLOAD_TTL_SECONDS = 300
MAX_PAYLOAD_SESSIONS = 4

_NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if os.name == 'nt' else 0

# Fast library reads go straight through. Slow operations (external services,
# synthesis, file analysis, portable Node download) are submitted as ticket
# jobs via ``job.start`` because MaiBot's WebUI gateway hard-caps every
# query/action call at 10 seconds.
WEB_QUERY_OPS = frozenset({
    'capabilities', 'songs', 'song', 'export.midi', 'config.get', 'canvases', 'canvas.get', 'media.usage',
    'runtime.status',
})

WEB_ACTION_OPS = frozenset({
    'edit', 'delete', 'score.save', 'canvas.save', 'config.save', 'media.clear',
})

ASYNC_RPC_OPS = frozenset({
    'preview', 'create', 'lexicon', 'voicebanks', 'usage', 'runtime.ensure',
    'segment.render', 'segment.predict',
})

# Jobs that mutate the library or its import cache serialize with other writes.
JOB_LOCKED_OPS = frozenset({'create', 'analyze'})

# Mirrors the read-only command shape accepted by bin/svs.mjs `--read-only`.
_READ_COMMAND_PAIRS = frozenset({
    ('help', ''), ('caps', ''), ('version', ''), ('usage', ''),
    ('song', 'list'), ('song', 'show'), ('song', 'brief'),
    ('lyrics', 'show'), ('notes', 'show'), ('annotations', 'show'),
})


class BridgeError(RuntimeError):
    """A handled failure with a short machine-readable code."""

    def __init__(self, message: str, code: str = 'bridge'):
        super().__init__(message)
        self.code = code


def clamp_wait(wait_ms: Any) -> int:
    try:
        value = int(wait_ms)
    except (TypeError, ValueError):
        value = DEFAULT_WAIT_MS
    return max(MIN_WAIT_MS, min(MAX_WAIT_MS, value))


def sanitize_session(value: Any) -> Optional[str]:
    """Return a core-safe session key (``MAX_SESSION_LEN`` is 200 in core/canvas.js)."""
    if value is None:
        return None
    text = str(value).strip()
    if text == '':
        return None
    if len(text) <= MAX_SESSION_CHARS:
        return text
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def is_read_command(command: Any) -> bool:
    """True when an ``svs`` command string cannot write the library."""
    parts = [part for part in str(command or '').split() if not part.startswith('-')]
    if not parts:
        return True
    if parts[0] == 'audio':
        return True
    if parts[0] == 'guide':
        return len(parts) < 2 or parts[1] not in ('install', 'remove')
    return (parts[0], parts[1] if len(parts) > 1 else '') in _READ_COMMAND_PAIRS


def _error_message(data: Any, fallback: str) -> str:
    if isinstance(data, dict):
        message = data.get('error')
        if isinstance(message, str) and message.strip():
            return message.strip()
    return fallback


def sing_pending_result(data: dict[str, Any]) -> dict[str, Any]:
    job_id = str(data.get('jobId') or '')
    title = data.get('title')
    head = f'《{title}》' if title else '歌曲'
    parts = [f'{head}合成任务已提交（jobId: {job_id}）']
    eta = data.get('etaSeconds')
    if isinstance(eta, (int, float)) and eta > 0:
        parts.append(f'预计约 {int(eta)} 秒')
    hint = str(data.get('hint') or '合成完成后会主动通知，请勿轮询。')
    content = '，'.join(parts) + f'。{hint}'
    result: dict[str, Any] = {'success': True, 'status': 'pending', 'content': content, 'jobId': job_id}
    for key in ('title', 'etaSeconds', 'notes'):
        if data.get(key) is not None:
            result[key] = data[key]
    return result


def sing_ready_result(data: dict[str, Any]) -> dict[str, Any]:
    title = data.get('title')
    seconds = data.get('seconds')
    notes = data.get('notes')
    job_id = str(data.get('jobId') or '')
    bits: list[str] = []
    if title:
        bits.append(f'《{title}》')
    if isinstance(seconds, (int, float)):
        bits.append(f'{float(seconds):.1f}s')
    if isinstance(notes, int) and notes > 0:
        bits.append(f'{notes} notes')
    if job_id:
        bits.append(f'jobId: {job_id}')
    content = ' — '.join(bits) if bits else '音频已就绪'
    location = data.get('file') or data.get('url')
    if isinstance(location, str) and location:
        content += f'\n音频文件：{location}'
    if isinstance(data.get('warning'), str) and data['warning']:
        content += f'\n注意：{data["warning"]}'
    result: dict[str, Any] = {'success': True, 'status': 'ready', 'content': content}
    for key in ('jobId', 'file', 'url', 'seconds', 'title', 'notes', 'provider', 'format', 'bytes'):
        if data.get(key) is not None:
            result[key] = data[key]
    return result


def sing_settled_intent(final: dict[str, Any], job_id: str) -> str:
    """Wake-up text for the settled render; only reports the file location."""
    resolved_id = str(final.get('jobId') or job_id)
    if final.get('status') == 'ready':
        title = final.get('title')
        prefix = f'《{title}》' if title else '歌曲'
        text = f'{prefix}合成完成（jobId: {resolved_id}）'
        seconds = final.get('seconds')
        if isinstance(seconds, (int, float)):
            text += f'，时长 {float(seconds):.1f} 秒'
        file_path = final.get('file')
        url = final.get('url')
        if isinstance(file_path, str) and file_path:
            text += f'。音频文件：{file_path}'
        elif isinstance(url, str) and url:
            text += f'。音频地址：{url}'
        text += '。请结合当前聊天上下文决定如何回复或使用宿主可用方式处理该音频文件。'
        return text
    error = _error_message(final, 'render failed')
    return f'歌曲合成失败（jobId: {resolved_id}）：{error}。请结合当前聊天上下文决定是否告知用户。'


def format_tool_result(name: str, data: Any) -> dict[str, Any]:
    """Normalize one core tool result into the MaiBot dict return contract."""
    if isinstance(data, dict) and data.get('status') == 'failed':
        message = _error_message(data, 'render failed')
        result: dict[str, Any] = {'success': False, 'status': 'failed', 'content': message, 'error': message}
        if data.get('jobId'):
            result['jobId'] = data['jobId']
        if data.get('retryable') is True:
            result['retryable'] = True
        return result
    if name == 'svs':
        output = data.get('output') if isinstance(data, dict) else None
        content = output if isinstance(output, str) else json.dumps(data, ensure_ascii=False)
        return {'success': True, 'content': content}
    if name in ('svs_canvas', 'svs_canvas_read', 'svs_canvas_edit') and isinstance(data, dict) and isinstance(data.get('view'), str):
        content = data['view']
        if isinstance(data.get('warning'), str) and data['warning']:
            content += f"\n注意：{data['warning']}"
        if isinstance(data.get('hint'), str) and data['hint']:
            content += f"\n{data['hint']}"
        return {'success': True, 'content': content}
    if name == 'svs_sing':
        return sing_ready_result(data if isinstance(data, dict) else {})
    return {'success': True, 'content': json.dumps(data, ensure_ascii=False)}


class Bridge:
    """Owns the per-plugin Node runtime, subprocesses and WebUI helper state."""

    def __init__(self, home: Path, *, node_path: str = '', wait_ms: int = DEFAULT_WAIT_MS,
                 logger: Optional[logging.Logger] = None) -> None:
        self.home = Path(home).resolve()
        self.node_path = str(node_path or '').strip()
        self.wait_ms = clamp_wait(wait_ms)
        self._logger = logger or logging.getLogger('dclilt.bridge')
        self._node_info: Optional[dict[str, Any]] = None
        self._node_lock: Optional[asyncio.Lock] = None
        self._write_lock = asyncio.Lock()
        self.active: set[asyncio.subprocess.Process] = set()
        self._chunks: dict[str, tuple[str, float]] = {}
        self._uploads: dict[str, dict[str, Any]] = {}
        self._analyze_files: dict[str, Path] = {}
        self._payloads: dict[str, dict[str, Any]] = {}
        self._jobs: dict[str, dict[str, Any]] = {}
        self._job_tasks: set[asyncio.Task[Any]] = set()
        self._closed = False

    # ------------------------------------------------------------ lifecycle

    def set_node_path(self, value: str) -> None:
        """Update the configured Node path and drop the stale probe cache."""
        normalized = str(value or '').strip()
        if normalized != self.node_path:
            self.node_path = normalized
            self._node_info = None

    async def start(self) -> None:
        """Create directories, probe Node quickly and seed examples once."""
        self.home.mkdir(parents=True, exist_ok=True)
        info = await asyncio.to_thread(node_runtime.find_usable_node, self.home, configured=self.node_path)
        if info is not None:
            self._node_info = info
            if not (self.home / 'library.json').exists():
                await asyncio.to_thread(self._seed_sync, info['node'])

    def _seed_sync(self, node_path: str) -> None:
        if (self.home / 'library.json').exists():
            return
        try:
            subprocess.run(
                [str(node_path), str(SEED), '--data-dir', str(self.home)],
                capture_output=True, timeout=60, check=False, creationflags=_NO_WINDOW,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            self._logger.warning('SVS: example seeding skipped (%s)', type(exc).__name__)

    async def close(self) -> None:
        self._closed = True
        for task in list(self._job_tasks):
            task.cancel()
        if self._job_tasks:
            await asyncio.gather(*self._job_tasks, return_exceptions=True)
        for job in self._jobs.values():
            task = job.get('task')
            if isinstance(task, asyncio.Task) and not task.done():
                task.cancel()
        for proc in list(self.active):
            await self._kill(proc)
        self.active.clear()
        for upload in list(self._uploads.values()):
            handle = upload.get('handle')
            if handle is not None:
                try:
                    handle.close()
                except OSError:
                    pass
            path = upload.get('path')
            if isinstance(path, Path):
                try:
                    path.unlink(missing_ok=True)
                except OSError:
                    pass
        self._uploads.clear()
        for pending in list(self._analyze_files.values()):
            try:
                pending.unlink(missing_ok=True)
            except OSError:
                pass
        self._analyze_files.clear()
        self._payloads.clear()
        self._chunks.clear()
        self._jobs.clear()

    # --------------------------------------------------------------- Node

    async def ensure_node(self, refresh: bool = False) -> str:
        cached = self._node_info
        if not refresh and cached is not None and Path(str(cached.get('node', ''))).is_file():
            return str(cached['node'])
        if self._node_lock is None:
            self._node_lock = asyncio.Lock()
        async with self._node_lock:
            if not refresh and self._node_info is not None and Path(str(self._node_info.get('node', ''))).is_file():
                return str(self._node_info['node'])
            try:
                info = await asyncio.to_thread(
                    node_runtime.ensure_node,
                    self.home,
                    configured=self.node_path,
                    allow_download=True,
                    timeout_seconds=240,
                    log=lambda message: self._logger.info('SVS runtime: %s', message),
                )
            except Exception as exc:
                detail = str(exc).replace(str(self.home), '<dclilt>')[:300]
                raise BridgeError(
                    '找不到可用的 Node.js（需要 >= 22.19），自动下载便携运行时也未成功：' + detail
                    + '。请在 MaiBot 插件配置 bridge.node_path 填写 Node 绝对路径后重载插件，'
                      '或确保运行环境可联网下载便携运行时。',
                    'node-missing',
                ) from exc
            self._node_info = info
            if not (self.home / 'library.json').exists():
                await asyncio.to_thread(self._seed_sync, str(info['node']))
            return str(info['node'])

    async def runtime_status(self, refresh: bool = False) -> dict[str, Any]:
        if not refresh:
            info = await asyncio.to_thread(node_runtime.find_usable_node, self.home, configured=self.node_path)
            if info is not None:
                self._node_info = info
                return info
            return {
                'ok': False, 'node': '', 'version': '', 'source': 'missing', 'minVersion': '22.19',
                'message': '未找到 Node.js >= 22.19，可重试自动下载或在插件配置 bridge.node_path 中指定路径',
            }
        try:
            node_path = await self.ensure_node(refresh=True)
        except BridgeError as exc:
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

    async def _kill(self, proc: asyncio.subprocess.Process) -> None:
        try:
            if proc.returncode is None:
                proc.kill()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(proc.wait(), timeout=5)
        except (asyncio.TimeoutError, ProcessLookupError):
            pass

    def _clean_stderr(self, err: Any, code: Optional[int]) -> str:
        text = err.decode('utf-8', 'replace').strip() if isinstance(err, (bytes, bytearray)) else str(err or '').strip()
        if text == '':
            return f'退出码 {code}' if code not in (None, 0) else ''
        lines: list[str] = []
        for raw_line in text.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            if line.startswith('svs: '):
                line = line[5:].strip()
            lines.append(line)
        detail = '; '.join(lines)
        return detail.replace(str(self.home), '<dclilt>')[:300]

    async def _run_node(self, script: Path, args: list[str], payload: bytes, timeout: float, label: str) -> tuple[bytes, bytes, Optional[int]]:
        if self._closed:
            raise BridgeError('插件已关闭。', 'closed')
        node_path = await self.ensure_node()
        cmd = [node_path, str(script), '--data-dir', str(self.home), *args]
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                creationflags=_NO_WINDOW,
            )
        except FileNotFoundError as exc:
            raise BridgeError('找不到 Node.js，请检查插件配置 bridge.node_path。', 'node-missing') from exc
        self.active.add(proc)
        try:
            out, err = await asyncio.wait_for(proc.communicate(payload), timeout=timeout)
        except asyncio.TimeoutError as exc:
            await self._kill(proc)
            if label == 'tool':
                raise BridgeError('合成等待超时。', 'timeout') from exc
            raise BridgeError('SVS 桥接超时。', 'timeout') from exc
        except asyncio.CancelledError:
            await self._kill(proc)
            raise
        finally:
            self.active.discard(proc)
            if proc.returncode is None:
                await self._kill(proc)
        return out, err, proc.returncode

    # ---------------------------------------------------------------- API

    async def _api(self, op: str, *, timeout: float = API_TIMEOUT_SECONDS, **fields: Any) -> Any:
        if self._closed:
            raise BridgeError('插件已关闭。', 'closed')
        payload = json.dumps({'op': op, **fields}, ensure_ascii=False).encode('utf-8')
        out, err, code = await self._run_node(API, [], payload, timeout, 'api')
        text = out.decode('utf-8', 'replace').strip()
        if text == '':
            detail = self._clean_stderr(err, code)
            raise BridgeError(detail or f'Node 桥接退出码 {code}', 'bridge')
        try:
            body = json.loads(text)
        except json.JSONDecodeError as exc:
            raise BridgeError('SVS 桥接返回了无法解析的结果。', 'bridge') from exc
        if not isinstance(body, dict) or body.get('ok') is not True:
            error = body.get('error') if isinstance(body, dict) else None
            message = error.get('message') if isinstance(error, dict) else 'SVS 请求失败'
            code_name = error.get('code') if isinstance(error, dict) else 'bridge'
            raise BridgeError(str(message or 'SVS 请求失败'), str(code_name or 'internal'))
        return body.get('value')

    # --------------------------------------------------------------- tools

    async def call_tool(self, name: str, args: dict[str, Any], *, session: Optional[str] = None,
                        wait_ms: Optional[int] = None, read_only: bool = False) -> dict[str, Any]:
        if self._closed:
            raise BridgeError('插件已关闭。', 'closed')
        wait = clamp_wait(self.wait_ms if wait_ms is None else wait_ms)

        async def run() -> dict[str, Any]:
            cmd_args = ['tool', name]
            sid = sanitize_session(session)
            if sid:
                cmd_args += ['--session', sid]
            cmd_args += ['--wait', str(wait)]
            if read_only:
                cmd_args.append('--read-only')
            payload = json.dumps(args, ensure_ascii=False).encode('utf-8')
            out, err, code = await self._run_node(CLI, cmd_args, payload, wait / 1000 + TOOL_WAIT_SECONDS_SLACK, 'tool')
            text = out.decode('utf-8', 'replace').strip()
            if text == '':
                detail = self._clean_stderr(err, code)
                raise BridgeError(detail or f'svs 退出码 {code}', 'tool')
            try:
                data = json.loads(text)
            except json.JSONDecodeError as exc:
                raise BridgeError('svs 返回了无法解析的结果。', 'tool') from exc
            return format_tool_result(name, data)

        if name == 'svs_canvas_read' or (name == 'svs' and is_read_command(args.get('command'))):
            return await run()
        async with self._write_lock:
            return await run()

    async def start_sing(self, args: dict[str, Any], *, session: Optional[str] = None,
                         wait_ms: Optional[int] = None, read_only: bool = False) -> tuple[asyncio.subprocess.Process, dict[str, Any]]:
        """Submit ``svs_sing --async`` and read the first NDJSON line.

        Returns the live process plus the first result (usually ``pending``).
        When the first line is not pending (cached job or failure), the child
        exits after printing that single line; :meth:`await_sing_settle` on the
        process returns an empty/failed record instead, so callers should only
        schedule a settle task when ``status == 'pending'``.
        """
        if self._closed:
            raise BridgeError('插件已关闭。', 'closed')
        wait = clamp_wait(self.wait_ms if wait_ms is None else wait_ms)
        node_path = await self.ensure_node()
        cmd = [node_path, str(CLI), '--data-dir', str(self.home), 'tool', 'svs_sing', '--async', '--wait', str(wait)]
        sid = sanitize_session(session)
        if sid:
            cmd += ['--session', sid]
        if read_only:
            cmd.append('--read-only')
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                creationflags=_NO_WINDOW,
            )
        except FileNotFoundError as exc:
            raise BridgeError('找不到 Node.js，请检查插件配置 bridge.node_path。', 'node-missing') from exc
        self.active.add(proc)
        try:
            assert proc.stdin is not None and proc.stdout is not None
            payload = json.dumps(args, ensure_ascii=False).encode('utf-8')
            proc.stdin.write(payload)
            await proc.stdin.drain()
            proc.stdin.close()
            raw = await asyncio.wait_for(proc.stdout.readline(), timeout=FIRST_LINE_TIMEOUT_SECONDS)
        except asyncio.TimeoutError as exc:
            await self._kill(proc)
            self.active.discard(proc)
            raise BridgeError('合成任务提交超时。', 'timeout') from exc
        except Exception:
            await self._kill(proc)
            self.active.discard(proc)
            raise
        if not raw:
            code: Optional[int] = None
            try:
                code = await asyncio.wait_for(proc.wait(), timeout=5)
            except asyncio.TimeoutError as exc:
                await self._kill(proc)
                self.active.discard(proc)
                raise BridgeError('svs_sing 未返回结果', 'tool') from exc
            err = await proc.stderr.read() if proc.stderr is not None else b''
            self.active.discard(proc)
            detail = self._clean_stderr(err, code)
            raise BridgeError(detail or 'svs_sing 未返回结果', 'tool')
        try:
            data = json.loads(raw.decode('utf-8', 'replace'))
        except json.JSONDecodeError as exc:
            await self._kill(proc)
            self.active.discard(proc)
            raise BridgeError('svs_sing 返回了无法解析的结果。', 'tool') from exc
        if not isinstance(data, dict):
            await self._kill(proc)
            self.active.discard(proc)
            raise BridgeError('svs_sing 返回了意外结果。', 'tool')
        return proc, data

    async def await_sing_settle(self, proc: asyncio.subprocess.Process, wait_ms: Optional[int] = None) -> dict[str, Any]:
        """Read the final NDJSON line for a pending render and reap the process."""
        wait = clamp_wait(self.wait_ms if wait_ms is None else wait_ms)
        final: dict[str, Any]
        raw = b''
        try:
            assert proc.stdout is not None
            raw = await asyncio.wait_for(proc.stdout.readline(), timeout=wait / 1000 + SETTLE_SLACK_SECONDS)
        except asyncio.TimeoutError:
            await self._kill(proc)
            self.active.discard(proc)
            return {'status': 'failed', 'error': '合成等待超时'}
        except asyncio.CancelledError:
            await self._kill(proc)
            self.active.discard(proc)
            raise
        parsed: Optional[dict[str, Any]] = None
        if raw:
            try:
                candidate = json.loads(raw.decode('utf-8', 'replace'))
                if isinstance(candidate, dict):
                    parsed = candidate
            except json.JSONDecodeError:
                parsed = None
        if parsed is not None:
            final = parsed
        else:
            err = b''
            code: Optional[int] = None
            try:
                code = await asyncio.wait_for(proc.wait(), timeout=5)
                err = await proc.stderr.read() if proc.stderr is not None else b''
            except asyncio.TimeoutError:
                await self._kill(proc)
            detail = self._clean_stderr(err, code)
            final = {'status': 'failed', 'error': detail or '合成进程未返回最终结果'}
        try:
            await asyncio.wait_for(proc.wait(), timeout=5)
        except asyncio.TimeoutError:
            await self._kill(proc)
        self.active.discard(proc)
        return final

    async def reap_process(self, proc: asyncio.subprocess.Process) -> None:
        """Wait briefly for a non-pending ``svs_sing --async`` child to exit."""
        try:
            await asyncio.wait_for(proc.wait(), timeout=15)
        except (asyncio.TimeoutError, ProcessLookupError):
            await self._kill(proc)
        self.active.discard(proc)

    # ------------------------------------------------------------- Web UI

    def _prune_chunks(self) -> None:
        now = time.monotonic()
        for key in [key for key, (_, expires) in self._chunks.items() if expires <= now]:
            self._chunks.pop(key, None)

    def _pack_result(self, result: Any) -> Any:
        try:
            text = json.dumps(result, ensure_ascii=False, separators=(',', ':'))
        except (TypeError, ValueError):
            return result
        raw = text.encode('utf-8')
        if len(raw) <= RESULT_CHUNK_THRESHOLD_BYTES:
            return result
        self._prune_chunks()
        key = uuid.uuid4().hex
        self._chunks[key] = (text, time.monotonic() + CHUNK_TTL_SECONDS)
        return {'__chunked': key, 'size': len(raw)}

    def _chunk_slice(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_chunks()
        key = fields.get('id')
        if not isinstance(key, str) or key == '':
            raise BridgeError('缺少分块结果 id。', 'invalid')
        entry = self._chunks.get(key)
        if entry is None:
            raise BridgeError('分块结果已过期，请重试。', 'not-found')
        text, _ = entry
        try:
            start = int(fields.get('start', 0))
        except (TypeError, ValueError) as exc:
            raise BridgeError('无效的分块偏移。', 'invalid') from exc
        if start < 0:
            raise BridgeError('无效的分块偏移。', 'invalid')
        part = text[start:start + RESULT_CHUNK_CHARS]
        next_offset = start + len(part)
        done = next_offset >= len(text)
        if done:
            self._chunks.pop(key, None)
        return {'text': part, 'next': next_offset, 'done': done}

    def _save_export_midi(self, value: Any) -> None:
        if not isinstance(value, dict):
            return
        payload = value.get('base64')
        if not isinstance(payload, str) or payload == '':
            return
        raw_name = Path(str(value.get('name') or 'song.mid')).name
        if raw_name == '':
            raw_name = 'song.mid'
        if not raw_name.lower().endswith('.mid'):
            raw_name += '.mid'
        try:
            data = base64.b64decode(payload, validate=True)
            folder = self.home / 'exports'
            folder.mkdir(parents=True, exist_ok=True)
            (folder / raw_name[:120]).write_bytes(data)
        except (ValueError, OSError) as exc:
            self._logger.warning('SVS: export fallback write skipped (%s)', type(exc).__name__)

    # ---- uploads

    def _upload_begin(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_uploads()
        if len(self._uploads) >= MAX_UPLOAD_SESSIONS:
            raise BridgeError('上传会话过多，请先完成或取消现有上传。', 'invalid')
        name = Path(str(fields.get('name') or 'upload.mid')).name
        if name == '' or name in ('.', '..'):
            name = 'upload.mid'
        name = name[:120]
        suffix = Path(name).suffix
        if not suffix or len(suffix) > 16 or any(ch in suffix for ch in '/\\'):
            suffix = '.mid'
        folder = self.home / 'uploads'
        folder.mkdir(parents=True, exist_ok=True)
        uid = uuid.uuid4().hex
        path = folder / f'{uid}{suffix}'
        try:
            handle = path.open('wb')
        except OSError as exc:
            raise BridgeError(f'无法创建上传临时文件：{exc}', 'io') from exc
        self._uploads[uid] = {
            'path': path, 'name': name, 'handle': handle, 'size': 0,
            'chunks': 0, 'expires': time.monotonic() + 300,
        }
        return {'id': uid}

    def _resolve_upload_file(self, path: Path) -> Path:
        """Resolve a temp file and require a direct real file inside the uploads dir."""
        upload_root = (self.home / 'uploads').resolve()
        try:
            resolved = path.resolve(strict=True)
        except OSError as exc:
            raise BridgeError('上传的曲谱临时文件不存在。', 'not-found') from exc
        if resolved.parent != upload_root or not resolved.is_file():
            raise BridgeError('曲谱文件必须来自专用上传目录。', 'invalid')
        return resolved

    def _prune_uploads(self) -> None:
        now = time.monotonic()
        for uid in [key for key, item in self._uploads.items() if item.get('expires', 0) <= now]:
            upload = self._uploads.pop(uid)
            try:
                upload['handle'].close()
            except OSError:
                pass
            try:
                upload['path'].unlink(missing_ok=True)
            except OSError:
                pass

    def _upload_chunk(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_uploads()
        uid = fields.get('id')
        if not isinstance(uid, str) or uid not in self._uploads:
            raise BridgeError('上传会话不存在或已过期。', 'not-found')
        data = fields.get('data')
        if not isinstance(data, str) or data == '':
            raise BridgeError('缺少上传分片数据。', 'invalid')
        if len(data) > UPLOAD_MAX_CHUNK_B64_CHARS:
            raise BridgeError('上传分片过大。', 'invalid')
        upload = self._uploads[uid]
        if upload['chunks'] >= UPLOAD_MAX_CHUNKS:
            raise BridgeError('上传分片数量超限。', 'invalid')
        try:
            raw = base64.b64decode(data, validate=True)
        except ValueError as exc:
            raise BridgeError('上传分片不是有效的 Base64。', 'invalid') from exc
        if upload['size'] + len(raw) > UPLOAD_MAX_BYTES:
            raise BridgeError('曲谱文件超过 32 MiB 上限。', 'invalid')
        try:
            upload['handle'].write(raw)
        except OSError as exc:
            raise BridgeError(f'写入上传临时文件失败：{exc}', 'io') from exc
        upload['size'] += len(raw)
        upload['chunks'] += 1
        upload['expires'] = time.monotonic() + 300
        return {'received': upload['size']}

    def _upload_finish(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_uploads()
        uid = fields.get('id')
        if not isinstance(uid, str) or uid not in self._uploads:
            raise BridgeError('上传会话不存在或已过期。', 'not-found')
        upload = self._uploads.pop(uid)
        path: Path = upload['path']
        name: str = str(fields.get('name') or upload['name'])
        name = Path(name).name or upload['name']
        try:
            upload['handle'].close()
        except OSError:
            pass
        if upload['size'] <= 0:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            raise BridgeError('曲谱文件为空。', 'invalid')
        try:
            resolved = self._resolve_upload_file(path)
        except BridgeError:
            path.unlink(missing_ok=True)
            raise
        token = uuid.uuid4().hex
        self._analyze_files[token] = resolved
        try:
            return self._start_job('analyze', {'uploadToken': token, 'name': name})
        except Exception:
            self._analyze_files.pop(token, None)
            try:
                resolved.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def _upload_abort(self, fields: dict[str, Any]) -> dict[str, Any]:
        uid = fields.get('id')
        upload = self._uploads.pop(uid, None) if isinstance(uid, str) else None
        if upload is not None:
            try:
                upload['handle'].close()
            except OSError:
                pass
            try:
                upload['path'].unlink(missing_ok=True)
            except OSError:
                pass
        return {}

    # ---- large request blobs

    def _prune_payloads(self) -> None:
        now = time.monotonic()
        for uid in [key for key, item in self._payloads.items() if item.get('expires', 0) <= now]:
            self._payloads.pop(uid, None)

    def _payload_begin(self, fields: dict[str, Any]) -> dict[str, Any]:
        del fields
        self._prune_payloads()
        if len(self._payloads) >= MAX_PAYLOAD_SESSIONS:
            raise BridgeError('大请求会话过多，请稍后重试。', 'invalid')
        uid = uuid.uuid4().hex
        self._payloads[uid] = {'chunks': [], 'size': 0, 'expires': time.monotonic() + PAYLOAD_TTL_SECONDS}
        return {'id': uid}

    def _payload_chunk(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_payloads()
        uid = fields.get('id')
        entry = self._payloads.get(uid) if isinstance(uid, str) else None
        if entry is None:
            raise BridgeError('大请求会话不存在或已过期。', 'not-found')
        data = fields.get('data')
        if not isinstance(data, str) or data == '':
            raise BridgeError('缺少大请求分片数据。', 'invalid')
        if len(data) > PAYLOAD_MAX_CHUNK_B64_CHARS:
            raise BridgeError('大请求分片过大。', 'invalid')
        if len(entry['chunks']) >= PAYLOAD_MAX_CHUNKS:
            raise BridgeError('大请求分片数量超限。', 'invalid')
        try:
            raw = base64.b64decode(data, validate=True)
        except ValueError as exc:
            raise BridgeError('大请求分片不是有效的 Base64。', 'invalid') from exc
        if entry['size'] + len(raw) > PAYLOAD_MAX_BYTES:
            raise BridgeError('大请求超过 8 MiB 上限。', 'invalid')
        entry['chunks'].append(raw)
        entry['size'] += len(raw)
        entry['expires'] = time.monotonic() + PAYLOAD_TTL_SECONDS
        return {'received': entry['size']}

    def _payload_cancel(self, fields: dict[str, Any]) -> dict[str, Any]:
        uid = fields.get('id')
        if isinstance(uid, str):
            self._payloads.pop(uid, None)
        return {}

    def _take_payload(self, fields: dict[str, Any]) -> dict[str, Any]:
        """Resolve a ``{"__payloadRef": id}`` reference into the uploaded JSON object."""
        if set(fields) != {'__payloadRef'}:
            return fields
        self._prune_payloads()
        uid = fields.get('__payloadRef')
        entry = self._payloads.pop(uid, None) if isinstance(uid, str) else None
        if entry is None:
            raise BridgeError('大请求数据不存在或已过期，请重试。', 'not-found')
        try:
            decoded = json.loads(b''.join(entry['chunks']).decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise BridgeError('大请求数据不是有效的 JSON。', 'invalid') from exc
        if not isinstance(decoded, dict):
            raise BridgeError('大请求数据应为 JSON 对象。', 'invalid')
        return decoded

    # ---- long jobs

    def _prune_jobs(self) -> None:
        now = time.monotonic()
        for ticket in [key for key, job in self._jobs.items() if job.get('expires', 0) <= now and job.get('state') != 'running']:
            self._jobs.pop(ticket, None)

    def _start_job(self, op: str, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_jobs()
        ticket = uuid.uuid4().hex
        job: dict[str, Any] = {
            'state': 'running', 'op': op, 'value': None, 'error': '',
            'expires': time.monotonic() + JOB_TTL_SECONDS, 'task': None,
        }
        self._jobs[ticket] = job
        task = asyncio.create_task(self._run_job(ticket, op, fields))
        job['task'] = task
        self._job_tasks.add(task)
        task.add_done_callback(self._job_tasks.discard)
        return {'ticket': ticket}

    def _start_async_job(self, fields: dict[str, Any]) -> dict[str, Any]:
        job_op = fields.get('op')
        if not isinstance(job_op, str) or job_op not in ASYNC_RPC_OPS:
            raise BridgeError(f'未知后台任务 {job_op!r}。', 'invalid')
        job_fields = fields.get('fields')
        if job_fields is None:
            job_fields = {}
        if not isinstance(job_fields, dict):
            raise BridgeError('后台任务参数应为 JSON 对象。', 'invalid')
        return self._start_job(job_op, job_fields)

    async def _run_analyze_job(self, fields: dict[str, Any]) -> Any:
        """Analyze only an upload.finish-registered file; clean up only that verified path."""
        token = fields.get('uploadToken')
        path = self._analyze_files.pop(token, None) if isinstance(token, str) else None
        if path is None:
            raise BridgeError('曲谱分析任务缺少已登记的上传文件。', 'invalid')
        try:
            real_path = self._resolve_upload_file(path)
            name = str(fields.get('name') or path.name)
            return await self._api('analyze', file=str(real_path), name=name)
        finally:
            try:
                resolved = path.resolve()
                if resolved.parent == (self.home / 'uploads').resolve():
                    resolved.unlink(missing_ok=True)
            except OSError:
                pass

    async def _run_job_op(self, op: str, fields: dict[str, Any]) -> Any:
        if op in ('segment.render', 'segment.predict'):
            return await self._api(op, body=fields.get('body') or {})
        if op == 'analyze':
            async with self._write_lock:
                return await self._run_analyze_job(fields)
        if op in JOB_LOCKED_OPS:
            async with self._write_lock:
                return await self._rpc_dispatch(op, fields)
        return await self._rpc_dispatch(op, fields)

    async def _run_job(self, ticket: str, op: str, fields: dict[str, Any]) -> None:
        job = self._jobs.get(ticket)
        if job is None:
            return
        try:
            value = await self._run_job_op(op, fields)
        except asyncio.CancelledError:
            job['state'] = 'cancelled'
            job['expires'] = time.monotonic() + 60
            raise
        except Exception as exc:
            job['state'] = 'failed'
            job['error'] = str(exc)
            job['expires'] = time.monotonic() + JOB_TTL_SECONDS
            return
        if job.get('state') == 'running':
            job['state'] = 'done'
            job['value'] = value
        job['expires'] = time.monotonic() + JOB_TTL_SECONDS

    def _job_poll(self, fields: dict[str, Any]) -> dict[str, Any]:
        self._prune_jobs()
        ticket = fields.get('ticket')
        job = self._jobs.get(ticket) if isinstance(ticket, str) else None
        if job is None:
            raise BridgeError('后台任务不存在或已过期。', 'not-found')
        result: dict[str, Any] = {'state': job['state']}
        if job['state'] == 'done':
            result['value'] = job['value']
        elif job['state'] == 'failed':
            result['error'] = job['error'] or '任务失败'
        return result

    def _job_cancel(self, fields: dict[str, Any]) -> dict[str, Any]:
        ticket = fields.get('ticket')
        job = self._jobs.get(ticket) if isinstance(ticket, str) else None
        if job is not None:
            task = job.get('task')
            if isinstance(task, asyncio.Task) and not task.done():
                task.cancel()
            if job.get('state') == 'running':
                job['state'] = 'cancelled'
            job['expires'] = time.monotonic() + 60
        return {}

    # ---- RPC dispatch

    async def _rpc_dispatch(self, op: str, fields: dict[str, Any]) -> Any:
        if op == 'runtime.status':
            return await self.runtime_status(refresh=False)
        if op == 'runtime.ensure':
            return await self.runtime_status(refresh=True)
        if op == 'capabilities':
            value = dict(await self._api('capabilities') or {})
            value['songEditor'] = {
                **(value.get('songEditor') or {}),
                'syllableEdits': True, 'annotations': True, 'languages': True,
                'scoreEditor': True, 'canvases': True, 'segmentRender': True,
            }
            # WebUI calls are only reachable by a logged-in dashboard user.
            value['writable'] = True
            return value
        if op == 'songs':
            return await self._api('songs')
        if op == 'song':
            return await self._api('song', id=fields.get('id'))
        if op == 'export.midi':
            value = await self._api('export.midi', id=fields.get('id'))
            self._save_export_midi(value)
            return value
        if op == 'edit':
            return await self._api('edit', id=fields.get('id'), patch=fields.get('patch') or {})
        if op == 'delete':
            return await self._api('delete', id=fields.get('id'))
        if op == 'preview':
            return await self._api('preview', body=fields.get('body') or {})
        if op == 'canvases':
            return await self._api('canvases')
        if op == 'canvas.get':
            return await self._api('canvas.get', key=fields.get('key'))
        if op == 'canvas.save':
            return await self._api('canvas.save', key=fields.get('key'), patch=fields.get('patch') or {})
        if op == 'score.save':
            return await self._api('score.save', id=fields.get('id'), patch=fields.get('patch') or {})
        if op == 'create':
            return await self._api('create', body=fields.get('body') or {})
        if op == 'config.get':
            return await self._api('config.get')
        if op == 'config.save':
            return await self._api('config.save', patch=fields.get('patch') or {})
        if op == 'voicebanks':
            provider_id = fields.get('providerId')
            if isinstance(provider_id, str) and provider_id != '':
                return await self._api('voicebanks', providerId=provider_id)
            return await self._api('voicebanks')
        if op == 'lexicon':
            language = fields.get('language')
            if isinstance(language, str) and language != '':
                return await self._api('lexicon', language=language)
            return await self._api('lexicon')
        if op == 'usage':
            provider_id = fields.get('providerId')
            if isinstance(provider_id, str) and provider_id != '':
                return await self._api('usage', providerId=provider_id)
            return await self._api('usage')
        if op == 'media.usage':
            return await self._api('media.usage')
        if op == 'media.clear':
            return await self._api('media.clear')
        raise BridgeError(f'未知操作 {op!r}。', 'invalid')

    async def _locked_web_action(self, op: str, fields: dict[str, Any]) -> Any:
        async with self._write_lock:
            return await self._rpc_dispatch(op, fields)

    async def web_rpc(self, kind: str, op: str, fields: dict[str, Any]) -> Any:
        """Handle one WebUI query/action call from ``plugin.py``."""
        if self._closed:
            raise BridgeError('插件已关闭。', 'closed')
        if not isinstance(op, str) or op == '':
            raise BridgeError('缺少 op。', 'invalid')
        if not isinstance(fields, dict):
            raise BridgeError('payload 应为 JSON 对象。', 'invalid')
        fields = self._take_payload(fields)
        if kind == 'query':
            if op == 'job.poll':
                result: Any = self._job_poll(fields)
            elif op == 'result.chunk':
                result = self._chunk_slice(fields)
            elif op in WEB_QUERY_OPS:
                result = await self._rpc_dispatch(op, fields)
            else:
                raise BridgeError(f'未知查询 {op!r}。', 'invalid')
        elif kind == 'action':
            if op == 'job.start':
                result = self._start_async_job(fields)
            elif op == 'job.cancel':
                result = self._job_cancel(fields)
            elif op == 'payload.begin':
                result = self._payload_begin(fields)
            elif op == 'payload.chunk':
                result = self._payload_chunk(fields)
            elif op == 'payload.cancel':
                result = self._payload_cancel(fields)
            elif op == 'upload.begin':
                result = self._upload_begin(fields)
            elif op == 'upload.chunk':
                result = self._upload_chunk(fields)
            elif op == 'upload.finish':
                result = self._upload_finish(fields)
            elif op == 'upload.abort':
                result = self._upload_abort(fields)
            elif op in WEB_ACTION_OPS:
                try:
                    result = await asyncio.wait_for(
                        self._locked_web_action(op, fields),
                        timeout=WEB_ACTION_TIMEOUT_SECONDS,
                    )
                except asyncio.TimeoutError as exc:
                    raise BridgeError('曲库写入繁忙或超时，请稍后重试。', 'busy') from exc
            else:
                raise BridgeError(f'未知操作 {op!r}。', 'invalid')
        else:
            raise BridgeError('未知 RPC 类型。', 'invalid')
        return self._pack_result(result)
