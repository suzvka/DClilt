"""MaiBot adapter for DClilt: six host-neutral tools plus the shared library WebUI.

The core stays untouched. This module only:
- registers the six catalog tools verbatim from ``catalog.json``;
- runs the bundled ``svs.mjs`` / ``svs-api.mjs`` CLIs through ``dclilt_bridge``;
- submits ``svs_sing`` in core's native background mode (``--async``) and wakes
  the originating chat stream with ``maisaka.proactive.trigger`` once settled;
- exposes two static WebUI APIs (``webui_query`` / ``webui_action``) for the
  bundled ``<svs-panel>`` page.

Audio delivery ends at the audio file path returned in the tool result: this
plugin never calls any send capability.
"""

import asyncio
import base64
import json
import sys
from pathlib import Path
from typing import Any, Optional

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from maibot_sdk import API, Field, MaiBotPlugin, PluginConfigBase, Tool  # noqa: E402

import dclilt_bridge  # noqa: E402
from dclilt_bridge import (  # noqa: E402
    Bridge,
    BridgeError,
    DEFAULT_WAIT_MS,
    MAX_WAIT_MS,
    MIN_WAIT_MS,
    clamp_wait,
    format_tool_result,
    sing_pending_result,
    sing_settled_intent,
)

EXPECTED_TOOLS = ('svs', 'svs_sing', 'svs_melody', 'svs_canvas', 'svs_canvas_read', 'svs_canvas_edit')
TOOL_TIMEOUT_MS = 120_000

_CATALOG_PATH = ROOT / 'catalog.json'
if not _CATALOG_PATH.is_file():
    raise RuntimeError('catalog.json 缺失：请使用 tools/package-maibot.py 构建插件包')
_CATALOG = json.loads(_CATALOG_PATH.read_text(encoding='utf-8'))
TOOL_SPECS: dict[str, dict[str, Any]] = {spec['name']: spec for spec in _CATALOG}
if set(TOOL_SPECS) != set(EXPECTED_TOOLS):
    raise RuntimeError(f'catalog.json 工具集不符合预期：{sorted(TOOL_SPECS)}')


def _tool(name: str):
    spec = TOOL_SPECS[name]
    return Tool(
        name=spec['name'],
        description=spec['description'],
        parameters=spec['parameters'],
        visibility='visible',
        timeout_ms=TOOL_TIMEOUT_MS,
    )


class PluginSection(PluginConfigBase):
    """Plugin lifecycle section required by MaiBot's config version protocol."""

    __ui_label__ = '插件'

    config_version: str = Field(default='1.0.0', description='配置版本号')
    enabled: bool = Field(
        default=True,
        description='是否启用插件',
        json_schema_extra={'label': '启用插件'},
    )


class BridgeSection(PluginConfigBase):
    """Host bridge knobs (Token and voicebank live in the WebUI panel config)."""

    __ui_label__ = '运行桥接'

    node_path: str = Field(
        default='',
        description='Node.js >= 22.19 可执行文件路径；留空自动探测并按需下载便携运行时',
        json_schema_extra={'label': 'Node 路径'},
    )
    wait_ms: int = Field(
        default=DEFAULT_WAIT_MS,
        ge=MIN_WAIT_MS,
        le=MAX_WAIT_MS,
        description='单次合成/工具等待上限（毫秒）',
        json_schema_extra={'label': '等待上限 (ms)'},
    )
    allow_writes: bool = Field(
        default=False,
        description='允许聊天工具写入共享曲库；关闭时对全部工具传 --read-only，由核心拒绝写操作',
        json_schema_extra={'label': '允许聊天写入曲库'},
    )


class DCliltConfig(PluginConfigBase):
    plugin: PluginSection = Field(default_factory=PluginSection)
    bridge: BridgeSection = Field(default_factory=BridgeSection)


class DCliltPlugin(MaiBotPlugin):
    config_model = DCliltConfig

    def __init__(self) -> None:
        super().__init__()
        self._home: Optional[Path] = None
        self._bridge: Optional[Bridge] = None
        self._tasks: set[asyncio.Task[Any]] = set()
        self._closed = False

    # ------------------------------------------------------------ lifecycle

    async def on_load(self) -> None:
        self._closed = False
        self._home = Path(self.ctx.paths.data_dir).resolve()
        node_path, wait_ms, _ = self._bridge_settings()
        self._bridge = Bridge(
            self._home,
            node_path=node_path,
            wait_ms=wait_ms,
            logger=self._get_logger(),
        )
        try:
            await asyncio.wait_for(self._bridge.start(), timeout=60)
        except asyncio.TimeoutError:
            self._get_logger().warning('DClilt: initial startup timed out; continuing lazily')
        except Exception as exc:
            self._get_logger().warning('DClilt: bridge startup warning: %s', type(exc).__name__)
        self._get_logger().info('DClilt ready: data %s', self._home)

    async def on_config_update(self, scope: str, config_data: dict[str, Any], version: str) -> None:
        if scope != 'self':
            return
        section = config_data.get('bridge') if isinstance(config_data, dict) else None
        if self._bridge is not None and isinstance(section, dict):
            self._bridge.set_node_path(str(section.get('node_path') or ''))
            self._bridge.wait_ms = clamp_wait(section.get('wait_ms'))

    async def on_unload(self) -> None:
        self._closed = True
        tasks = list(self._tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._tasks.clear()
        bridge = self._bridge
        self._bridge = None
        if bridge is not None:
            await bridge.close()

    # -------------------------------------------------------------- helpers

    def _bridge_settings(self) -> tuple[str, int, bool]:
        try:
            section = self.config.bridge
            return str(section.node_path or '').strip(), clamp_wait(section.wait_ms), bool(section.allow_writes)
        except Exception:
            return '', DEFAULT_WAIT_MS, False

    def _require_bridge(self) -> Bridge:
        if self._bridge is None:
            raise RuntimeError('DClilt 插件尚未初始化（on_load 未执行）。')
        return self._bridge

    @staticmethod
    def _session_of(kwargs: dict[str, Any]) -> Optional[str]:
        value = kwargs.get('stream_id') or kwargs.get('chat_id') or ''
        text = str(value).strip()
        return text or None

    async def _call_tool(self, name: str, kwargs: dict[str, Any]) -> dict[str, Any]:
        if self._closed:
            return {'success': False, 'content': '插件已关闭。', 'error': '插件已关闭。'}
        try:
            bridge = self._require_bridge()
            spec = TOOL_SPECS[name]
            properties = spec['parameters'].get('properties')
            props = properties if isinstance(properties, dict) else {}
            args = {key: value for key, value in kwargs.items() if key in props}
            session = self._session_of(kwargs)
            _, wait_ms, allow_writes = self._bridge_settings()
            if name == 'svs_sing':
                return await self._submit_sing(bridge, args, session, wait_ms, read_only=not allow_writes)
            return await bridge.call_tool(
                name, args, session=session, wait_ms=wait_ms, read_only=not allow_writes,
            )
        except BridgeError as exc:
            return {'success': False, 'content': str(exc), 'error': str(exc), 'code': exc.code}
        except Exception as exc:
            self._get_logger().exception('DClilt tool %s failed', name)
            message = f'DClilt 工具执行失败：{type(exc).__name__}: {exc}'
            return {'success': False, 'content': message, 'error': message}

    async def _submit_sing(self, bridge: Bridge, args: dict[str, Any], session: Optional[str],
                           wait_ms: int, *, read_only: bool = False) -> dict[str, Any]:
        proc, first = await bridge.start_sing(args, session=session, wait_ms=wait_ms, read_only=read_only)
        if first.get('status') == 'pending':
            job_id = str(first.get('jobId') or '')
            task = asyncio.create_task(self._settle_sing(bridge, proc, job_id, session, wait_ms))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return sing_pending_result(first)
        await bridge.reap_process(proc)
        return format_tool_result('svs_sing', first)

    async def _settle_sing(self, bridge: Bridge, proc: asyncio.subprocess.Process, job_id: str,
                           session: Optional[str], wait_ms: int) -> None:
        try:
            final = await bridge.await_sing_settle(proc, wait_ms)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            final = {'status': 'failed', 'jobId': job_id, 'error': f'{type(exc).__name__}: {exc}'}
        if self._closed or not session:
            return
        intent = sing_settled_intent(final, job_id)
        try:
            result = await self.ctx.maisaka.proactive.trigger(
                session, intent, reason='DClilt 合成完成',
            )
        except Exception as exc:
            self._get_logger().warning('DClilt: proactive trigger failed (%s)', type(exc).__name__)
            return
        if isinstance(result, dict) and result.get('success') is False:
            self._get_logger().warning(
                'DClilt: proactive trigger rejected: %s',
                result.get('error') or result.get('error_code') or 'unknown',
            )

    # ---------------------------------------------------------------- tools

    @_tool('svs')
    async def tool_svs(self, **kwargs: Any) -> dict[str, Any]:
        return await self._call_tool('svs', kwargs)

    @_tool('svs_sing')
    async def tool_svs_sing(self, **kwargs: Any) -> dict[str, Any]:
        return await self._call_tool('svs_sing', kwargs)

    @_tool('svs_melody')
    async def tool_svs_melody(self, **kwargs: Any) -> dict[str, Any]:
        return await self._call_tool('svs_melody', kwargs)

    @_tool('svs_canvas')
    async def tool_svs_canvas(self, **kwargs: Any) -> dict[str, Any]:
        return await self._call_tool('svs_canvas', kwargs)

    @_tool('svs_canvas_read')
    async def tool_svs_canvas_read(self, **kwargs: Any) -> dict[str, Any]:
        return await self._call_tool('svs_canvas_read', kwargs)

    @_tool('svs_canvas_edit')
    async def tool_svs_canvas_edit(self, **kwargs: Any) -> dict[str, Any]:
        return await self._call_tool('svs_canvas_edit', kwargs)

    # ---------------------------------------------------------------- WebUI

    @staticmethod
    def _decode_web_payload(op: Any, payload: Any) -> tuple[str, dict[str, Any]]:
        if not isinstance(op, str) or op.strip() == '':
            raise ValueError('缺少 op')
        fields: Any = {}
        if isinstance(payload, str) and payload.strip() != '':
            try:
                raw = base64.b64decode(payload, validate=True)
                fields = json.loads(raw.decode('utf-8'))
            except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ValueError('payload 不是有效的 Base64 UTF-8 JSON') from exc
        if not isinstance(fields, dict):
            raise ValueError('payload 应为 JSON 对象')
        return op.strip(), fields

    async def _web_call(self, kind: str, op: Any, payload: Any) -> Any:
        # MaiBot's WebUI gateway replaces any raised exception with a generic
        # 502 message, so handled failures travel back as a structured envelope
        # that webui/app.js turns into a readable Error.
        try:
            decoded_op, fields = self._decode_web_payload(op, payload)
            if self._closed:
                raise BridgeError('插件已关闭。', 'closed')
            bridge = self._require_bridge()
            return await bridge.web_rpc(kind, decoded_op, fields)
        except BridgeError as exc:
            return {'__dcliltError': {'code': exc.code, 'message': str(exc)}}
        except ValueError as exc:
            return {'__dcliltError': {'code': 'invalid', 'message': str(exc)}}
        except RuntimeError as exc:
            return {'__dcliltError': {'code': 'bridge', 'message': str(exc)}}
        except Exception as exc:
            self._get_logger().exception('DClilt WebUI %s failed', kind)
            return {'__dcliltError': {'code': 'internal', 'message': f'{type(exc).__name__}: {exc}'}}

    @API('webui_query', description='DClilt 曲库只读查询', version='1')
    async def webui_query(self, op: str = '', payload: str = '') -> Any:
        return await self._web_call('query', op, payload)

    @API('webui_action', description='DClilt 曲库写入、上传与长任务操作', version='1')
    async def webui_action(self, op: str = '', payload: str = '') -> Any:
        return await self._web_call('action', op, payload)


def create_plugin() -> DCliltPlugin:
    return DCliltPlugin()
