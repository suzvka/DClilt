#!/usr/bin/env python3
"""Check the MaiBot plugin: red lines, manifest, WebUI, SDK contract, bridge and packaging.

The check rebuilds ``.out/maibot/dclilt-maibot-<version>.zip`` via
``tools/package-maibot.py`` and exercises the unpacked plugin with the real
``maibot-plugin-sdk`` (>= 2.24) and the bundled Node core.

Run: python tools/maibot-check.py [--base <git ref>] [--skip-hygiene]
"""

import argparse
import ast
import asyncio
import base64
import hashlib
import importlib.util
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Any, Callable, Optional

sys.dont_write_bytecode = True

TOOLS_DIR = Path(__file__).resolve().parent
ROOT = TOOLS_DIR.parent

EXPECTED_TOOLS = ('svs', 'svs_sing', 'svs_melody', 'svs_canvas', 'svs_canvas_read', 'svs_canvas_edit')
EXAMPLE_ID = 'sq_2394ea7933'
SEMVER = re.compile(r'^\d+\.\d+\.\d+$')
PLUGIN_ID_RE = re.compile(r'^[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)+$')
MAX_HTML_BYTES = 2 * 1024 * 1024
MAX_HOST_RESULT_BYTES = 512 * 1024
UPLOAD_CHUNK_BYTES = 24_000

PROTECTED_PATHS = (
    'core', 'bin', 'web', 'index.js', 'client.js', 'dsh-schema.js', 'adapters/astrbot',
    'tools/astrbot_plugin.py', 'tools/package-astrbot.py', 'tools/install-astrbot.py',
    'tools/selftest.mjs', 'tools/astrbot-check.py',
)
ALLOWED_NEW_FILES = {
    'tools/build-maibot-web.mjs', 'tools/package-maibot.py', 'tools/maibot-check.py',
    '.github/workflows/publish-maibot-plugin.yml',
}
ALLOWED_MODIFIED_FILES = {
    'package.json', '.gitignore', '.github/workflows/test.yml',
    '.github/workflows/publish-astrbot-plugin.yml',
    'README.md', 'INSTALL.md', 'AGENTS.md', 'CHANGELOG.md',
}
PARAMETER_KEYS = {
    'type', 'required', 'max_length', 'minimum', 'maximum', 'choices', 'items', 'properties', 'max_items',
}

FIXTURE_MIDI = bytes.fromhex(
    '4d546864000000060000000101e04d54726b0000001600903c608360803c0000903e608360803e0000ff2f00'
)


# ---------------------------------------------------------------- helpers


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ['git', '-C', str(ROOT), *args], check=check, capture_output=True,
        text=True, encoding='utf-8', errors='replace',
    )


def is_protected(path: str) -> bool:
    return any(path == item or path.startswith(item + '/') for item in PROTECTED_PATHS)


def allowed_change(path: str) -> bool:
    return (
        path.startswith('adapters/maibot/')
        or path in ALLOWED_NEW_FILES
        or path in ALLOWED_MODIFIED_FILES
    )


async def raises(exc_type: type[BaseException], needle: str, awaitable: Any) -> BaseException:
    try:
        await awaitable
    except exc_type as exc:
        assert needle in str(exc), (needle, str(exc))
        return exc
    raise AssertionError(f'expected {exc_type.__name__} containing {needle!r}')


async def wait_until(predicate: Callable[[], bool], timeout: float = 30.0, interval: float = 0.05) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    raise AssertionError('timed out waiting for condition')


async def poll_job(bridge: Any, ticket: str, timeout: float = 10.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while True:
        state = await bridge.web_rpc('query', 'job.poll', {'ticket': ticket})
        if state.get('state') != 'running' or time.monotonic() >= deadline:
            return state
        await asyncio.sleep(0.05)


def metadata_version() -> str:
    text = (ROOT / 'adapters' / 'astrbot' / 'metadata.yaml').read_text(encoding='utf-8')
    match = re.search(r'^version:\s*["\']?([^"\'\s#]+)', text, re.M)
    assert match is not None, 'metadata.yaml has no version'
    return match.group(1)


def version_tuple(value: str) -> tuple[int, int, int]:
    major, minor, patch = (int(part) for part in value.split('.'))
    return major, minor, patch


def b64_fields(fields: dict[str, Any]) -> str:
    raw = json.dumps(fields, ensure_ascii=False).encode('utf-8')
    return base64.b64encode(raw).decode('ascii')


def make_midi(note_count: int) -> bytes:
    track = bytearray(b'\x00\xff\x51\x03\x07\xa1\x20')
    for _ in range(note_count):
        track += b'\x00\x90\x3c\x60'
        track += b'\x83\x60\x80\x3c\x00'
    track += b'\x00\xff\x2f\x00'
    header = (
        b'MThd' + (6).to_bytes(4, 'big') + (0).to_bytes(2, 'big')
        + (1).to_bytes(2, 'big') + (480).to_bytes(2, 'big')
    )
    return header + b'MTrk' + len(track).to_bytes(4, 'big') + bytes(track)


# ------------------------------------------------------------- git gate


def check_git_hygiene(base: Optional[str], run_git: Callable[..., subprocess.CompletedProcess] = git) -> None:
    # Both modes also inspect untracked files so new files cannot hide outside
    # adapters/maibot or tools/*maibot*.
    untracked = run_git('ls-files', '--others', '--exclude-standard').stdout
    if base:
        if run_git('cat-file', '-e', f'{base}^{{commit}}', check=False).returncode != 0:
            raise SystemExit(f'maibot-check: unknown git base {base!r}')
        # Compare from the merge-base rather than base's tip so core changes that
        # landed on main after branching are not misattributed to this branch.
        merge_base = run_git('merge-base', base, 'HEAD', check=False)
        ref = merge_base.stdout.strip()
        if merge_base.returncode != 0 or not ref:
            raise SystemExit(f'maibot-check: no merge-base between {base!r} and HEAD')
        protected_diff = run_git('diff', '--quiet', ref, '--', *PROTECTED_PATHS, check=False)
        if protected_diff.returncode not in (0, 1):
            raise SystemExit(f'maibot-check: git diff failed: {protected_diff.stderr}')
        if protected_diff.returncode == 1:
            names = run_git('diff', '--name-only', '--no-renames', ref, '--', *PROTECTED_PATHS).stdout.splitlines()
            raise AssertionError('Core Zero-Touch 红线被违反（受保护路径相对 merge-base 有改动）: ' + ', '.join(sorted(names)))
        changed_text = run_git('diff', '--name-only', '--no-renames', ref).stdout + untracked
    else:
        protected_diff = run_git('diff', '--quiet', 'HEAD', '--', *PROTECTED_PATHS, check=False)
        if protected_diff.returncode not in (0, 1):
            raise SystemExit(f'maibot-check: git diff failed: {protected_diff.stderr}')
        if protected_diff.returncode == 1:
            names = run_git('diff', '--name-only', '--no-renames', 'HEAD', '--', *PROTECTED_PATHS).stdout.splitlines()
            raise AssertionError('Core Zero-Touch 红线被违反（受保护路径有工作区改动）: ' + ', '.join(sorted(names)))
        changed_text = run_git('diff', '--name-only', '--no-renames', 'HEAD').stdout + untracked
    changed = sorted({line.strip().replace('\\', '/') for line in changed_text.splitlines() if line.strip()})
    blocked = [path for path in changed if is_protected(path)]
    assert not blocked, f'Core Zero-Touch 红线被违反: {blocked}'
    outside = [path for path in changed if not allowed_change(path)]
    assert not outside, f'改动超出 MaiBot 适配允许范围: {outside}'


def check_git_hygiene_unit() -> None:
    """Unit-test base-mode diff semantics without touching the real worktree."""
    def make_fake(tracked: str = '', untracked: str = '', protected_dirty: bool = False) -> Callable[..., subprocess.CompletedProcess]:
        def fake_git(*args: str, check: bool = True) -> subprocess.CompletedProcess:
            del check
            if args[0] == 'cat-file':
                return subprocess.CompletedProcess(args, 0, '', '')
            if args[0] == 'merge-base':
                return subprocess.CompletedProcess(args, 0, 'merge-base-sha\n', '')
            if args[0] == 'ls-files':
                return subprocess.CompletedProcess(args, 0, untracked, '')
            if args[:2] == ('diff', '--quiet'):
                assert args[2] == 'merge-base-sha', args
                return subprocess.CompletedProcess(args, 1 if protected_dirty else 0, '', '')
            assert args[0] == 'diff' and 'merge-base-sha' in args, args
            return subprocess.CompletedProcess(args, 0, tracked, '')
        return fake_git

    # Only branch-allowed paths relative to merge-base -> passes.
    clean = make_fake(tracked='adapters/maibot/plugin.py\ntools/maibot-check.py\n')
    check_git_hygiene('main', run_git=clean)

    # Untracked files must be caught in --base mode too (protected and disallowed).
    for bad in ('core/evil.js', 'notes.tmp'):
        fake = make_fake(untracked=bad + '\n')
        try:
            check_git_hygiene('main', run_git=fake)
        except AssertionError:
            pass
        else:
            raise AssertionError(f'--base mode missed untracked file: {bad}')

    # Tracked protected diff relative to merge-base fails.
    dirty = make_fake(protected_dirty=True)
    try:
        check_git_hygiene('main', run_git=dirty)
    except AssertionError as exc:
        assert 'Core Zero-Touch' in str(exc), exc
    else:
        raise AssertionError('protected merge-base diff was not rejected')


# ----------------------------------------------------- archive & manifest


def build_zip() -> tuple[Path, str]:
    version = metadata_version()
    built = subprocess.run(
        [sys.executable, str(TOOLS_DIR / 'package-maibot.py')], cwd=ROOT,
        capture_output=True, text=True, encoding='utf-8', errors='replace',
    )
    if built.returncode != 0:
        raise SystemExit(f'package-maibot.py failed:\n{built.stdout}\n{built.stderr}')
    archive_path = ROOT / '.out' / 'maibot' / f'dclilt-maibot-{version}.zip'
    assert archive_path.is_file(), built.stdout
    return archive_path, version


def check_archive(archive_path: Path, version: str) -> tuple[dict, list, dict]:
    with zipfile.ZipFile(archive_path) as archive:
        names = archive.namelist()
        assert len(names) == len(set(names)), 'duplicate zip entries'
        required = {
            'plugin.py', 'dclilt_bridge.py', 'node_runtime.py', 'catalog.json', '_manifest.json',
            'webui.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'INSTALL.md',
            'webui/library.html', 'vendor/package.json', 'vendor/bin/svs.mjs', 'vendor/bin/svs-api.mjs',
            'vendor/bin/seed.mjs', 'vendor/core/index.js', 'vendor/skills/compose/SKILL.md',
            'vendor/examples/xiaoxingxing/song.json',
        }
        assert required <= set(names), sorted(required - set(names))
        assert 'config.toml' not in names
        assert {name.split('/')[0] for name in names} == {
            'plugin.py', 'dclilt_bridge.py', 'node_runtime.py', 'catalog.json', '_manifest.json',
            'webui.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'INSTALL.md', 'webui', 'vendor',
        }
        vendored = json.loads(archive.read('vendor/package.json'))
        assert vendored.get('type') == 'module' and vendored.get('version') == version, vendored

        manifest = json.loads(archive.read('_manifest.json'))
        assert manifest['manifest_version'] == 2, manifest
        assert PLUGIN_ID_RE.fullmatch(manifest['id']) and manifest['id'] == 'suzvka.dclilt', manifest
        assert SEMVER.fullmatch(manifest['version']) and manifest['version'] == version, manifest
        assert manifest['name'] and manifest['description']
        assert manifest['plugin_type'] == 'media' and manifest['license'] == 'MIT'
        assert manifest['author'].get('name') and manifest['author'].get('url', '').startswith('https://github.com/')
        assert manifest['urls'] == {'repository': 'https://github.com/suzvka/maibot_plugin_dclilt'}
        assert manifest['host_application'] == {'min_version': '1.4.0', 'max_version': '1.5.99'}
        assert manifest['sdk'] == {'min_version': '2.24.0', 'max_version': '2.24.99'}
        for section_name in ('host_application', 'sdk'):
            section = manifest[section_name]
            for key in ('min_version', 'max_version'):
                assert SEMVER.fullmatch(section[key]), (section_name, key, section[key])
            low, high = version_tuple(section['min_version']), version_tuple(section['max_version'])
            assert low <= high
            assert high[0] not in (99, 999) and high[1] not in (99, 999), section
        assert manifest['dependencies'] == []
        assert manifest['capabilities'] == ['maisaka.proactive.trigger'], manifest['capabilities']
        assert not any(cap.startswith(('send.', 'files.')) for cap in manifest['capabilities'])
        assert manifest['i18n']['default_locale'] == 'zh-CN'
        assert 'zh-CN' in manifest['i18n']['supported_locales']

        catalog = json.loads(archive.read('catalog.json'))
        assert [tool['name'] for tool in catalog] == list(EXPECTED_TOOLS), catalog
        assert all({'name', 'description', 'parameters'} <= set(tool) for tool in catalog)

        webui = json.loads(archive.read('webui.json'))
        assert webui['schema_version'] == 2, webui
        assert 'custom_pages' in webui['required_capabilities'], webui
        pages = {page['id']: page for page in webui['pages']}
        page = pages['library']
        assert page['mode'] == 'custom' and page['title'] and page['layout'] == 'viewport'
        assert page['entry'] == 'webui/library.html' and 'document' not in page
        assert page['entry'] in names
        for kind, key, api_name in (('queries', 'q', 'webui_query'), ('actions', 'a', 'webui_action')):
            binding = page[kind][key]
            assert binding['api'] == api_name and set(binding['parameters']) == {'op', 'payload'}, binding
            for param_name, param in binding['parameters'].items():
                assert set(param) <= PARAMETER_KEYS, param
                assert param['type'] == 'string'
                assert 1 <= param.get('max_length', 4000) <= 65536
            op_param = binding['parameters']['op']
            payload_param = binding['parameters']['payload']
            assert op_param.get('required') is True and op_param.get('max_length', 4000) <= 64
            assert payload_param.get('required', False) is False and payload_param.get('max_length', 4000) <= 60000

        html_bytes = archive.read('webui/library.html')
        assert 100_000 < len(html_bytes) <= MAX_HTML_BYTES, len(html_bytes)
        html = html_bytes.decode('utf-8')
        assert 'MAIBOT_BUNDLE' not in html and '<svs-panel' in html
        assert 'svs-panel' in html and 'svs-score-editor' in html
        assert html_bytes.count(b'</script') == 1 and '<script>' in html
        shell = re.sub(r'<script\b[^>]*>.*?</script>', '', html, flags=re.S | re.I)
        assert not re.search(r'<script\b', shell, re.I)
        assert not re.search(r'<link\b', shell, re.I)
    return manifest, catalog, webui


# ------------------------------------------------------------ SDK checks


def load_sdk() -> tuple[Any, Any, Any, Any, Any, Any]:
    sdk_path = os.environ.get('MAIBOT_SDK_PATH')
    if sdk_path and sdk_path not in sys.path:
        sys.path.insert(0, sdk_path)
    try:
        import maibot_sdk
        from maibot_sdk import MaiBotPlugin, PluginContext, PluginPaths
        from maibot_sdk.components import collect_components
        from maibot_sdk.config import extract_plugin_config_version, validate_plugin_config
    except Exception as exc:
        raise SystemExit(
            'maibot-check 需要 maibot-plugin-sdk>=2.24：先执行 '
            'python -m pip install "maibot-plugin-sdk>=2.24,<3" '
            '（本地可用 MAIBOT_SDK_PATH 或 PYTHONPATH 指向 SDK 源码）'
        ) from exc
    return (
        maibot_sdk, MaiBotPlugin, PluginContext, PluginPaths,
        collect_components, (extract_plugin_config_version, validate_plugin_config),
    )


def load_plugin(folder: Path) -> tuple[Any, Any]:
    if str(folder) not in sys.path:
        sys.path.insert(0, str(folder))
    for name in ('dclilt_bridge', 'node_runtime'):
        sys.modules.pop(name, None)
    importlib.invalidate_caches()
    spec = importlib.util.spec_from_file_location('dclilt_maibot_plugin', folder / 'plugin.py')
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module, sys.modules['dclilt_bridge']


def check_static_red_lines(folder: Path) -> None:
    for filename in ('plugin.py', 'dclilt_bridge.py'):
        source = (folder / filename).read_text(encoding='utf-8')
        tree = ast.parse(source, filename=filename)
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported.add(alias.name.split('.')[0])
                    assert alias.name != 'src' and not alias.name.startswith('src.'), (
                        f'{filename} imports host internals: {alias.name}')
            elif isinstance(node, ast.ImportFrom):
                module = node.module or ''
                imported.add(module.split('.')[0])
                assert module != 'src' and not module.startswith('src.'), (
                    f'{filename} imports host internals: {module}')
            elif isinstance(node, ast.Attribute):
                parts = ast.unparse(node).split('.')
                for index, part in enumerate(parts):
                    following = parts[index + 1] if index + 1 < len(parts) else ''
                    if part == 'ctx' and following in ('send', 'files'):
                        raise AssertionError(f'{filename} touches forbidden capability: {ast.unparse(node)}')
                    if part == 'send' and following in ('custom', 'text', 'image', 'record', 'forward', 'emoji', 'hybrid'):
                        raise AssertionError(f'{filename} touches forbidden capability: {ast.unparse(node)}')
        if filename == 'dclilt_bridge.py':
            assert 'maibot_sdk' not in imported, 'bridge must stay independent of maibot_sdk'


def check_sdk_contract(folder: Path, manifest: dict, catalog: list, sdk: tuple) -> tuple[Any, Any, dict]:
    maibot_sdk, MaiBotPlugin, PluginContext, PluginPaths, collect_components, config_api = sdk
    extract_plugin_config_version, validate_plugin_config = config_api
    sdk_parts = tuple(int(part) for part in maibot_sdk.__version__.split('.')[:3])
    sdk_parts = (sdk_parts + (0, 0, 0))[:3]
    assert (2, 24, 0) <= sdk_parts <= (2, 24, 99), maibot_sdk.__version__

    module, bridge_module = load_plugin(folder)
    assert callable(getattr(module, 'create_plugin', None)), 'plugin.py must define create_plugin()'
    plugin = module.create_plugin()
    assert isinstance(plugin, MaiBotPlugin)
    for hook in ('on_load', 'on_unload', 'on_config_update'):
        assert hook in type(plugin).__dict__, f'plugin must override {hook}'

    default = plugin.build_default_config()
    assert default == {
        'plugin': {'config_version': '1.0.0', 'enabled': True},
        'bridge': {'node_path': '', 'wait_ms': 90000, 'allow_writes': False},
    }, default
    assert extract_plugin_config_version(default) == '1.0.0'
    config_class = type(plugin).config_model
    validated = validate_plugin_config(config_class, default)
    assert validated.plugin.enabled is True and validated.bridge.wait_ms == 90000
    normalized, _ = plugin.normalize_plugin_config({})
    assert normalized == default, normalized
    schema = plugin.get_webui_config_schema(
        plugin_id=manifest['id'], plugin_name=manifest['name'], plugin_version=manifest['version'],
        plugin_description=manifest['description'], plugin_author=manifest['author']['name'],
    )
    assert {'plugin', 'bridge'} <= set(schema.get('sections', {})), schema
    plugin.set_plugin_config(default)
    assert plugin.config.bridge.allow_writes is False and plugin.config.bridge.node_path == ''

    components = collect_components(plugin)
    tools = {item['name']: item for item in components if item['type'] == 'TOOL'}
    apis = {item['name']: item for item in components if item['type'] == 'API'}
    assert len(components) == len(tools) + len(apis) == 8, [item['type'] for item in components]
    specs = {spec['name']: spec for spec in catalog}
    assert set(tools) == set(specs) == set(EXPECTED_TOOLS)
    for name, spec in specs.items():
        component = tools[name]
        meta = component['metadata']
        assert meta['description'] == spec['description'], name
        assert meta['parameters_raw'] == spec['parameters'], name
        assert meta['parameters'] == [], name
        assert meta['visibility'] == 'visible', name
        assert meta['timeout_ms'] == 120000, name
        assert meta['invoke_method'] == 'plugin.invoke_tool', name
        assert meta['enabled'] is True and meta['handler_name'] == f'tool_{name}', name
        assert component.get('platforms') == [] and component.get('chat_scope') == 'all'
        assert component.get('allowed_session') == []
    assert set(apis) == {'webui_action', 'webui_query'}
    for name, component in apis.items():
        meta = component['metadata']
        assert meta['version'] == '1' and meta['public'] is False and meta['enabled'] is True, name
        assert meta['handler_name'] == name and 'dynamic' not in meta, name
    return module, bridge_module, default


# ---------------------------------------------------------- bridge checks


async def check_bridge(bridge_module: Any, tmp: Path, version: str) -> None:
    Bridge = bridge_module.Bridge
    BridgeError = bridge_module.BridgeError

    assert bridge_module.sanitize_session('x' * 300) == hashlib.sha256(b'x' * 300).hexdigest()
    assert bridge_module.sanitize_session('  s1  ') == 's1' and bridge_module.sanitize_session('') is None
    is_read = bridge_module.is_read_command
    assert is_read('') and is_read('song list') and is_read('song brief sq_1')
    assert is_read('audio j_1 --mode file') and is_read('guide compose') and is_read('usage --json')
    assert not is_read('song delete sq_1 --yes') and not is_read('import analyze song.mid')
    assert not is_read('guide install "/tmp/x"') and not is_read('guide remove compose')
    assert bridge_module.clamp_wait(5) == 10_000 and bridge_module.clamp_wait(999_999) == 100_000

    home = tmp / 'library with spaces'
    bridge = Bridge(home)
    await bridge.start()
    try:
        assert (home / 'library.json').is_file(), 'bridge.start() must seed examples'
        songs = await bridge.web_rpc('query', 'songs', {})
        assert isinstance(songs, dict) and isinstance(songs.get('songs'), list), songs
        assert EXAMPLE_ID in {entry['id'] for entry in songs['songs']}, songs

        # Read-only gate: reads pass, writes are rejected by core's own whitelist.
        listed = await bridge.call_tool('svs', {'command': 'song list'}, session='s1', wait_ms=10_000, read_only=True)
        assert listed['success'] is True and '小星星' in listed['content'], listed
        guide = await bridge.call_tool('svs', {'command': 'guide compose'}, session='s1', read_only=True)
        assert guide['success'] is True and '作曲' in guide['content'], guide
        await raises(BridgeError, 'Read-only library; enable allow_writes to edit',
                     bridge.call_tool('svs', {'command': f'song delete {EXAMPLE_ID} --yes'}, read_only=True))
        await raises(BridgeError, 'Read-only library; enable allow_writes to edit',
                     bridge.call_tool('svs_melody', {'title': '测试旋律', 'lines': ['晚风'], 'syllables': ['wan feng']},
                                      read_only=True))
        await raises(BridgeError, 'Read-only library; enable allow_writes to edit',
                     bridge.call_tool('svs_canvas', {'action': 'load', 'songId': EXAMPLE_ID}, read_only=True))

        # Canvas isolation across sessions; long session keys are hashed.
        loaded = await bridge.call_tool('svs_canvas', {'action': 'load', 'songId': EXAMPLE_ID}, session='stream-A')
        assert loaded['success'] is True and '小星星' in loaded['content'], loaded
        read_a = await bridge.call_tool('svs_canvas_read', {}, session='stream-A', read_only=True)
        assert read_a['success'] is True and '小星星' in read_a['content'] and '呐' in read_a['content'], read_a
        read_b = await bridge.call_tool('svs_canvas_read', {}, session='stream-B', read_only=True)
        assert read_b['success'] is True and '画布当前为空' in read_b['content'], read_b
        edited = await bridge.call_tool(
            'svs_canvas_edit',
            {
                'oldString': '音: C4:1 C4:1 G4:1 G4:1 A4:1 A4:1 G4:2 | 词: 呐 呐 呐 呐 呐 呐 呐',
                'newString': '音: C4:1 C4:1 G4:1 G4:1 A4:1 A4:1 G4:2 | 词: 啦 啦 啦 啦 啦 啦 啦',
                'replaceAll': True,
            },
            session='stream-A',
        )
        assert edited['success'] is True and '啦 啦 啦 啦 啦 啦 啦' in edited['content'], edited
        undone = await bridge.call_tool('svs_canvas', {'action': 'undo'}, session='stream-A')
        assert undone['success'] is True and '呐 呐 呐 呐 呐 呐 呐' in undone['content'], undone
        assert '画布当前为空' in (await bridge.call_tool('svs_canvas_read', {}, session='stream-B'))['content']
        cleared = await bridge.call_tool('svs_canvas', {'action': 'clear'}, session='stream-A')
        assert cleared['success'] is True
        assert '画布当前为空' in (await bridge.call_tool('svs_canvas_read', {}, session='stream-A'))['content']
        long_read = await bridge.call_tool('svs_canvas_read', {}, session='x' * 300, read_only=True)
        assert long_read['success'] is True and '画布当前为空' in long_read['content'], long_read

        # Web RPC: capabilities, masking token, export fallback, whitelist errors.
        caps = await bridge.web_rpc('query', 'capabilities', {})
        assert caps['version'] == version and caps['writable'] is True, caps
        assert caps['songEditor'] == {
            'syllableEdits': True, 'annotations': True, 'languages': True,
            'scoreEditor': True, 'canvases': True, 'segmentRender': True,
        }, caps
        full = await bridge.web_rpc('query', 'song', {'id': EXAMPLE_ID})
        assert full['song']['title'] == '小星星' and len(full['song']['notes']) == 42, full['song'].get('title')
        config = await bridge.web_rpc('query', 'config.get', {})
        assert 'dcsynthToken' not in config and config['dcsynthTokenConfigured'] is False, config
        saved = await bridge.web_rpc('action', 'config.save', {'patch': {'dcsynthToken': 'maibot-secret-token'}})
        assert saved['dcsynthTokenConfigured'] is True and 'dcsynthToken' not in saved, saved
        serialized = json.dumps([saved, await bridge.web_rpc('query', 'config.get', {})], ensure_ascii=False)
        assert 'maibot-secret-token' not in serialized, 'token must never be echoed back'
        cleared_token = await bridge.web_rpc('action', 'config.save', {'patch': {'clearDcsynthToken': True}})
        assert cleared_token['dcsynthTokenConfigured'] is False, cleared_token
        rt_status = await bridge.web_rpc('query', 'runtime.status', {})
        assert rt_status['ok'] is True and Path(rt_status['node']).is_file(), rt_status
        started_ensure = await bridge.web_rpc('action', 'job.start', {'op': 'runtime.ensure', 'fields': {}})
        ensured_state = await poll_job(bridge, started_ensure['ticket'])
        assert ensured_state['state'] == 'done', ensured_state
        rt_ensured = ensured_state['value']
        assert rt_ensured['ok'] is True and Path(rt_ensured['node']).is_file(), rt_ensured
        await raises(BridgeError, '未知查询', bridge.web_rpc('query', 'upload.begin', {}))
        await raises(BridgeError, '未知操作', bridge.web_rpc('action', 'song', {'id': EXAMPLE_ID}))
        await raises(BridgeError, '未知查询', bridge.web_rpc('query', 'lexicon', {}))
        await raises(BridgeError, '未知操作', bridge.web_rpc('action', 'preview', {'body': {}}))
        await raises(BridgeError, '未知后台任务', bridge.web_rpc('action', 'job.start', {'op': 'songs', 'fields': {}}))
        await raises(BridgeError, '未知查询', bridge.web_rpc('query', 'nope', {}))
        await raises(BridgeError, '未知操作', bridge.web_rpc('action', 'nope', {}))

        # WebUI quick writes give up before the host 10s gateway cap instead of
        # queueing indefinitely and executing after the gateway timed out.
        assert 0 < bridge_module.WEB_ACTION_TIMEOUT_SECONDS < 10
        original_timeout = bridge_module.WEB_ACTION_TIMEOUT_SECONDS
        bridge_module.WEB_ACTION_TIMEOUT_SECONDS = 0.2
        await bridge._write_lock.acquire()
        try:
            t0 = time.monotonic()
            busy = await raises(BridgeError, '繁忙', bridge.web_rpc(
                'action', 'config.save', {'patch': {'clearDcsynthToken': True}}))
            assert busy.code == 'busy' and time.monotonic() - t0 < 2, (busy.code, time.monotonic() - t0)
            assert bridge._write_lock.locked(), 'timed-out waiter must not steal the held lock'
        finally:
            bridge._write_lock.release()
            bridge_module.WEB_ACTION_TIMEOUT_SECONDS = original_timeout
        recovered = await bridge.web_rpc('action', 'config.save', {'patch': {'clearDcsynthToken': True}})
        assert recovered['dcsynthTokenConfigured'] is False, recovered

        exported = await bridge.web_rpc('query', 'export.midi', {'id': EXAMPLE_ID})
        assert exported['name'].endswith('.mid')
        raw_midi = base64.b64decode(exported['base64'])
        assert raw_midi[:4] == b'MThd'
        fallback = home / 'exports' / exported['name']
        assert fallback.is_file() and fallback.read_bytes() == raw_midi, 'export fallback missing'

        # Large results are packed and streamed back byte-identically via result.chunk.
        big = {'songs': [{'id': 'sq_big', 'blob': 'x' * 600_000, 'cjk': '汉' * 40_000}]}
        expected_text = json.dumps(big, ensure_ascii=False, separators=(',', ':'))

        async def fake_big(op: str, **fields: Any) -> Any:
            assert op == 'songs' and fields == {}, (op, fields)
            return big

        bridge._api = fake_big
        try:
            packed = await bridge.web_rpc('query', 'songs', {})
        finally:
            del bridge._api
        assert set(packed) == {'__chunked', 'size'}, packed
        assert packed['size'] == len(expected_text.encode('utf-8'))
        parts: list[str] = []
        cursor = 0
        while True:
            chunk = await bridge.web_rpc('query', 'result.chunk', {'id': packed['__chunked'], 'start': cursor})
            assert len(json.dumps(chunk, ensure_ascii=False).encode('utf-8')) < MAX_HOST_RESULT_BYTES
            parts.append(chunk['text'])
            if chunk['done'] is True:
                break
            assert chunk['next'] > cursor
            cursor = chunk['next']
        assert ''.join(parts) == expected_text
        await raises(BridgeError, '过期', bridge.web_rpc(
            'query', 'result.chunk', {'id': packed['__chunked'], 'start': cursor}))

        # Chunked score upload: multiple 24 KiB slices, analyze, cleanup; abort path.
        data = make_midi(3000)
        assert len(data) > UPLOAD_CHUNK_BYTES
        started = await bridge.web_rpc('action', 'upload.begin', {'name': '../../fixture.mid'})
        upload_id = started['id']
        received = 0
        for offset in range(0, len(data), UPLOAD_CHUNK_BYTES):
            piece = data[offset:offset + UPLOAD_CHUNK_BYTES]
            encoded = base64.b64encode(piece).decode('ascii')
            assert len(encoded) <= 32_000
            assert len(json.dumps({'id': upload_id, 'data': encoded})) <= 44_000
            reply = await bridge.web_rpc('action', 'upload.chunk', {'id': upload_id, 'data': encoded})
            received = reply['received']
        assert received == len(data) and list((home / 'uploads').iterdir()), 'upload temp file missing'
        finish_reply = await bridge.web_rpc('action', 'upload.finish', {'id': upload_id, 'name': 'fixture.mid'})
        assert set(finish_reply) == {'ticket'}, finish_reply
        analyzed_state = await poll_job(bridge, finish_reply['ticket'])
        assert analyzed_state['state'] == 'done', analyzed_state
        analyzed = analyzed_state['value']
        assert analyzed['bytes'] == len(data) and analyzed['sha256'] == hashlib.sha256(data).hexdigest(), analyzed
        assert analyzed['candidates'], 'analyze must return at least one candidate'
        assert not list((home / 'uploads').iterdir()), 'upload temp file leak'
        aborted = await bridge.web_rpc('action', 'upload.begin', {'name': 'abort.mid'})
        await bridge.web_rpc('action', 'upload.chunk', {
            'id': aborted['id'], 'data': base64.b64encode(b'MThd').decode('ascii')})
        await bridge.web_rpc('action', 'upload.abort', {'id': aborted['id']})
        assert not list((home / 'uploads').iterdir()), 'aborted upload leak'
        oversized = await bridge.web_rpc('action', 'upload.begin', {'name': 'big.mid'})
        await raises(BridgeError, '上传分片过大', bridge.web_rpc(
            'action', 'upload.chunk', {'id': oversized['id'], 'data': 'A' * 40_001}))
        await bridge.web_rpc('action', 'upload.abort', {'id': oversized['id']})
        empty = await bridge.web_rpc('action', 'upload.begin', {'name': 'empty.mid'})
        await raises(BridgeError, '曲谱文件为空', bridge.web_rpc('action', 'upload.finish', {'id': empty['id']}))
        assert not list((home / 'uploads').iterdir()), 'empty upload leak'
        stale = await bridge.web_rpc('action', 'upload.begin', {'name': 'stale.mid'})
        await bridge.web_rpc('action', 'upload.chunk', {
            'id': stale['id'], 'data': base64.b64encode(b'MThd').decode('ascii')})
        bridge._uploads[stale['id']]['expires'] = 0
        await bridge.web_rpc('action', 'upload.begin', {'name': 'prune.mid'})
        assert stale['id'] not in bridge._uploads, 'stale upload must be pruned on begin'
        while len(bridge._uploads) < bridge_module.MAX_UPLOAD_SESSIONS:
            await bridge.web_rpc('action', 'upload.begin', {'name': 'fill.mid'})
        await raises(BridgeError, '上传会话过多', bridge.web_rpc('action', 'upload.begin', {'name': 'overflow.mid'}))
        for upload_key in list(bridge._uploads):
            await bridge.web_rpc('action', 'upload.abort', {'id': upload_key})
        assert not list((home / 'uploads').iterdir()), 'pruned upload leak'

        # A cancelled analyze job must still clean up its temp upload file.
        async def slow_analyze(op: str, **fields_arg: Any) -> Any:
            assert op == 'analyze' and fields_arg.get('name') == 'cancel.mid', (op, fields_arg)
            await asyncio.sleep(30)
            raise AssertionError('cancelled analyze should not finish')

        pending_upload = await bridge.web_rpc('action', 'upload.begin', {'name': 'cancel.mid'})
        await bridge.web_rpc('action', 'upload.chunk', {
            'id': pending_upload['id'], 'data': base64.b64encode(b'MThd').decode('ascii')})
        bridge._api = slow_analyze
        try:
            analyse_reply = await bridge.web_rpc('action', 'upload.finish', {'id': pending_upload['id']})
            analyse_ticket = analyse_reply['ticket']
            await asyncio.sleep(0.05)
            await bridge.web_rpc('action', 'job.cancel', {'ticket': analyse_ticket})
            await wait_until(lambda: bridge._jobs[analyse_ticket]['task'].done(), timeout=2)
        finally:
            del bridge._api
        assert not list((home / 'uploads').iterdir()), 'cancelled analyze leaked temp file'

        # Security regression: analyze must never read or delete arbitrary caller paths.
        victim_outer = tmp / 'outside-victim.keep'
        victim_outer.write_bytes(b'KEEP-OUTER')
        victim_home = home / 'victim.keep'
        victim_home.write_bytes(b'KEEP-HOME')
        for kind in ('action', 'query'):
            await raises(BridgeError, 'analyze', bridge.web_rpc(kind, 'analyze', {'file': str(victim_outer)}))
        await raises(BridgeError, '未知后台任务', bridge.web_rpc('action', 'job.start', {
            'op': 'analyze', 'fields': {'file': str(victim_outer), 'name': 'evil.mid'}}))
        for forged in (
            {'file': str(victim_outer), 'name': 'evil.mid'},
            {'file': str(victim_home), 'uploadToken': 'forged-token', 'name': 'evil.mid'},
        ):
            await raises(BridgeError, '已登记的上传文件', bridge._run_job_op('analyze', forged))
        try:
            bridge._resolve_upload_file(home / 'uploads' / '..' / 'victim.keep')
            raise AssertionError('traversal path outside uploads dir must be rejected')
        except BridgeError as exc:
            assert '专用上传目录' in str(exc), exc
        link_path = home / 'uploads' / 'link.mid'
        try:
            link_path.symlink_to(victim_outer)
        except OSError:
            link_path = None
        if link_path is not None:
            try:
                try:
                    bridge._resolve_upload_file(link_path)
                    raise AssertionError('symlink escaping uploads dir must be rejected')
                except BridgeError as exc:
                    assert '专用上传目录' in str(exc), exc
            finally:
                link_path.unlink(missing_ok=True)
        assert victim_outer.read_bytes() == b'KEEP-OUTER' and victim_home.read_bytes() == b'KEEP-HOME'

        # Failed parsing still removes only the bridge-owned temp upload file.
        bad_upload = await bridge.web_rpc('action', 'upload.begin', {'name': 'bad.mid'})
        await bridge.web_rpc('action', 'upload.chunk', {
            'id': bad_upload['id'], 'data': base64.b64encode(b'\x00\x01\x02not-a-midi-file').decode('ascii')})
        bad_finish = await bridge.web_rpc('action', 'upload.finish', {'id': bad_upload['id']})
        bad_state = await poll_job(bridge, bad_finish['ticket'])
        assert bad_state['state'] == 'failed', bad_state
        assert not list((home / 'uploads').iterdir()), 'failed analyze leaked temp upload'
        assert not bridge._analyze_files, 'analyze token registry must be drained'
        assert victim_outer.is_file() and victim_home.is_file()
        victim_home.unlink()
        victim_outer.unlink()

        # Chunked request bodies: large JSON is staged in the bridge and resolved by op.
        big_patch = {'score': {'tracks': [{'id': 't1', 'notes': [
            {'id': f'n{i}', 'lyric': '汉' * 20} for i in range(1200)]}]}}
        big_fields = {'id': EXAMPLE_ID, 'patch': big_patch}
        big_json = json.dumps(big_fields, ensure_ascii=False).encode('utf-8')
        assert len(big_json) > 44_000

        async def fake_save(op: str, **fields_arg: Any) -> Any:
            assert op == 'score.save' and fields_arg == big_fields, (op, sorted(fields_arg))
            return {'saved': True}

        bridge._api = fake_save
        try:
            blob_started = await bridge.web_rpc('action', 'payload.begin', {})
            blob_id = blob_started['id']
            received_blob = 0
            for offset in range(0, len(big_json), UPLOAD_CHUNK_BYTES):
                piece = big_json[offset:offset + UPLOAD_CHUNK_BYTES]
                piece_reply = await bridge.web_rpc('action', 'payload.chunk', {
                    'id': blob_id, 'data': base64.b64encode(piece).decode('ascii')})
                received_blob = piece_reply['received']
            assert received_blob == len(big_json)
            saved = await bridge.web_rpc('action', 'score.save', {'__payloadRef': blob_id})
            assert saved == {'saved': True}, saved
            assert blob_id not in bridge._payloads, 'payload blob must be consumed once'
        finally:
            del bridge._api
        await raises(BridgeError, '大请求数据不存在', bridge.web_rpc(
            'action', 'score.save', {'__payloadRef': 'missing'}))
        blobs = [await bridge.web_rpc('action', 'payload.begin', {})
                 for _ in range(bridge_module.MAX_PAYLOAD_SESSIONS)]
        await raises(BridgeError, '大请求会话过多', bridge.web_rpc('action', 'payload.begin', {}))
        for item in blobs:
            assert await bridge.web_rpc('action', 'payload.cancel', {'id': item['id']}) == {}
        assert not bridge._payloads

        # Long render jobs use tickets: immediate return, poll, cancel kills task.
        async def fake_job(op: str, **fields: Any) -> Any:
            if op == 'segment.render':
                await asyncio.sleep(0.4)
                return {'base64': base64.b64encode(b'RIFF').decode('ascii'), 'offsetSec': 1.5}
            if op == 'segment.predict':
                await asyncio.sleep(30)
                return {'durations': [1.0, 2.0]}
            if op == 'preview':
                assert fields == {'body': {'sha256': 'a' * 64, 'candidateId': 'c1'}}, fields
                return {'preview': True}
            raise AssertionError(op)

        bridge._api = fake_job
        try:
            t0 = time.monotonic()
            ticket_reply = await bridge.web_rpc('action', 'job.start', {
                'op': 'segment.render', 'fields': {'body': {'notes': []}}})
            assert set(ticket_reply) == {'ticket'} and time.monotonic() - t0 < 0.3, ticket_reply
            ticket = ticket_reply['ticket']
            state: dict[str, Any] = {}
            for _ in range(100):
                state = await bridge.web_rpc('query', 'job.poll', {'ticket': ticket})
                if state['state'] != 'running':
                    break
                await asyncio.sleep(0.05)
            assert state['state'] == 'done' and state['value']['offsetSec'] == 1.5, state
            started_preview = await bridge.web_rpc('action', 'job.start', {
                'op': 'preview', 'fields': {'body': {'sha256': 'a' * 64, 'candidateId': 'c1'}}})
            preview_state = await poll_job(bridge, started_preview['ticket'])
            assert preview_state['state'] == 'done' and preview_state['value'] == {'preview': True}, preview_state
            cancel_reply = await bridge.web_rpc('action', 'job.start', {
                'op': 'segment.predict', 'fields': {'body': {}}})
            cancel_ticket = cancel_reply['ticket']
            await asyncio.sleep(0.05)
            assert await bridge.web_rpc('action', 'job.cancel', {'ticket': cancel_ticket}) == {}
            cancelled = await bridge.web_rpc('query', 'job.poll', {'ticket': cancel_ticket})
            assert cancelled['state'] == 'cancelled', cancelled
            await wait_until(lambda: bridge._jobs[cancel_ticket]['task'].done(), timeout=2)
            await raises(BridgeError, '不存在', bridge.web_rpc('query', 'job.poll', {'ticket': 'missing'}))
        finally:
            del bridge._api
    finally:
        await bridge.close()
    for leftover in bridge._chunks, bridge._jobs, bridge._uploads, bridge._analyze_files, bridge._payloads:
        assert not leftover, 'bridge.close() must clear caches'


# ---------------------------------------------------------- plugin checks


class HostRpc:
    """Records capability calls the plugin makes through its PluginContext."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, Any]] = []
        self.response: Any = {'success': True}

    async def __call__(self, method: str, plugin_id: str = '', payload: Any = None, timeout_ms: Any = None) -> Any:
        self.calls.append((method, plugin_id, payload))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class StubBridge:
    """Minimal settle stub for the proactive failure branch."""

    def __init__(self, final: dict[str, Any]) -> None:
        self.final = final

    async def await_sing_settle(self, proc: Any, wait_ms: Any = None) -> dict[str, Any]:
        return self.final


async def check_plugin(folder: Path, tmp: Path, plugin_module: Any, default_config: dict,
                       manifest: dict, sdk: tuple) -> None:
    PluginContext, PluginPaths = sdk[2], sdk[3]
    rpc = HostRpc()
    # The failure-settle checks below assert warning-only behavior; keep the
    # expected warnings out of the pass summary.
    plugin_logger = logging.getLogger(f"plugin.{manifest['id']}")
    plugin_logger.addHandler(logging.NullHandler())
    plugin_logger.propagate = False
    plugin_home = tmp / 'plugin data'
    ctx = PluginContext(
        plugin_id=manifest['id'], rpc_call=rpc,
        paths=PluginPaths(data_dir=plugin_home, runtime_dir=tmp / 'runtime'),
    )
    plugin = plugin_module.create_plugin()
    plugin._set_context(ctx)
    plugin.set_plugin_config(default_config)
    await plugin.on_load()
    try:
        assert plugin._bridge is not None, 'on_load must create the bridge'
        assert (plugin_home / 'library.json').is_file(), 'on_load must seed examples'
        assert plugin._bridge.home == plugin_home.resolve()

        # Host-injected context kwargs are filtered against the catalog schema.
        host_kwargs = {
            'stream_id': 'stream:group:42', 'chat_id': 'chat-1', 'platform': 'qq',
            'group_id': '20001', 'user_id': '10001',
        }
        listed = await plugin.tool_svs(**host_kwargs, command='song list')
        assert listed['success'] is True and '小星星' in listed['content'], listed
        composed = await plugin.tool_svs(stream_id='stream:group:42', command='guide compose')
        assert composed['success'] is True and '作曲' in composed['content'], composed
        denied = await plugin.tool_svs(stream_id='stream:group:42', command=f'song delete {EXAMPLE_ID} --yes')
        assert denied['success'] is False and 'Read-only library' in denied['content'], denied
        assert denied['error'] == denied['content'] and denied.get('code') == 'tool', denied
        denied_melody = await plugin.tool_svs_melody(
            stream_id='stream:group:42', title='测试旋律', lines=['晚风'], syllables=['wan feng'])
        assert denied_melody['success'] is False and 'Read-only library' in denied_melody['content'], denied_melody

        # svs_canvas_read stays available in read-only mode; canvas edits do not.
        denied_canvas = await plugin.tool_svs_canvas(stream_id='stream:A', action='load', songId=EXAMPLE_ID)
        assert denied_canvas['success'] is False and 'Read-only library' in denied_canvas['content'], denied_canvas
        empty_view = await plugin.tool_svs_canvas_read(stream_id='stream:A')
        assert empty_view['success'] is True and '画布当前为空' in empty_view['content'], empty_view

        # WebUI @API wrappers: decoding, whitelist separation and error types.
        caps = await plugin.webui_query(op='capabilities', payload='')
        assert caps['writable'] is True and caps['version'] == manifest['version'], caps
        songs = await plugin.webui_query(op='songs', payload=b64_fields({}))
        assert EXAMPLE_ID in {song['id'] for song in songs['songs']}, songs
        config = await plugin.webui_query(op='config.get', payload='')
        assert 'dcsynthToken' not in config, config

        async def web_error(kind: str, op: str, payload: str) -> dict[str, Any]:
            call = plugin.webui_query if kind == 'query' else plugin.webui_action
            envelope = await call(op=op, payload=payload)
            assert isinstance(envelope, dict) and set(envelope) == {'__dcliltError'}, envelope
            detail = envelope['__dcliltError']
            assert isinstance(detail.get('code'), str) and detail.get('code'), detail
            assert isinstance(detail.get('message'), str) and detail.get('message'), detail
            return detail

        for kind, op, payload, needle in (
            ('query', 'upload.begin', '', '未知查询'),
            ('action', 'song', b64_fields({'id': EXAMPLE_ID}), '未知操作'),
            ('query', '', '', '缺少 op'),
            ('query', 'songs', '%%%not-base64', 'Base64'),
            ('query', 'songs', base64.b64encode(b'[1, 2]').decode('ascii'), 'JSON 对象'),
            ('action', 'job.start', b64_fields({'op': 'songs', 'fields': {}}), '未知后台任务'),
            ('query', 'lexicon', '', '未知查询'),
        ):
            detail = await web_error(kind, op, payload)
            assert needle in detail['message'], (kind, op, detail)
            assert detail['code'] == 'invalid', detail
        began = await plugin.webui_action(op='upload.begin', payload=b64_fields({'name': 'x.mid'}))
        await plugin.webui_action(op='upload.abort', payload=b64_fields({'id': began['id']}))
        assert not list((plugin_home / 'uploads').iterdir()), 'abort via API leaked upload file'
        empty_upload = await plugin.webui_action(op='upload.begin', payload=b64_fields({'name': 'empty.mid'}))
        empty_reply = await plugin.webui_action(op='upload.finish', payload=b64_fields({'id': empty_upload['id']}))
        assert empty_reply['__dcliltError']['code'] == 'invalid', empty_reply
        assert '曲谱文件为空' in empty_reply['__dcliltError']['message'], empty_reply

        # Enable the offline mock synth through the WebUI API, then submit svs_sing.
        mock_config = await plugin.webui_action(op='config.save', payload=b64_fields({
            'patch': {'enableMockSynth': True, 'synthProvider': 'mock'},
        }))
        assert mock_config['enableMockSynth'] is True and mock_config['synthProvider'] == 'mock', mock_config
        rpc.calls.clear()
        t0 = time.monotonic()
        pending = await plugin.tool_svs_sing(
            stream_id='stream:group:42', chat_id='chat-1', platform='qq', group_id='20001',
            user_id='10001', songId=EXAMPLE_ID,
        )
        elapsed = time.monotonic() - t0
        assert pending['success'] is True and pending['status'] == 'pending', pending
        assert elapsed < 20, f'svs_sing must return on the pending line, took {elapsed:.1f}s'
        job_id = pending['jobId']
        assert re.fullmatch(r'j_[a-z0-9]+_[0-9a-f]{8}', job_id), pending
        assert job_id in pending['content'] and '已提交' in pending['content'], pending
        assert not rpc.calls, 'pending return must precede the proactive wake-up'

        await wait_until(lambda: bool(rpc.calls), timeout=60)
        assert len(rpc.calls) == 1, rpc.calls
        method, plugin_id, payload = rpc.calls[0]
        assert method == 'cap.call' and plugin_id == manifest['id'], (method, plugin_id)
        assert payload['capability'] == 'maisaka.proactive.trigger', payload
        trigger_args = payload['args']
        assert trigger_args['stream_id'] == 'stream:group:42', trigger_args
        assert trigger_args['reason'] == 'DClilt 合成完成', trigger_args
        intent = trigger_args['intent']
        assert job_id in intent and '合成完成' in intent and '音频文件：' in intent, intent
        match = re.search(r'音频文件：([^\n。]+)', intent)
        assert match is not None, intent
        audio_file = Path(match.group(1).strip())
        assert audio_file.is_file() and audio_file.stat().st_size > 1000, audio_file
        assert audio_file.resolve().parent == (plugin_home / 'media').resolve(), audio_file
        assert audio_file.read_bytes()[:4] == b'RIFF', 'mock render must produce a real WAV'
        await wait_until(lambda: not plugin._tasks, timeout=10)
        assert len(rpc.calls) == 1 and rpc.calls[0][2]['capability'] == 'maisaka.proactive.trigger'
        audio = await plugin.tool_svs(stream_id='stream:group:42', command=f'audio {job_id} --json')
        assert audio['success'] is True, audio
        located = json.loads(audio['content'])
        assert located['status'] == 'ready' and Path(located['file']).resolve() == audio_file.resolve(), located

        # Failure settle: rejected proactive trigger only logs, never raises or sends.
        rpc.calls.clear()
        rpc.response = {'success': False, 'error': 'policy denied'}
        failure_bridge = StubBridge({'status': 'failed', 'jobId': 'j_fail_00000000', 'error': 'HTTP 502 GPU sidecar'})
        await plugin._settle_sing(failure_bridge, None, 'j_fail_00000000', 'stream:group:42', 30_000)
        assert len(rpc.calls) == 1, rpc.calls
        failed_payload = rpc.calls[0][2]
        assert failed_payload['capability'] == 'maisaka.proactive.trigger'
        assert '合成失败' in failed_payload['args']['intent'] and 'HTTP 502' in failed_payload['args']['intent']
        assert failed_payload['args']['stream_id'] == 'stream:group:42'
        rpc.calls.clear()
        rpc.response = RuntimeError('host offline')
        await plugin._settle_sing(failure_bridge, None, 'j_fail_00000001', 'stream:group:42', 30_000)
        assert len(rpc.calls) == 1
        rpc.response = {'success': True}

        # allow_writes=True flows through config and unlocks core's write verbs.
        writes = {
            'plugin': {'config_version': '1.0.0', 'enabled': True},
            'bridge': {'node_path': '', 'wait_ms': 30_000, 'allow_writes': True},
        }
        plugin.set_plugin_config(writes)
        await plugin.on_config_update('self', plugin.get_plugin_config_data(), '1.0.0')
        assert plugin._bridge.wait_ms == 30_000 and plugin._bridge.node_path == ''
        assert plugin._bridge._node_info is not None, 'on_load must probe a Node binary'
        node_before = plugin._bridge._node_info['node']
        plugin.set_plugin_config({**writes, 'bridge': {**writes['bridge'], 'node_path': node_before}})
        await plugin.on_config_update('self', plugin.get_plugin_config_data(), '1.0.0')
        assert plugin._bridge.node_path == node_before and plugin._bridge._node_info is None
        plugin.set_plugin_config(writes)
        await plugin.on_config_update('self', plugin.get_plugin_config_data(), '1.0.0')
        assert plugin._bridge.node_path == '' and plugin._bridge._node_info is None

        # With writes allowed, canvas sessions stay isolated per stream_id (overlong ids is hashed).
        loaded = await plugin.tool_svs_canvas(stream_id='stream:A', action='load', songId=EXAMPLE_ID)
        assert loaded['success'] is True and '小星星' in loaded['content'], loaded
        view_a = await plugin.tool_svs_canvas_read(stream_id='stream:A')
        assert '小星星' in view_a['content'] and '呐' in view_a['content'], view_a
        view_b = await plugin.tool_svs_canvas_read(stream_id='stream:B')
        assert '画布当前为空' in view_b['content'], view_b
        edited = await plugin.tool_svs_canvas_edit(
            stream_id='stream:A',
            oldString='音: C4:1 C4:1 G4:1 G4:1 A4:1 A4:1 G4:2 | 词: 呐 呐 呐 呐 呐 呐 呐',
            newString='音: C4:1 C4:1 G4:1 G4:1 A4:1 A4:1 G4:2 | 词: 啦 啦 啦 啦 啦 啦 啦',
            replaceAll=True,
        )
        assert edited['success'] is True and '啦 啦 啦 啦 啦 啦 啦' in edited['content'], edited
        undone = await plugin.tool_svs_canvas(stream_id='stream:A', action='undo')
        assert '呐 呐 呐 呐 呐 呐 呐' in undone['content'], undone
        long_view = await plugin.tool_svs_canvas_read(stream_id='x' * 240)
        assert long_view['success'] is True and '画布当前为空' in long_view['content'], long_view
        cleared = await plugin.tool_svs_canvas(stream_id='stream:A', action='clear')
        assert cleared['success'] is True
        assert '画布当前为空' in (await plugin.tool_svs_canvas_read(stream_id='stream:A'))['content']

        fixture = tmp / 'fixture.mid'
        fixture.write_bytes(FIXTURE_MIDI)
        analyzed = await plugin.tool_svs(stream_id='stream:A', command=f'import analyze "{fixture}" --json')
        assert analyzed['success'] is True, analyzed
        analysis = json.loads(analyzed['content'])
        candidate = analysis['candidates'][0]['id']
        learned = await plugin.tool_svs(
            stream_id='stream:A',
            command=f'import learn {analysis["sha256"]} {candidate} --title 检查曲 --json',
        )
        assert learned['success'] is True, learned
        song_id = json.loads(learned['content'])['song']['id']
        deleted = await plugin.tool_svs(stream_id='stream:A', command=f'song delete {song_id} --yes')
        assert deleted['success'] is True, deleted
        remaining = await plugin.tool_svs(stream_id='stream:A', command='song list --json')
        assert song_id not in json.loads(remaining['content'])['songs'], remaining

        # Chunking and tickets through the @API wrappers with stubbed _api.
        big = {'songs': [{'id': 'sq_big', 'blob': 'y' * 500_000}]}
        expected_text = json.dumps(big, ensure_ascii=False, separators=(',', ':'))

        async def fake_big(op: str, **fields: Any) -> Any:
            assert op == 'songs' and fields == {}
            return big

        plugin._bridge._api = fake_big
        try:
            packed = await plugin.webui_query(op='songs', payload=b64_fields({}))
        finally:
            del plugin._bridge._api
        assert set(packed) == {'__chunked', 'size'}, packed
        parts: list[str] = []
        cursor = 0
        while True:
            chunk = await plugin.webui_query(op='result.chunk', payload=b64_fields({
                'id': packed['__chunked'], 'start': cursor,
            }))
            assert len(json.dumps(chunk, ensure_ascii=False).encode('utf-8')) < MAX_HOST_RESULT_BYTES
            parts.append(chunk['text'])
            if chunk['done'] is True:
                break
            assert chunk['next'] > cursor
            cursor = chunk['next']
        assert ''.join(parts) == expected_text

        async def fake_jobs(op: str, **fields: Any) -> Any:
            if op == 'segment.render':
                await asyncio.sleep(0.3)
                return {'base64': base64.b64encode(b'RIFF').decode('ascii'), 'offsetSec': 0.5}
            if op == 'segment.predict':
                await asyncio.sleep(30)
                return {'durations': [1.0]}
            raise AssertionError(op)

        plugin._bridge._api = fake_jobs
        try:
            t0 = time.monotonic()
            started = await plugin.webui_action(op='job.start', payload=b64_fields({
                'op': 'segment.render', 'fields': {'body': {}}}))
            assert set(started) == {'ticket'} and time.monotonic() - t0 < 0.3, started
            state: dict[str, Any] = {}
            for _ in range(100):
                state = await plugin.webui_query(op='job.poll', payload=b64_fields({'ticket': started['ticket']}))
                if state['state'] != 'running':
                    break
                await asyncio.sleep(0.05)
            assert state['state'] == 'done' and state['value']['offsetSec'] == 0.5, state
            started_cancel = await plugin.webui_action(op='job.start', payload=b64_fields({
                'op': 'segment.predict', 'fields': {'body': {}}}))
            await asyncio.sleep(0.05)
            await plugin.webui_action(op='job.cancel', payload=b64_fields({'ticket': started_cancel['ticket']}))
            cancelled = await plugin.webui_query(op='job.poll', payload=b64_fields({'ticket': started_cancel['ticket']}))
            assert cancelled['state'] == 'cancelled', cancelled
            await wait_until(lambda: plugin._bridge._jobs[started_cancel['ticket']]['task'].done(), timeout=2)
        finally:
            del plugin._bridge._api
    finally:
        await plugin.on_unload()
    assert plugin._closed is True and plugin._bridge is None and not plugin._tasks
    closed_call = await plugin.tool_svs(stream_id='s', command='song list')
    assert closed_call['success'] is False and '关闭' in closed_call['content'], closed_call
    closed_api = await plugin.webui_query(op='capabilities', payload='')
    assert closed_api['__dcliltError']['code'] == 'closed' and '关闭' in closed_api['__dcliltError']['message'], closed_api


# ------------------------------------------------------------------- main


async def main() -> None:
    parser = argparse.ArgumentParser(description='Check the DClilt MaiBot plugin package and bridge.')
    parser.add_argument('--base', help='git ref (commit, branch, SHA) for the red-line diff gate')
    parser.add_argument(
        '--skip-hygiene', action='store_true',
        help='skip the branch diff gate (shared publish CI runs on main where core edits are normal)',
    )
    args = parser.parse_args()

    check_git_hygiene_unit()
    if not args.skip_hygiene:
        check_git_hygiene(args.base)

    sdk = load_sdk()
    archive_path, version = build_zip()
    manifest, catalog, _ = check_archive(archive_path, version)

    tmp_base = ROOT / '.tmp'
    tmp_base.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='maibot-check-', dir=tmp_base) as tmp_name:
        tmp = Path(tmp_name).resolve()
        folder = tmp / 'plugin'
        with zipfile.ZipFile(archive_path) as archive:
            archive.extractall(folder)
        check_static_red_lines(folder)
        plugin_module, bridge_module, default_config = check_sdk_contract(folder, manifest, catalog, sdk)
        # Bridge works on its own home so plugin tests observe a fresh seed too.
        bridge_tmp = tmp / 'bridge'
        bridge_tmp.mkdir()
        await check_bridge(bridge_module, bridge_tmp, version)
        plugin_tmp = tmp / 'plugin-tmp'
        plugin_tmp.mkdir()
        await check_plugin(folder, plugin_tmp, plugin_module, default_config, manifest, sdk)

    print(
        'MaiBot plugin passed: red lines, manifest/WebUI schema, SDK components, bridge tools, '
        'WebUI RPC, chunking, uploads, tickets, async svs_sing and packaging'
    )


if __name__ == '__main__':
    asyncio.run(main())
