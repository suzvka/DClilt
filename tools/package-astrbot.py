"""Build astrbot_plugin_svs.zip from adapters/astrbot plus the shared core."""

import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'adapters' / 'astrbot'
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
    if names != {'svs', 'svs_edit', 'svs_sing'}:
        raise SystemExit(f'Unexpected catalog: {sorted(names)}')
    if 'jobId' not in next(tool for tool in tools if tool['name'] == 'svs_sing')['parameters']['properties']:
        raise SystemExit('catalog is missing the svs_sing jobId field')
    if 'lines' not in next(tool for tool in tools if tool['name'] == 'svs_sing')['parameters']['properties']:
        raise SystemExit('catalog is missing the svs_sing lines field')

    entries = []
    for name in PLUGIN_FILES:
        entries.append(entry(name, (PLUGIN / name).read_bytes()))
    entries.append(entry('catalog.json', catalog))
    for path in [*sorted((ROOT / 'bin').glob('*.mjs')), *sorted((ROOT / 'core').rglob('*.js'))]:
        entries.append(entry('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes()))
    entries.append(entry('vendor/package.json', b'{"type":"module","license":"MIT"}'))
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
