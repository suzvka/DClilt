#!/usr/bin/env python3
"""One-shot installer: put the SVS plugin into a local AstrBot and verify it.

    python tools/install-astrbot.py [--astrbot-root PATH] [--json] [--dry-run]

Finds the AstrBot root (the directory holding `data/plugins`), builds the
same `astrbot_plugin_dclilt.zip` that `tools/package-astrbot.py` writes, swaps
it into `<root>/data/plugins/astrbot_plugin_dclilt` (the old copy is kept under
`<root>/data/plugin_backups/`), and runs the packaged CLI to prove the
install works. The plugin's own data (songs, config) is never touched, and
AstrBot is not restarted: its plugin watcher usually reloads the new files,
otherwise reload the plugin in the WebUI (or restart AstrBot).
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from astrbot_plugin import PLUGIN, build_zip  # noqa: E402  (tools/ is on sys.path)

sys.path.insert(0, str(PLUGIN))
import node_runtime  # noqa: E402  (adapters/astrbot is on sys.path)

PLUGIN_NAME = 'astrbot_plugin_dclilt'
MIN_NODE = node_runtime.MIN_NODE
REQUIRED = [
    'main.py', 'node_runtime.py', 'metadata.yaml', '_conf_schema.json', 'README.md', 'INSTALL.md',
    'catalog.json',
    'skills/compose/SKILL.md', 'vendor/skills/compose/SKILL.md',
    'vendor/bin/svs.mjs', 'vendor/bin/svs-api.mjs', 'vendor/core/index.js',
    'vendor/node_modules/@yungui/omni-score/package.json',
    'vendor/node_modules/@yungui/omni-score/dist/index.mjs',
    'vendor/node_modules/midi-file/package.json',
    'vendor/node_modules/fzstd/package.json',
    'vendor/node_modules/fzstd/esm/index.mjs',
    'views/library/index.html', 'views/library/app.js', 'views/library/svs-panel.js',
    '.astrbot-plugin/i18n/zh-CN.json',
]


def looks_like_root(path):
    """True when `path` is an AstrBot root (it keeps plugins and config under data/)."""
    data = path / 'data'
    return (data / 'plugins').is_dir() or ((data / 'cmd_config.json').is_file() and (data / 'config').is_dir())


def find_root(explicit):
    """Locate the AstrBot root: explicit path, $ASTRBOT_ROOT, cwd ancestors or common installs."""
    if explicit:
        root = Path(explicit).expanduser().resolve()
        if not looks_like_root(root):
            raise SystemExit(f'{root} 不是 AstrBot 根目录（该目录下应有 data/plugins）。')
        return root

    env = os.environ.get('ASTRBOT_ROOT')
    if env:
        root = Path(env).expanduser().resolve()
        if looks_like_root(root):
            return root
        raise SystemExit(f'ASTRBOT_ROOT={env} 不是 AstrBot 根目录（该目录下应有 data/plugins）。')

    tried = []
    matches = []

    def add(path):
        candidate = Path(path).expanduser()
        try:
            resolved = candidate.resolve()
        except OSError:
            return
        if resolved not in tried:
            tried.append(resolved)
        if resolved not in matches and looks_like_root(resolved):
            matches.append(resolved)

    cwd = Path.cwd()
    for base in (cwd, *cwd.parents):
        add(base)

    home = Path.home()
    candidates = [
        home / 'AstrBot', home / '.astrbot', home / 'AstrBotStack' / 'astrbot',
        Path('C:/AstrBot'), Path('D:/AstrBot'), Path('D:/AstrBotStack/astrbot'),
    ]
    if os.name != 'nt':
        candidates.insert(0, Path('/AstrBot'))
    for candidate in candidates:
        add(candidate)

    if len(matches) == 1:
        return matches[0]
    if not matches:
        raise SystemExit(
            '未找到 AstrBot 根目录（该目录下应有 data/plugins）。\n'
            '请传入 --astrbot-root <AstrBot 根目录>，或设置 ASTRBOT_ROOT 环境变量。\n'
            '已检查: ' + ', '.join(str(p) for p in tried[:8])
        )
    raise SystemExit(
        '发现多个 AstrBot 根目录，请用 --astrbot-root 指定要安装到哪一个:\n'
        + '\n'.join('  ' + str(p) for p in matches)
    )


def plugin_config(root):
    """The plugin's own AstrBot config (data/config/<plugin>_config.json), or {}."""
    if root is None:
        return {}
    path = root / 'data' / 'config' / f'{PLUGIN_NAME}_config.json'
    try:
        return json.loads(path.read_text(encoding='utf-8-sig')) if path.is_file() else {}
    except (OSError, ValueError):
        return {}


def run(argv, timeout):
    """Run a command and decode its output as UTF-8 (Windows consoles default to a legacy codepage)."""
    done = subprocess.run(argv, capture_output=True, timeout=timeout)
    return done.returncode, done.stdout.decode('utf-8', 'replace'), done.stderr.decode('utf-8', 'replace')


def find_node(explicit, cfg, data_dir=None, ensure=True):
    """Resolve a Node.js >= 22.19 executable; auto-bootstrap a private copy when missing."""
    if explicit:
        version = node_runtime.probe_node(explicit)
        if version is None:
            raise SystemExit(
                f'--node 指定的可执行文件不存在、无法运行或版本低于 v{MIN_NODE[0]}.{MIN_NODE[1]}: {explicit}'
            )
        return str(explicit), version
    try:
        info = node_runtime.ensure_node(
            data_dir, configured=cfg.get('node_path'), allow_download=ensure,
            log=lambda message: print(f'[dclilt] {message}', file=sys.stderr, flush=True),
        )
    except RuntimeError as exc:
        raise SystemExit(str(exc)) from exc
    return info['node'], info['version']


def verify(plugin_dir, node):
    """Check the packaged files and run the packaged CLI against a throwaway library."""
    plugin_dir = Path(plugin_dir)
    missing = [rel for rel in REQUIRED if not (plugin_dir / rel).is_file()]
    if missing:
        raise RuntimeError('插件文件不完整，缺少: ' + ', '.join(missing))
    with tempfile.TemporaryDirectory(prefix='svs-check-') as tmp:
        code, stdout, stderr = run(
            [node, str(plugin_dir / 'vendor' / 'bin' / 'svs.mjs'), '--data-dir', tmp, 'catalog'], 90,
        )
    if code != 0:
        raise RuntimeError('打包后的 CLI 无法运行: ' + (stderr.strip() or f'exit {code}'))
    tools = sorted(tool['name'] for tool in json.loads(stdout))
    if tools != ['svs', 'svs_canvas', 'svs_canvas_edit', 'svs_canvas_read', 'svs_melody', 'svs_sing']:
        raise RuntimeError(f'工具目录异常: {tools}')
    return tools


def install(plugin_zip, root):
    """Atomically swap the plugin directory; returns (target, backup or None)."""
    plugins = root / 'data' / 'plugins'
    plugins.mkdir(parents=True, exist_ok=True)
    target = plugins / PLUGIN_NAME
    stamp = time.strftime('%Y%m%d-%H%M%S')
    staging = plugins / f'.plugin-install-{PLUGIN_NAME}-{stamp}'
    try:
        with zipfile.ZipFile(plugin_zip) as archive:
            archive.extractall(staging)
        backup = None
        if target.exists():
            backups = root / 'data' / 'plugin_backups'
            backups.mkdir(parents=True, exist_ok=True)
            backup = backups / f'{PLUGIN_NAME}-{stamp}'
            shutil.move(str(target), str(backup))
        try:
            shutil.move(str(staging), str(target))
        except Exception:
            if backup is not None and not target.exists():
                shutil.move(str(backup), str(target))
            raise
        return target, backup
    finally:
        if staging.exists():
            shutil.rmtree(staging, ignore_errors=True)


def song_data_dir(root):
    """Where the plugin keeps its library: the AstrBot plugin data directory."""
    return root / 'data' / 'plugin_data' / PLUGIN_NAME


def next_steps(plugin_dir, data_dir, node='node'):
    """The copyable commands and checks that follow a successful install."""
    cli = f'"{plugin_dir / "vendor" / "bin" / "svs.mjs"}"'
    data = f'"{data_dir}"'
    exe = f'"{node}"' if ' ' in str(node) else str(node)
    if os.name == 'nt':
        token = f'Get-Content token.txt | {exe} {cli} --data-dir {data} config set dcsynthToken --stdin'
    else:
        token = f'{exe} {cli} --data-dir {data} config set dcsynthToken --stdin < token.txt'
    return [
        '在 AstrBot WebUI → 插件 页重载 astrbot_plugin_dclilt（或重启 AstrBot）；日志出现 `SVS ready:` 表示已加载。',
        'Node.js 运行时已自动解析/补装（插件运行时会优先复用 <data-dir>/runtime/ 下的私有 Node；'
        '若 AstrBot 在 Docker 容器内且与脚本机器平台不同，容器内首次调用时会自动补齐对应平台的私有 Node）。',
        '打开 WebUI → DClilt 曲库 → 合成服务设置，粘贴 API Token 并点选声库（Token 在 https://dcsynth.coze.site/web/account 登录、订阅免费版后点「创建 API Key」获取，只显示一次；不要发到群聊）；或执行：',
        f'{exe} {cli} --data-dir {data} config set dcsynthSinger <声库>',
        token,
        '默认只读；需要在聊天里学歌或改曲库时，在 AstrBot 插件配置里打开 allow_writes 并重载。',
        f'验证曲库可读: {exe} {cli} --data-dir {data} song list --json  ->  {{"songs":[],"total":0}}',
    ]


def emit(result, as_json):
    if as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return
    if not result.get('ok'):
        print('[dclilt] FAILED: ' + str(result.get('error')), file=sys.stderr)
        return
    mode = 'DRY-RUN' if result['dryRun'] else 'OK'
    print(f'[dclilt] {mode}  astrbot_plugin_dclilt -> {result["pluginDir"] or "(未写入，dry-run)"}')
    print(f'        Node.js {result["nodeVersion"]} ({result["node"]})')
    if result.get('backup'):
        print(f'        备份: {result["backup"]}')
    print(f'        自检: {result["files"]} 个文件；工具 {", ".join(result["tools"])} 可用')
    if result.get('rootError'):
        print('注意: 未定位 AstrBot 根目录（dry-run 只校验打包）。' + result['rootError'].splitlines()[0])
    if result['next']:
        print('下一步:')
        for index, step in enumerate(result['next'], 1):
            print(f'  {index}. {step}')


def main():
    parser = argparse.ArgumentParser(description='把 AstrBot SVS 插件安装到本地 AstrBot 并自检。')
    parser.add_argument('--astrbot-root', help='AstrBot 根目录（该目录下应有 data/plugins）')
    parser.add_argument('--node', help='Node.js 22.19+ 可执行文件路径（不填则自动检测并在缺失时自动补装）')
    parser.add_argument('--no-ensure-node', action='store_true', help='缺少 Node 时不自动下载便携运行时，直接报错退出')
    parser.add_argument('--json', action='store_true', help='输出机器可读 JSON')
    parser.add_argument('--dry-run', action='store_true', help='只打包并自检，不写入 AstrBot')
    args = parser.parse_args()

    root = None
    root_error = None
    try:
        root = find_root(args.astrbot_root)
    except SystemExit as exc:
        root_error = str(exc)
    if root is None and (args.astrbot_root or not args.dry_run):
        raise SystemExit(root_error)

    cfg = plugin_config(root)
    data_dir = song_data_dir(root) if root else None
    runtime_home = data_dir if data_dir is not None else Path.home() / '.dclilt'
    node, node_version = find_node(args.node, cfg, data_dir=runtime_home, ensure=not args.no_ensure_node)

    with tempfile.TemporaryDirectory(prefix='dclilt-install-') as tmp:
        plugin_zip, count = build_zip(Path(tmp) / f'{PLUGIN_NAME}.zip', node=node)
        if args.dry_run:
            check_dir = Path(tmp) / 'check'
            with zipfile.ZipFile(plugin_zip) as archive:
                archive.extractall(check_dir)
            tools = verify(check_dir, node)
            result = {
                'ok': True, 'dryRun': True, 'astrbotRoot': str(root) if root else None,
                'pluginDir': None, 'backup': None, 'dataDir': str(data_dir) if data_dir else None,
                'node': node, 'nodeVersion': node_version, 'files': count, 'tools': tools,
                'next': [],
            }
            if root is None:
                result['rootError'] = root_error
            emit(result, args.json)
            return

        if root is None:
            raise SystemExit(root_error)
        target, backup = install(plugin_zip, root)
        tools = verify(target, node)
        result = {
            'ok': True, 'dryRun': False, 'astrbotRoot': str(root),
            'pluginDir': str(target), 'backup': str(backup) if backup else None,
            'dataDir': str(data_dir), 'node': node, 'nodeVersion': node_version,
            'files': count, 'tools': tools, 'next': next_steps(target, data_dir, node),
        }
        emit(result, args.json)


if __name__ == '__main__':
    try:
        main()
    except (RuntimeError, SystemExit, OSError, subprocess.SubprocessError) as error:
        if '--json' in sys.argv[1:]:
            print(json.dumps({'ok': False, 'error': str(error)}, ensure_ascii=False, indent=2))
        elif not isinstance(error, SystemExit):
            print('[dclilt] FAILED: ' + str(error), file=sys.stderr)
        raise SystemExit(error.code if isinstance(error, SystemExit) and error.code else 1)
