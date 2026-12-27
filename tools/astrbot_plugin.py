"""Build the AstrBot plugin package: plugin files plus the shared core.

Shared by `tools/package-astrbot.py` (writes `astrbot_plugin_dclilt.zip`) and
`tools/install-astrbot.py` (builds, then installs into an AstrBot root).
"""

import json
import re
import subprocess
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / 'adapters' / 'astrbot'
OUT = ROOT / 'astrbot_plugin_dclilt.zip'
FIXED_TIME = (2026, 1, 1, 0, 0, 0)
PLUGIN_FILES = ['main.py', 'node_runtime.py', 'metadata.yaml', '_conf_schema.json', 'README.md', 'logo.png']
TOOL_NAMES = {'svs', 'svs_sing', 'svs_melody', 'svs_canvas', 'svs_canvas_read', 'svs_canvas_edit'}

# Runtime dependencies of the shared core. The AstrBot ZIP is extracted
# straight into the plugin directory without npm, so the packages the core
# imports are copied under vendor/node_modules (only the files Node loads).
VENDORED_PACKAGES = (
    ('@yungui/omni-score', lambda rel: rel == 'package.json' or (
        rel.startswith('dist/') and rel.endswith('.mjs') and not rel.startswith('dist/react/')
    )),
    ('midi-file', lambda rel: rel in ('package.json', 'index.js') or (
        rel.startswith('lib/') and rel.endswith('.js')
    )),
    ('fzstd', lambda rel: rel in ('package.json', 'esm/index.mjs')),
)


def entry(name, data):
    info = zipfile.ZipInfo(name, date_time=FIXED_TIME)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.create_system = 3
    info.external_attr = 0o644 << 16
    return info, data


def release_version():
    """The version metadata.yaml advertises, also stamped into vendor/package.json."""
    meta = (PLUGIN / 'metadata.yaml').read_text(encoding='utf-8')
    match = re.search(r'^version:\s*["\']?([^"\'\s#]+)', meta, re.MULTILINE)
    if not match:
        raise SystemExit('adapters/astrbot/metadata.yaml is missing the release version')
    return match.group(1)


def catalog(node='node'):
    with tempfile.TemporaryDirectory() as tmp:
        raw = subprocess.check_output([node, str(ROOT / 'bin/svs.mjs'), '--data-dir', tmp, 'catalog'])
    tools = json.loads(raw)
    names = {tool['name'] for tool in tools}
    if names != TOOL_NAMES:
        raise SystemExit(f'Unexpected catalog: {sorted(names)}')
    sing = next(tool for tool in tools if tool['name'] == 'svs_sing')
    sing_props = sing['parameters']['properties']
    if 'syllableLines' not in sing_props or 'lines' in sing_props:
        raise SystemExit('catalog is missing the svs_sing syllableLines field')
    edit = next(tool for tool in tools if tool['name'] == 'svs_canvas_edit')
    edit_props = edit['parameters']['properties']
    if not {'oldString', 'newString', 'replaceAll', 'syllableLines'} <= set(edit_props) or {'old_string', 'new_string', 'replace_all', 'syllables'} & set(edit_props):
        raise SystemExit('catalog is missing the svs_canvas_edit camelCase fields')
    return json.dumps(tools, ensure_ascii=False)


def dependency_entries():
    """The bare packages `core/` imports, vendored under vendor/node_modules."""
    built = []
    for package, wanted in VENDORED_PACKAGES:
        root = ROOT / 'node_modules' / package
        if not root.is_dir():
            raise SystemExit(
                f'missing runtime dependency {package}; run "npm install" before packaging the AstrBot plugin'
            )
        files = sorted(
            path for path in root.rglob('*')
            if path.is_file() and wanted(path.relative_to(root).as_posix())
        )
        for path in files:
            rel = path.relative_to(root).as_posix()
            built.append(entry(f'vendor/node_modules/{package}/{rel}', path.read_bytes()))
    return built


def entries(node='node'):
    """Every package member, in the order the zip stores them."""
    built = [entry(name, (PLUGIN / name).read_bytes()) for name in PLUGIN_FILES]
    # The plugin branch is built from this zip and its README links to the install doc.
    built.append(entry('INSTALL.md', (ROOT / 'INSTALL.md').read_bytes()))
    # The plugin market serves the root CHANGELOG.md of the mirrored plugin repo.
    built.append(entry('CHANGELOG.md', (ROOT / 'CHANGELOG.md').read_bytes()))
    built.append(entry('catalog.json', catalog(node).encode('utf-8')))
    for path in [*sorted((ROOT / 'bin').glob('*.mjs')), *sorted((ROOT / 'core').rglob('*.js'))]:
        built.append(entry('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes()))
    # Core skills ship twice: at the plugin root so AstrBot's SkillManager
    # discovers them as plugin skills, and under vendor/ so `svs guide <name>`
    # resolves them from the bundled core. Both copies come from the same source.
    for path in sorted((ROOT / 'skills').rglob('*')):
        if path.is_file():
            rel = path.relative_to(ROOT).as_posix()
            data = path.read_bytes()
            built.append(entry(rel, data))
            built.append(entry('vendor/' + rel, data))
    # Bundled example songs live next to the vendored core so `seedExamples()`
    # finds them at vendor/examples/ inside the unpacked plugin.
    for path in sorted((ROOT / 'examples').rglob('*')):
        if path.is_file():
            built.append(entry('vendor/' + path.relative_to(ROOT).as_posix(), path.read_bytes()))
    built.append(entry('vendor/package.json', json.dumps(
        {'type': 'module', 'license': 'MIT', 'version': release_version()}, separators=(',', ':')
    ).encode('utf-8')))
    built.extend(dependency_entries())
    for path in sorted((PLUGIN / 'views').rglob('*')):
        if path.is_file():
            built.append(entry(path.relative_to(PLUGIN).as_posix(), path.read_bytes()))
    for path in sorted((PLUGIN / '.astrbot-plugin').rglob('*')):
        if path.is_file():
            built.append(entry(path.relative_to(PLUGIN).as_posix(), path.read_bytes()))
    built.append(entry('views/library/svs-panel.js', (ROOT / 'web/svs-panel.js').read_bytes()))
    editor_bundle = ROOT / 'web/score-editor.js'
    if not editor_bundle.is_file():
        raise FileNotFoundError(
            'web/score-editor.js is missing; run `npm run build:web` before packaging the AstrBot plugin'
        )
    built.append(entry('views/library/score-editor.js', editor_bundle.read_bytes()))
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
