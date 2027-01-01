"""Build the DClilt MaiBot plugin zip without touching the shared core.

Reuses the AstrBot packaging helpers in ``tools/astrbot_plugin.py`` by import:
the vendor layout (``bin/``, ``core/``, ``skills/``, ``examples/``,
``node_modules/``) is identical; only the entry points, manifest, WebUI page
and chunked-archive layout differ.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent
ROOT = TOOLS_DIR.parent
sys.path.insert(0, str(TOOLS_DIR))

import astrbot_plugin  # noqa: E402  (pure helper module; importing it has no side effects)

PLUGIN = ROOT / 'adapters' / 'maibot'
OUT_DIR = ROOT / '.out' / 'maibot'
MAX_HTML_BYTES = 2 * 1024 * 1024
SEMVER = re.compile(r'^\d+\.\d+\.\d+$')


def release_version(override: str = '') -> str:
    version = override or astrbot_plugin.release_version()
    if not SEMVER.fullmatch(version):
        raise SystemExit(f'MaiBot manifest requires a three-part version, got {version!r}')
    return version


def build_web_html(node: str = 'node') -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        target = Path(tmp) / 'library.html'
        subprocess.run(
            [node, str(TOOLS_DIR / 'build-maibot-web.mjs'), '--out', str(target)],
            check=True, capture_output=True, text=True, encoding='utf-8', errors='replace',
        )
        data = target.read_bytes()
    if len(data) > MAX_HTML_BYTES:
        raise SystemExit(f'webui/library.html is {len(data)} bytes, over the 2 MiB limit')
    return data


def manifest_bytes(version: str) -> bytes:
    manifest = json.loads((PLUGIN / '_manifest.json').read_text(encoding='utf-8'))
    manifest['version'] = version
    return (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode('utf-8')


def entries(node: str = 'node', version_override: str = '') -> list:
    version = release_version(version_override)
    builder = []
    add = lambda name, data: builder.append(astrbot_plugin.entry(name, data))

    add('plugin.py', (PLUGIN / 'plugin.py').read_bytes())
    add('dclilt_bridge.py', (PLUGIN / 'dclilt_bridge.py').read_bytes())
    add('node_runtime.py', (ROOT / 'adapters' / 'astrbot' / 'node_runtime.py').read_bytes())
    add('catalog.json', astrbot_plugin.catalog(node).encode('utf-8'))
    add('_manifest.json', manifest_bytes(version))
    add('webui.json', (PLUGIN / 'webui.json').read_bytes())
    add('webui/library.html', build_web_html(node))
    add('README.md', (PLUGIN / 'README.md').read_bytes())
    add('LICENSE', (ROOT / 'LICENSE').read_bytes())
    add('CHANGELOG.md', (ROOT / 'CHANGELOG.md').read_bytes())
    add('INSTALL.md', (ROOT / 'INSTALL.md').read_bytes())

    for path in sorted((ROOT / 'bin').glob('*.mjs')):
        add('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes())
    for path in sorted((ROOT / 'core').rglob('*.js')):
        add('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes())
    # Bundled skills belong under vendor/ so `svs guide compose` resolves them
    # relative to vendor/core/skills.js. Do not duplicate them at the package root.
    for path in sorted((ROOT / 'skills').rglob('*')):
        if path.is_file():
            add('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes())
    for path in sorted((ROOT / 'examples').rglob('*')):
        if path.is_file():
            add('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes())
    add('vendor/package.json', json.dumps(
        {'type': 'module', 'license': 'MIT', 'version': version}, separators=(',', ':'),
    ).encode('utf-8'))
    builder.extend(astrbot_plugin.dependency_entries())

    names = [info.filename for info, _ in builder]
    if len(set(names)) != len(names):
        raise SystemExit('duplicate entry in MaiBot plugin zip')
    if 'config.toml' in names:
        raise SystemExit('config.toml must not be shipped inside the plugin package')
    required = {'plugin.py', 'dclilt_bridge.py', 'node_runtime.py', 'catalog.json', '_manifest.json',
                'webui.json', 'webui/library.html', 'vendor/skills/compose/SKILL.md'}
    missing = required - set(names)
    if missing:
        raise SystemExit(f'packaged plugin is missing: {sorted(missing)}')
    return builder


def build_zip(out_dir: Path = OUT_DIR, node: str = 'node', version_override: str = '') -> tuple[Path, int]:
    version = release_version(version_override)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f'dclilt-maibot-{version}.zip'
    built = entries(node, version_override=version)
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as package:
        for info, data in built:
            package.writestr(info, data)
    return out, len(built)


def main() -> None:
    import argparse
    parser = argparse.ArgumentParser(description='Build the DClilt MaiBot plugin zip.')
    parser.add_argument('--version', default='', help='override the release version for MaiBot-only releases')
    args = parser.parse_args()
    out, count = build_zip(version_override=args.version)
    print(f'{out.relative_to(ROOT)}: {count} files, {out.stat().st_size} bytes')


if __name__ == '__main__':
    main()
