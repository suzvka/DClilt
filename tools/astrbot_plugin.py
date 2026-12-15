"""Build the AstrBot plugin package: plugin files plus the shared core.

Shared by `tools/package-astrbot.py` (writes `astrbot_plugin_svs.zip`) and
`tools/install-astrbot.py` (builds, then installs into an AstrBot root).
"""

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
TOOL_NAMES = {'svs', 'svs_edit', 'svs_sing'}


def entry(name, data):
    info = zipfile.ZipInfo(name, date_time=FIXED_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = 0o644 << 16
    return info, data


def catalog(node='node'):
    with tempfile.TemporaryDirectory() as tmp:
        raw = subprocess.check_output([node, str(ROOT / 'bin/svs.mjs'), '--data-dir', tmp, 'catalog'])
    tools = json.loads(raw)
    names = {tool['name'] for tool in tools}
    if names != TOOL_NAMES:
        raise SystemExit(f'Unexpected catalog: {sorted(names)}')
    sing = next(tool for tool in tools if tool['name'] == 'svs_sing')
    if 'jobId' not in sing['parameters']['properties']:
        raise SystemExit('catalog is missing the svs_sing jobId field')
    if 'lines' not in sing['parameters']['properties']:
        raise SystemExit('catalog is missing the svs_sing lines field')
    return json.dumps(tools, ensure_ascii=False)


def entries(node='node'):
    """Every package member, in the order the zip stores them."""
    built = [entry(name, (PLUGIN / name).read_bytes()) for name in PLUGIN_FILES]
    # The plugin branch is built from this zip and its README links to the install doc.
    built.append(entry('INSTALL.md', (ROOT / 'INSTALL.md').read_bytes()))
    built.append(entry('catalog.json', catalog(node).encode('utf-8')))
    for path in [*sorted((ROOT / 'bin').glob('*.mjs')), *sorted((ROOT / 'core').rglob('*.js'))]:
        built.append(entry('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes()))
    built.append(entry('vendor/package.json', b'{"type":"module","license":"MIT"}'))
    for path in sorted((PLUGIN / 'views').rglob('*')):
        if path.is_file():
            built.append(entry(path.relative_to(PLUGIN).as_posix(), path.read_bytes()))
    for path in sorted((PLUGIN / '.astrbot-plugin').rglob('*')):
        if path.is_file():
            built.append(entry(path.relative_to(PLUGIN).as_posix(), path.read_bytes()))
    built.append(entry('views/library/svs-panel.js', (ROOT / 'web/svs-panel.js').read_bytes()))
    return built


def build_zip(out=OUT, node='node'):
    """Write the plugin zip to `out` and return `(path, file count)`."""
    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    built = entries(node)
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as package:
        for info, data in built:
            package.writestr(info, data)
    return out, len(built)
