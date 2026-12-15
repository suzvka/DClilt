"""Build astrbot_plugin_svs.zip from adapters/astrbot plus the shared core."""

import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'adapters' / 'astrbot'
PINYIN = ROOT / 'node_modules' / 'pinyin-pro'
OUT = ROOT / 'astrbot_plugin_svs.zip'
FIXED_TIME = (2026, 1, 1, 0, 0, 0)
PLUGIN_FILES = ['main.py', 'metadata.yaml', '_conf_schema.json', 'README.md']


def entry(name, data):
    info = zipfile.ZipInfo(name, date_time=FIXED_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = 0o644 << 16
    return info, data


def main():
    with tempfile.TemporaryDirectory() as tmp:
        catalog = subprocess.check_output(['node', ROOT / 'bin/svs.mjs', '--data-dir', tmp, 'catalog'])
    tools = json.loads(catalog)
    names = {tool['name'] for tool in tools}
    if names != {'svs', 'svs_edit', 'svs_sing', 'svs_sing_score'}:
        raise SystemExit(f'Unexpected catalog: {sorted(names)}')
    for name, fields in [('svs_sing', ('jobId', 'lines')), ('svs_sing_score', ('jobId', 'notes'))]:
        spec = next(tool for tool in tools if tool['name'] == name)
        for field in fields:
            if field not in spec['parameters']['properties']:
                raise SystemExit(f'catalog is missing the {name} {field} field')

    entries = []
    for name in PLUGIN_FILES:
        entries.append(entry(name, (PLUGIN / name).read_bytes()))
    entries.append(entry('catalog.json', catalog))
    for path in [*sorted((ROOT / 'bin').glob('*.mjs')), *sorted((ROOT / 'core').rglob('*.js'))]:
        entries.append(entry('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes()))
    entries.append(entry('vendor/package.json', b'{"type":"module","license":"MIT"}'))
    # The core converts hanzi to pinyin through pinyin-pro; the vendor tree has
    # no node_modules of its own, so the package travels with it. Only the
    # runtime files go in: types/ and the README are documentation.
    if not (PINYIN / 'dist').is_dir():
        raise SystemExit('node_modules/pinyin-pro is missing; run npm install first')
    for path in sorted(PINYIN.rglob('*')):
        if not path.is_file():
            continue
        rel = path.relative_to(PINYIN).as_posix()
        if rel.startswith('types/') or rel.endswith('.md'):
            continue
        entries.append(entry('vendor/node_modules/pinyin-pro/' + rel, path.read_bytes()))
    for path in sorted((PLUGIN / 'views').rglob('*')):
        if path.is_file():
            entries.append(entry(path.relative_to(PLUGIN).as_posix(), path.read_bytes()))
    for path in sorted((PLUGIN / '.astrbot-plugin').rglob('*')):
        if path.is_file():
            entries.append(entry(path.relative_to(PLUGIN).as_posix(), path.read_bytes()))
    entries.append(entry('views/library/svs-panel.js', (ROOT / 'web/svs-panel.js').read_bytes()))

    with zipfile.ZipFile(OUT, 'w', zipfile.ZIP_DEFLATED) as package:
        for info, data in entries:
            package.writestr(info, data)
    print(f'{OUT.name}: {len(entries)} files, {OUT.stat().st_size} bytes')


if __name__ == '__main__':
    main()
