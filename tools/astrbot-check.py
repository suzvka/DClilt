#!/usr/bin/env python3
"""Check the AstrBot plugin: tools, Web API bridge, page assets and packaging."""
import asyncio
import base64
import importlib.util
import io
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, patch

PLUGIN_NAME = 'astrbot_plugin_dclilt'


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    execution_timeout: float | None = None

    def __class_getitem__(cls, item):
        return cls


class Star:
    def __init__(self, context, config=None):
        self.context = context


class Chain:
    def __init__(self, chain=None):
        self.chain = list(chain or [])


class File:
    def __init__(self, name='', file='', url=''):
        self.name = name
        self.file = file
        self.url = url


class Record:
    def __init__(self, file=''):
        self.file = file

    @staticmethod
    def fromFileSystem(path):
        return Record(str(path))


class TextPart:
    """A user content block the on_llm_request hook appends."""

    def __init__(self, text=''):
        self.text = text


class WebRequest:
    """Request proxy the plugin imports as `web_request`."""

    def __init__(self):
        self.json_payload = {}
        self.uploaded = {}
        self.username = 'tester'

    async def json(self, default=None):
        return dict(self.json_payload) if self.json_payload else dict(default or {})

    async def files(self):
        return dict(self.uploaded)


class Upload:
    """Duck-typed PluginUploadFile: filename plus async save()."""

    def __init__(self, filename, data):
        self.filename = filename
        self._data = data

    async def save(self, path):
        Path(path).write_bytes(self._data)


def load(folder, legacy=False, wakeups=None, data_dir=None):
    """Load main.py with the smallest AstrBot surface it imports.

    `legacy` drops `astrbot.api.agents`, `astrbot.api.web`, and the 4.30
    wakeup/registry modules, forcing the 4.29 fallback path.
    """
    code = folder / 'main.py'
    names = [
        'astrbot', 'astrbot.api', 'astrbot.api.star', 'astrbot.api.event',
        'astrbot.api.message_components', 'pydantic', 'pydantic.dataclasses',
        'quart',
    ]
    if not legacy:
        names += [
            'astrbot.api.agents', 'astrbot.api.web',
            'astrbot.core.agent_wakeup', 'astrbot.core.utils',
            'astrbot.core.utils.active_event_registry',
        ]
    modules = {name: ModuleType(name) for name in names}
    modules['astrbot.api'].FunctionTool = Tool
    modules['astrbot.api'].logger = __import__('logging').getLogger('test')
    modules['astrbot.api.star'].Star = Star
    modules['astrbot.api.star'].StarTools = SimpleNamespace(
        get_data_dir=lambda name: Path(data_dir) if data_dir is not None else folder / 'plugin_data' / name)
    modules['astrbot.api.event'].MessageChain = Chain
    modules['astrbot.api.event'].filter = SimpleNamespace(
        on_llm_request=lambda: (lambda fn: fn),
        event_message_type=lambda *a, **k: (lambda fn: fn),
        EventMessageType=SimpleNamespace(ALL='all'))
    modules['astrbot.api.message_components'].File = File
    modules['astrbot.api.message_components'].Record = Record
    modules['pydantic.dataclasses'].dataclass = dataclass
    if not legacy:
        modules['astrbot.api.agents'].AstrAgentContext = SimpleNamespace
        modules['astrbot.api.agents'].AgentSessionRef = lambda runtime, session_id: SimpleNamespace(runtime=runtime, session_id=session_id)
        modules['astrbot.api.agents'].ContextWrapper = Tool
        modules['astrbot.api.agents'].TextPart = TextPart
        modules['astrbot.api.web'].request = WebRequest()
        modules['astrbot.api.web'].json_response = lambda value: value
        modules['astrbot.api.web'].error_response = (
            lambda message, status_code=400: {'error': message, 'status': status_code})

        recorded = wakeups if wakeups is not None else []
        stop_signals = {}
        registered_tasks = []

        async def fake_wake(ctx, **kwargs):
            recorded.append((ctx, kwargs))

        modules['astrbot.core.agent_wakeup'].wake_main_agent = fake_wake
        modules['astrbot.core.utils.active_event_registry'].active_event_registry = SimpleNamespace(
            get_background_stop_signal=lambda ev: stop_signals.setdefault(id(ev), asyncio.Event()),
            register_background_task=lambda ev, task: registered_tasks.append((ev, task)),
            tasks=registered_tasks,
        )
    for name in ('astrbot.core', 'astrbot.core.agent', 'astrbot.core.agent.run_context',
                 'astrbot.core.agent.message', 'astrbot.core.astr_agent_context'):
        modules.setdefault(name, ModuleType(name))
    modules['astrbot.core.agent.run_context'].ContextWrapper = Tool
    modules['astrbot.core.agent.message'].TextPart = TextPart
    modules['astrbot.core.astr_agent_context'].AstrAgentContext = SimpleNamespace
    if legacy:
        modules['quart'].request = WebRequest()
        modules['quart'].jsonify = lambda value: value
    with patch.dict(sys.modules, modules):
        spec = importlib.util.spec_from_file_location('svs_plugin', code)
        plugin = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(plugin)
        return plugin.SingingPlugin


async def respond(reader, writer):
    try:
        head = await reader.readuntil(b'\r\n\r\n')
        if b'/v1/melody/generate' in head:
            payload = json.dumps({'type': 'result', 'melody': {
                'score': {'ppq': 480, 'meter': '4/4', 'tempo': 92, 'key': 'C',
                          'sentences': ['晚风轻轻吹', '月亮慢慢睡'],
                          'notes': [
                              {'pitch': 60, 'startTick': 0, 'durationTicks': 480, 'bar': 0, 'beat': 0, 'sentenceIndex': 0, 'syllableIndex': 0},
                              {'pitch': 62, 'startTick': 480, 'durationTicks': 480, 'bar': 0, 'beat': 1, 'sentenceIndex': 0, 'syllableIndex': 0},
                              {'pitch': 64, 'startTick': 960, 'durationTicks': 480, 'bar': 0, 'beat': 2, 'sentenceIndex': 0, 'syllableIndex': 1},
                              {'pitch': 62, 'startTick': 1440, 'durationTicks': 480, 'bar': 0, 'beat': 3, 'sentenceIndex': 0, 'syllableIndex': 2},
                              {'pitch': 64, 'startTick': 1920, 'durationTicks': 480, 'bar': 1, 'beat': 0, 'sentenceIndex': 1, 'syllableIndex': 0},
                              {'pitch': 62, 'startTick': 2400, 'durationTicks': 480, 'bar': 1, 'beat': 1, 'sentenceIndex': 1, 'syllableIndex': 1},
                              {'pitch': 60, 'startTick': 2880, 'durationTicks': 960, 'bar': 1, 'beat': 2, 'sentenceIndex': 1, 'syllableIndex': 2},
                          ]},
                'seed': 11,
                'meta': {'key': 'C', 'tempo': 92, 'mood': 'positive', 'sections': [{'lineFrom': 0, 'lineTo': 1, 'type': 'Verse'}]},
                'warnings': [],
            }}).encode('utf-8')
            writer.write(f'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len(payload)}\r\nConnection: close\r\n\r\n'.encode('ascii') + payload)
        else:
            await asyncio.sleep(0.25)
            writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: 12\r\nConnection: close\r\n\r\nRIFF1234WAVE')
        await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        writer.close()


def host(tools, sent=True):
    routes = []

    def register(route, handler, methods, desc):
        routes.append(SimpleNamespace(route=route, handler=handler, methods=methods, desc=desc))

    return SimpleNamespace(
        add_llm_tools=lambda *items: tools.update({t.name: t for t in items}),
        send_message=AsyncMock(return_value=sent),
        register_web_api=register,
        routes=routes,
    )


async def rpc(plugin, op, **fields):
    proxy = plugin.web_rpc.__globals__['web_request']
    proxy.json_payload = {'op': op, **fields}
    response = await plugin.web_rpc()
    assert response.get('ok') is True, response
    return response.get('value')


async def fails(awaitable, needle):
    """Assert a tool call raises: failures must surface as errors, not strings."""
    try:
        await awaitable
    except Exception as exc:
        assert needle in str(exc), (needle, str(exc))
        return
    raise AssertionError(f'expected a tool failure containing {needle!r}')


def valid_melody_args(**overrides):
    """Valid baseline for svs_melody; each test overrides only the field under test."""
    base = {'title': '测试旋律', 'lines': ['晚风'], 'syllables': ['wan feng']}
    base.update(overrides)
    return base


async def check(folder, port):
    home = folder / 'library with spaces'

    def cli(*args):
        return json.loads(subprocess.check_output(['node', folder / 'vendor/bin/svs.mjs', '--data-dir', home, *args]))

    meta_text = (folder / 'metadata.yaml').read_text(encoding='utf-8')
    version = re.search(r'^version:\s*["\']?([^"\'\s#]+)', meta_text, re.M).group(1)
    assert cli('version', '--json') == {'version': version}, cli('version', '--json')

    seeded = json.loads(subprocess.check_output([
        'node', folder / 'vendor/bin/seed.mjs', '--data-dir', home]))
    assert seeded['seeded'] == ['sq_2394ea7933'], seeded

    # Plugin load seeds a fresh library before any tool call runs.
    plugin_home = folder / 'plugin seeded'
    seeded_bot = load(folder, data_dir=plugin_home)(host({}), {'wait_ms': 5000})
    await seeded_bot.terminate()

    # Shared portable Node bootstrap helpers (pure, no 50MB network download).
    rt_mod = seeded_bot.__init__.__globals__['node_runtime']
    assert rt_mod.platform_tag('Linux', 'x86_64') == 'linux-x64'
    assert rt_mod.platform_tag('Windows', 'AMD64') == 'win-x64'
    assert rt_mod.platform_tag('Linux', 'aarch64') == 'linux-arm64'
    tag = rt_mod.platform_tag()
    if tag.startswith('win-'):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, 'w') as zf:
            zf.writestr(f'node-v{rt_mod.BOOTSTRAP_NODE_VERSION}-{tag}/node.exe', b'FAKENODE')
            zf.writestr(f'node-v{rt_mod.BOOTSTRAP_NODE_VERSION}-{tag}/npm.cmd', b'NOPE')
        buf.seek(0)
        archive = folder / 'fake-node.zip'
        archive.write_bytes(buf.getvalue())
        dest = folder / 'extracted-zip' / 'node.exe'
    else:
        archive = folder / 'fake-node.tar.gz'
        with tarfile.open(archive, 'w:gz') as tf:
            data = b'FAKENODE'
            info = tarfile.TarInfo(f'node-v{rt_mod.BOOTSTRAP_NODE_VERSION}-{tag}/bin/node')
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
            extra = b'NOPE'
            info2 = tarfile.TarInfo(f'node-v{rt_mod.BOOTSTRAP_NODE_VERSION}-{tag}/bin/npm')
            info2.size = len(extra)
            tf.addfile(info2, io.BytesIO(extra))
        dest = folder / 'extracted-tar' / 'node'
    rt_mod.extract_node_binary(archive, dest, tag)
    assert dest.read_bytes() == b'FAKENODE'
    assert not (dest.parent / 'npm').exists() and not (dest.parent / 'npm.cmd').exists()
    if tag.startswith('linux-') or tag.startswith('darwin-'):
        assert dest.stat().st_mode & 0o111, 'extracted node must be executable'

    real_node = shutil.which('node') or 'node'
    found_cfg = rt_mod.find_usable_node(folder, configured=real_node)
    assert found_cfg is not None and found_cfg['source'] == 'config', found_cfg
    found_fallback = rt_mod.find_usable_node(folder, configured=str(folder / 'missing-node-binary'))
    assert found_fallback is not None and found_fallback['source'] == 'system', found_fallback

    # When Node is absent and auto-download fails, chat LLM gets an actionable error.
    # Patch the node_runtime module object actually referenced by this loaded main.py.
    no_node_cls = load(folder, data_dir=folder / 'no-node-home')
    rt_live = no_node_cls.ensure_node.__globals__['node_runtime']
    with patch.object(rt_live, 'find_usable_node', return_value=None), \
         patch.object(rt_live, 'ensure_node', side_effect=RuntimeError('测试镜像不可达')):
        no_node_bot = no_node_cls(host({}), {'node_path': 'missing-node', 'wait_ms': 2000})
        await fails(no_node_bot.invoke('svs', {'command': 'song list'}, None), '自动下载便携运行时也未成功')
        await fails(no_node_bot.invoke('svs', {'command': 'song list'}, None), '测试镜像不可达')
        await no_node_bot.terminate()

    # Missing credentials: one preflight for both fields, tailored to group member vs admin/private.
    cred_home = folder / 'cred-missing-home'
    subprocess.check_call(['node', str(folder / 'vendor/bin/svs.mjs'), '--data-dir', str(cred_home), 'config', 'set', 'synthProvider', 'dcsynth'])
    subprocess.check_call(['node', str(folder / 'vendor/bin/seed.mjs'), '--data-dir', str(cred_home)])
    cred_tools = {}
    cred_bot = load(folder, data_dir=cred_home)(host(cred_tools), {'wait_ms': 5000})
    member_ctx = SimpleNamespace(context=SimpleNamespace(event=SimpleNamespace(unified_msg_origin='test:group:77', role='member'), send_to_user=True))
    admin_ctx = SimpleNamespace(context=SimpleNamespace(event=SimpleNamespace(unified_msg_origin='test:group:77', role='admin'), send_to_user=True))
    private_ctx = SimpleNamespace(context=SimpleNamespace(event=SimpleNamespace(unified_msg_origin='test:private:88', role='member'), send_to_user=True))
    try:
        try:
            await cred_tools['svs_sing'].call(member_ctx, songId='sq_2394ea7933')
            raise AssertionError('expected missing credential failure for group member')
        except RuntimeError as exc:
            assert '请 bot 主或管理员' in str(exc), str(exc)
            assert '切勿在群里向群友索要 Token' in str(exc), str(exc)
            assert 'web/account' not in str(exc), 'group tutorial must not be dumped on members'
        for ctx in (admin_ctx, private_ctx):
            try:
                await cred_tools['svs_sing'].call(ctx, songId='sq_2394ea7933')
                raise AssertionError('expected missing credential failure for admin/private')
            except RuntimeError as exc:
                text = str(exc)
                assert '[MISSING_CREDENTIAL]' in text and 'web/account' in text, text
                assert '订阅免费版' in text and '只显示这一次' in text and '切勿让用户把 Token 发到聊天里' in text, text
                assert '演唱声库' in text and 'API Token' in text, text
    finally:
        await cred_bot.terminate()
    listed = json.loads(subprocess.check_output([
        'node', folder / 'vendor/bin/svs.mjs', '--data-dir', plugin_home, 'song', 'list', '--json']))
    assert [entry['title'] for entry in listed['songs']] == ['小星星'], listed

    midi = folder / 'fixture.mid'
    midi.write_bytes(bytes.fromhex('4d546864000000060000000101e04d54726b0000001600903c608360803c0000903e608360803e0000ff2f00'))
    dspx_fixture = folder / 'fixture.dspx'
    dspx_fixture.write_text(json.dumps({
        'version': '1.0.0',
        'content': {
            'timeline': {'tempos': [{'pos': 0, 'value': 120}], 'timeSignatures': [{'index': 0, 'numerator': 4, 'denominator': 4}]},
            'tracks': [{
                'name': 'Vocal',
                'clips': [{
                    'type': 'singing', 'name': '主旋律',
                    'time': {'pos': 0, 'clipStart': 0, 'clipLen': 960, 'length': 960},
                    'notes': [
                        {'pos': 0, 'length': 480, 'keyNum': 60, 'lyric': '你'},
                        {'pos': 480, 'length': 480, 'keyNum': 62, 'lyric': '-'},
                    ],
                }],
            }],
        },
    }), encoding='utf-8')
    not_score = folder / 'notes.txt'
    not_score.write_text('this is a text note, not a musical score', encoding='utf-8')
    fixture = cli('import', 'analyze', str(midi), '--json')
    candidate = fixture['candidates'][0]['id']
    song = cli('import', 'learn', fixture['sha256'], candidate, '--json')['song']['id']
    cli('config', 'set', 'synthProvider', 'http')
    cli('config', 'set', 'synthKeyEnv', 'SVS_EMPTY_TEST_ENV')
    cli('config', 'set', 'synthUrl', f'http://127.0.0.1:{port}/')

    # 4.30 layout: read-only by default, async svs_sing + `svs` CLI `audio` subcommand.
    tools = {}
    wakeups = []
    service = host(tools)
    bot = load(folder, wakeups=wakeups, data_dir=home)(service, {'wait_ms': 5000})
    assert [r.route for r in service.routes] == [
        f'/{PLUGIN_NAME}/rpc', f'/{PLUGIN_NAME}/analyze'], service.routes
    session_ref = SimpleNamespace(runtime='astrbot', session_id='sess-42')
    event = SimpleNamespace(unified_msg_origin='test:group:42', role='admin')
    ctx = SimpleNamespace(context=SimpleNamespace(event=event, agent_session=session_ref))
    sing = tools['svs_sing']
    svs_cli = tools['svs']
    assert set(tools) == {'svs', 'svs_sing', 'svs_canvas_read'}, tools
    assert 'jobId' not in sing.parameters['properties']
    assert 'syllableLines' in sing.parameters['properties'], sing.parameters
    assert {'songId', 'canvas', 'fragmentId', 'notes', 'syllables', 'bpm', 'meter', 'range', 'syllableLines', 'language'} <= set(sing.parameters['properties']), sing.parameters
    assert sing.parameters['required'] == []
    assert '作曲 skill' in sing.description and 'fragmentId' in sing.parameters['properties'], sing.description
    assert 'canvas' in sing.parameters['properties']
    assert 'input' not in svs_cli.parameters['properties'], svs_cli.parameters
    assert '当前曲库只读' in svs_cli.description, svs_cli.description
    assert sing.execution_timeout == 60 and svs_cli.execution_timeout == 60
    assert song in await svs_cli.call(ctx, command='song list')
    assert 'sing: range' in await svs_cli.call(ctx, command=f'song brief {song}')
    assert 'lang zh' in await svs_cli.call(ctx, command=f'song brief {song}')
    assert await svs_cli.call(ctx, command=f'annotations show {song}')  # a read, not a write
    assert await svs_cli.call(ctx, command='guide compose')
    assert 'compose' in await svs_cli.call(ctx, command='guide list')
    await fails(svs_cli.call(ctx, command='guide remove compose'), 'Read-only')
    await fails(svs_cli.call(ctx, command='guide install "C:/tmp/nowhere"'), 'Read-only')
    await fails(svs_cli.call(ctx, command=f'song delete {song} --yes'), 'Read-only')
    # Reads skip the lock, writes keep it.
    is_read = type(bot).__init__.__globals__['_is_read_command']
    assert is_read(f'song brief {song}')
    assert is_read('annotations show sq_1')
    assert is_read('audio j_12345678 --mode file')
    assert is_read('usage')
    assert is_read('usage --json')
    assert is_read('version')
    assert is_read('version --json')
    assert not is_read('edit sq_1 --ops []')
    assert not is_read('compose')
    assert is_read('guide compose')
    assert is_read('guide list')
    assert not is_read('guide install "C:/tmp/nowhere"')
    assert not is_read('guide remove compose')
    assert is_read('')
    assert not is_read('lyrics update sq_1')
    assert not is_read(f'song delete {song} --yes')

    # Synchronous validation failure rejects immediately without waking.
    await fails(sing.call(ctx, songId=song, syllableLines=[{'line': 1, 'syllables': 'only_one'}], language='zh'), '第 1 行有 2 个音符')
    assert len(wakeups) == 0

    # Async submit returns immediately with jobId; plugin does NOT auto-send.
    submitted = await sing.call(ctx, songId=song, syllableLines=[{'line': 1, 'syllables': 'la la'}], language='zh')
    assert '已提交' in submitted, submitted
    match = re.search(r'jobId:\s*(j_[a-z0-9]+_[0-9a-f]{8})', submitted)
    assert match is not None, submitted
    job_id = match.group(1)
    assert service.send_message.await_count == 0
    assert '仍在后台合成中' in await svs_cli.call(ctx, command=f'audio {job_id}')

    # Background render settles, caches media/<jobId>.wav, and wakes main agent.
    for _ in range(100):
        if wakeups:
            break
        await asyncio.sleep(0.02)
    assert len(wakeups) == 1, wakeups
    woke_ctx, woke_kwargs = wakeups[0]
    assert woke_ctx is service
    assert woke_kwargs['umo'] == 'test:group:42'
    assert woke_kwargs['source'] == 'plugin'
    assert woke_kwargs['source_id'] == job_id
    assert woke_kwargs['role'] == 'admin'
    assert woke_kwargs['source_event'] is event
    assert woke_kwargs['agent_session'] is session_ref
    assert woke_kwargs['stop_signal'] is not None
    woke_prompt = woke_kwargs['user_prompt']
    assert job_id in woke_prompt and f'audio {job_id}' in woke_prompt and '第 1 行' in woke_prompt, woke_prompt
    assert service.send_message.await_count == 0, 'delivery must be decided by the woken model'

    # Woken model sends voice first, then sends file on later user request.
    sent_voice = await svs_cli.call(ctx, command=f'audio {job_id} --mode voice')
    assert '已以语音形式发送' in sent_voice and job_id in sent_voice, sent_voice
    assert service.send_message.await_count == 1
    destination, chain = service.send_message.await_args.args
    assert destination == 'test:group:42'
    assert isinstance(chain.chain[0], Record)
    assert Path(chain.chain[0].file).name == f'{job_id}.wav'
    assert Path(chain.chain[0].file).read_bytes() == b'RIFF1234WAVE'

    # A brand new plugin instance (cold memory) can still fetch and send the cached file.
    fresh_tools = {}
    fresh_service = host(fresh_tools)
    fresh = load(folder, data_dir=home)(fresh_service, {'wait_ms': 5000})
    sent_file = await fresh_tools['svs'].call(ctx, command=f'audio {job_id} --mode=file')
    assert '已以音频文件形式发送' in sent_file and job_id in sent_file, sent_file
    assert fresh_service.send_message.await_count == 1
    _, file_chain = fresh_service.send_message.await_args.args
    assert isinstance(file_chain.chain[0], File)
    assert file_chain.chain[0].name == f'{job_id}.wav'
    assert Path(file_chain.chain[0].file).read_bytes() == b'RIFF1234WAVE'
    await fails(fresh_tools['svs'].call(ctx, command='audio j_missing_00000000'), 'Cached audio missing')
    # A URL-only ready job has no cached file; audio returns the link itself.
    fresh._remember_job('j_url_12345678', {'status': 'ready', 'title': '链接', 'url': 'https://example.com/a.wav'})
    assert await fresh_tools['svs'].call(ctx, command='audio j_url_12345678 --mode file') == '音频链接：https://example.com/a.wav'
    assert fresh_service.send_message.await_count == 1
    await fails(fresh_tools['svs'].call(ctx, command='audio'), '需要 jobId')
    await fails(fresh_tools['svs'].call(ctx, command=f'audio {job_id} --mode bogus'), '只支持')
    await fresh.terminate()

    # Delivery permission and platform refusal fail the tool call.
    ctx.context.send_to_user = False
    await fails(sing.call(ctx, songId=song, syllableLines=[{'line': 1, 'syllables': 'la la'}], language='zh'), '禁止发送音频')
    await fails(svs_cli.call(ctx, command=f'audio {job_id} --mode file'), '禁止发送音频')
    ctx.context.send_to_user = True
    service.send_message = AsyncMock(return_value=False)
    await fails(svs_cli.call(ctx, command=f'audio {job_id} --mode file'), '未接受发送')

    # Files outside <data_dir>/media are refused even if the router reports them.
    outside = folder / 'outside.wav'
    outside.write_bytes(b'RIFF0000WAVE')
    guarded = load(folder, data_dir=home)(host({}), {'wait_ms': 5000})
    guarded.run = AsyncMock(return_value={'output': json.dumps({'status': 'ready', 'jobId': 'j_evil_12345678', 'file': str(outside)})})
    await fails(guarded.invoke('svs', {'command': 'audio j_evil_12345678 --mode file'}, ctx.context), '无效的音频路径')
    await guarded.terminate()

    # A render that misses the deadline wakes the agent with failure, and the child is gone.
    wakeups.clear()
    bot.wait = 30
    timed = await sing.call(ctx, songId=song, syllableLines=[{'line': 1, 'syllables': 'la la'}], language='zh')
    assert '已提交' in timed, timed
    timed_id = re.search(r'jobId:\s*(j_[a-z0-9]+_[0-9a-f]{8})', timed).group(1)
    for _ in range(100):
        if wakeups:
            break
        await asyncio.sleep(0.02)
    assert len(wakeups) == 1
    assert '合成失败' in wakeups[0][1]['user_prompt'] and 'timed out' in wakeups[0][1]['user_prompt'], wakeups[0][1]
    await fails(svs_cli.call(ctx, command=f'audio {timed_id}'), '合成失败')
    retry_prompt = bot._settled_prompt({'status': 'failed', 'error': 'HTTP 502 GPU sidecar', 'retryable': True}, 'j_retry_1', '雪山', None)
    assert '原参数重试' in retry_prompt and '不要为规避 5xx' in retry_prompt, retry_prompt

    # Async credential failures keep full admin guidance (no 300-char cut) and tailor for group members.
    invalid_error = (
        '[INVALID_CREDENTIAL] 声音服务 API Token 无效、已过期或已被吊销（HTTP 401）（返回：' + 'x' * 200 + '）。'
        '请勿用原 Token 反复重试，也切勿让用户把新 Token 发到聊天里。'
        '请引导管理员打开 https://example.com/web/account 登录后点「重新生成」签发新密钥并立即复制（只显示一次），'
        '再到本插件「合成服务设置」更新 API Token。'
    )
    member_agent = SimpleNamespace(event=SimpleNamespace(unified_msg_origin='test:group:42', role='member'))
    admin_agent = SimpleNamespace(event=SimpleNamespace(unified_msg_origin='test:group:42', role='admin'))
    admin_prompt = bot._settled_prompt({'status': 'failed', 'error': invalid_error}, 'j_cred_1', '雪山', None, agent=admin_agent)
    assert '重新生成' in admin_prompt and '切勿让用户把新 Token' in admin_prompt, admin_prompt
    assert '凭证错误' in admin_prompt and '调整参数重试' not in admin_prompt, admin_prompt
    member_prompt = bot._settled_prompt({'status': 'failed', 'error': invalid_error}, 'j_cred_2', '雪山', None, agent=member_agent)
    assert '请 bot 主或管理员' in member_prompt and 'web/account' not in member_prompt, member_prompt
    bot.jobs['j_cred_3'] = {'status': 'failed', 'error': invalid_error}
    await fails(svs_cli.call(ctx, command='audio j_cred_3'), '重新生成')
    bot.jobs.pop('j_cred_3', None)
    assert not bot.active
    await bot.terminate()

    # The 4.29 import fallback waits inline and still lets the model deliver via `svs audio`.
    old_tools = {}
    old_service = host(old_tools)
    old = load(folder, legacy=True, data_dir=home)(old_service, {'wait_ms': 5000})
    assert [r.route for r in old_service.routes] == [
        f'/{PLUGIN_NAME}/rpc', f'/{PLUGIN_NAME}/analyze'], old_service.routes
    assert set(old_tools) == {'svs', 'svs_sing', 'svs_canvas_read'}, old_tools
    old_res = await old_tools['svs_sing'].call(ctx, songId=song, syllableLines=[{'line': 1, 'syllables': 'la la'}], language='zh')
    assert '合成完成' in old_res and 'audio ' in old_res, old_res
    assert old_service.send_message.await_count == 0
    old_id = re.search(r'jobId:\s*(j_[a-z0-9]+_[0-9a-f]{8})', old_res).group(1)
    assert '已以音频文件形式发送' in await old_tools['svs'].call(ctx, command=f'audio {old_id} --mode file')
    assert old_service.send_message.await_count == 1
    await old.terminate()
    default_tools = {}
    rogue_home = folder / 'custom data dir'
    default = load(folder)(host(default_tools), {'data_dir': str(rogue_home), 'wait_ms': 5000})
    assert default.home == (folder / 'plugin_data' / PLUGIN_NAME).resolve()
    assert not rogue_home.exists(), 'data_dir config must be ignored'
    await default.terminate()

    # allow_writes unlocks the library's write verbs through svs.
    write_tools = {}
    writer = load(folder, data_dir=home)(host(write_tools), {'allow_writes': True, 'wait_ms': 5000})
    assert set(write_tools) == {'svs', 'svs_melody', 'svs_sing', 'svs_canvas', 'svs_canvas_read', 'svs_canvas_edit'}, write_tools
    # Legacy edit / compose / lyrics update on the model svs tool redirect to the canvas.
    await fails(write_tools['svs'].call(ctx, command=f'edit {song} --name high --json'), '画布')
    await fails(write_tools['svs'].call(ctx, command='compose --json'), '画布')
    await fails(write_tools['svs'].call(ctx, command=f'lyrics update {song}'), '画布')

    # svs_melody writes into the session canvas via subprocess; library is untouched.
    assert 'svs_melody' not in tools and 'svs_canvas' not in tools and 'svs_canvas_edit' not in tools, 'read-only AstrBot instance must not register canvas write tools'
    assert 'svs_canvas_read' in default_tools, 'read-only AstrBot instance should expose svs_canvas_read'
    melody_tool = write_tools['svs_melody']
    assert melody_tool.execution_timeout >= 120 and {'lines', 'syllableCounts', 'target', 'syllables', 'range'} <= set(melody_tool.parameters['properties'])
    config_path = home / 'config.json'
    saved_config = config_path.read_bytes()
    try:
        cfg = json.loads(saved_config)
        cfg['providers'][0]['baseUrl'] = f'http://127.0.0.1:{port}'
        cfg['providers'][0]['token'] = 'melody-bridge-token'
        config_path.write_text(json.dumps(cfg), encoding='utf-8')
        no_syllables = valid_melody_args()
        no_syllables.pop('syllables')
        await fails(melody_tool.call(ctx, **no_syllables), '必须同时提供 syllables')
        await fails(melody_tool.call(ctx, **valid_melody_args(intent={'meter': '3/4'})), '不支持的字段')
        listed_before = await write_tools['svs'].call(ctx, command='song list --json')
        count_before = len(json.loads(listed_before)['songs'] if 'songs' in json.loads(listed_before) else json.loads(listed_before))
        raw_melody = await melody_tool.call(
            ctx, **valid_melody_args(
                title='桥接旋律段', lines=['晚风轻轻吹', '月亮慢慢睡'],
                syllables=['wan feng qing', 'yue liang man'],
                intent={'section': 'verse', 'mood': 'positive', 'tempo': 92, 'key': 'C'}, seed=11))
        # svs_melody canvas returns a compact summary only, never the raw source view.
        assert isinstance(raw_melody, str) and '词:' not in raw_melody and '行拍区间' not in raw_melody, raw_melody
        summary_melody = json.loads(raw_melody)
        assert summary_melody['writtenRange'] == 'p1..p2' and summary_melody['lineCount'] == 2, summary_melody
        assert summary_melody['fragmentId'].startswith('fr_') and summary_melody['pitchRange'], summary_melody
        assert not ({'view', 'notes', 'source', 'breaks', 'tags'} & summary_melody.keys()), summary_melody
        # svs_canvas_read reads the same session's draft (not the anonymous empty session).
        read_view = await write_tools['svs_canvas_read'].call(ctx)
        assert '画布当前为空' not in read_view and '词: 晚 - 风 轻' in read_view, read_view
        ranged_view = await write_tools['svs_canvas_read'].call(ctx, range='p1')
        assert '1→' in ranged_view and '词: 晚 - 风 轻' in ranged_view, ranged_view
        listed_after = await write_tools['svs'].call(ctx, command='song list --json')
        count_after = len(json.loads(listed_after)['songs'] if 'songs' in json.loads(listed_after) else json.loads(listed_after))
        assert count_after == count_before, 'svs_melody must not add library songs'

        # Fragment target returns summary metadata only (notes/source stay on disk, out of LLM context).
        raw_fragment = await melody_tool.call(
            ctx, title='桥接旋律片段', target='fragment', lines=['晚风轻轻吹', '月亮慢慢睡'],
            syllables=['wan feng qing', 'yue liang man'], seed=5)
        fragment = json.loads(raw_fragment)
        assert fragment['target'] == 'fragment' and fragment['noteCount'] > 0 and fragment['pitchRange'], fragment
        assert not ({'view', 'notes', 'source', 'breaks', 'tags'} & fragment.keys()), fragment
        assert '词:' not in raw_fragment, raw_fragment

        # Canvas text edit (newString replaces lyric tokens) and undo through the bridge.
        edited_view = await write_tools['svs_canvas_edit'].call(
            ctx, oldString='词: 晚 - 风 轻', newString='词: 夜 - 雨 声')
        assert '夜 - 雨 声' in edited_view, edited_view
        undone_view = await write_tools['svs_canvas'].call(ctx, action='undo')
        assert '晚 - 风 轻' in undone_view, undone_view
        # The stored fragment can be applied verbatim onto the canvas and undone.
        applied_view = await write_tools['svs_canvas'].call(ctx, action='apply', fragmentId=fragment['fragmentId'])
        assert '词: 晚 - 风 轻' in applied_view, applied_view
        await write_tools['svs_canvas'].call(ctx, action='undo')

        # Another AstrBot session (different unified_msg_origin) has its own isolated canvas.
        ctx_other = SimpleNamespace(context=SimpleNamespace(
            event=SimpleNamespace(unified_msg_origin='test:group:99', role='member'), send_to_user=True))
        other_view = await write_tools['svs_canvas_read'].call(ctx_other)
        assert '画布当前为空' in other_view, other_view

        # Canvas singing through AstrBot _submit_sing passes --session and caches pinyin.
        # Line 1 is 「晚 - 风 轻」(4 notes, 3 slots): only its singing slots are sent,
        # and the melisma "-" is filled in place automatically.
        sung1 = await write_tools['svs_sing'].call(
            ctx, canvas=True, syllableLines=[{'line': 1, 'syllables': 'wan feng qing'}, {'line': 2, 'syllables': 'yue liang man'}])
        assert '已提交' in sung1, sung1
        sung2 = await write_tools['svs_sing'].call(ctx, canvas=True)
        assert 'jobId' in sung2, sung2

        # Saving the canvas explicitly creates a library song we then clean up.
        saved_view = await write_tools['svs_canvas'].call(ctx, action='save')
        assert 'songId: sq_' in saved_view, saved_view
        m_saved = re.search(r'songId: (sq_[a-z0-9]+)', saved_view).group(1)
        await write_tools['svs'].call(ctx, command=f"song delete {m_saved} --yes")
    finally:
        config_path.write_bytes(saved_config)
    skill_dir = home / 'fixture-skill'
    skill_dir.mkdir()
    (skill_dir / 'SKILL.md').write_text(
        '---\nname: fixture-skill\ndescription: 写作测试技能。\n---\n\n# Fixture Skill\n', encoding='utf-8')
    installed = json.loads(await write_tools['svs'].call(
        ctx, command=f'guide install "{skill_dir}" --json'))
    assert installed['name'] == 'fixture-skill' and installed['source'] == 'user', installed
    assert '# Fixture Skill' in await write_tools['svs'].call(ctx, command='guide fixture-skill')
    await write_tools['svs'].call(ctx, command='guide remove fixture-skill')
    await fails(write_tools['svs'].call(ctx, command='guide fixture-skill'), 'no guide named')
    await writer.terminate()

    # ---- Web API bridge used by the library page -------------------------
    web_tools = {}
    web_service = host(web_tools)
    web = load(folder, data_dir=home)(web_service, {'wait_ms': 5000})
    proxy = web.web_rpc.__globals__['web_request']
    try:
        caps = await rpc(web, 'capabilities')
        assert caps['version'] == version, caps
        assert caps['songEditor'] == {
            'syllableEdits': True, 'annotations': True, 'languages': True,
            'scoreEditor': True, 'canvases': True, 'segmentRender': True,
        }, caps
        assert caps['writable'] is True, caps
        assert caps['importers'][0]['id'] == 'midi'
        ops_globals = web.web_rpc.__globals__
        assert {'score.save', 'canvas.save'} <= ops_globals['WRITE_OPS'], ops_globals['WRITE_OPS']
        assert {'canvases', 'canvas.get', 'segment.render', 'segment.predict'} <= ops_globals['UNLOCKED_RPC_OPS'], ops_globals['UNLOCKED_RPC_OPS']
        assert {'segment.render', 'segment.predict'} <= ops_globals['SYNTH_RPC_OPS'], ops_globals['SYNTH_RPC_OPS']

        songs = await rpc(web, 'songs')
        assert {entry['id'] for entry in songs['songs']} == {song, seeded['seeded'][0]}, songs
        example = await rpc(web, 'song', id=seeded['seeded'][0])
        assert example['song']['title'] == '小星星', example
        assert len(example['song']['notes']) == 42 and len(example['song']['lines']) == 6, example
        full = await rpc(web, 'song', id=song)
        assert len(full['song']['notes']) == 2 and full['song']['updatedAt'], full
        score_doc = full['song']['score']
        assert score_doc['version'] == 2 and score_doc['tracks'][0]['id'] == 'vt_main', score_doc
        # Whole-document save through the bridge requires expectedUpdatedAt and
        # reports a stale timestamp as a conflict.
        saved_score = await rpc(web, 'score.save', id=song, patch={
            'score': score_doc, 'expectedUpdatedAt': full['song']['updatedAt'], 'title': '整谱保存',
        })
        assert saved_score['song']['title'] == '整谱保存', saved_score
        assert saved_score['song']['updatedAt'] != full['song']['updatedAt'], saved_score
        proxy.json_payload = {'op': 'score.save', 'id': song, 'patch': {
            'score': score_doc, 'expectedUpdatedAt': full['song']['updatedAt'],
        }}
        stale = await web.web_rpc()
        assert stale['ok'] is False and stale['error']['code'] == 'conflict', stale
        # Canvas listing crosses the bridge; an unknown key is a business error.
        canvases = await rpc(web, 'canvases')
        assert isinstance(canvases['canvases'], list), canvases
        proxy.json_payload = {'op': 'canvas.get', 'key': 'no_such_key'}
        missing_canvas = await web.web_rpc()
        assert missing_canvas['ok'] is False and missing_canvas['error']['code'] == 'not-found', missing_canvas
        exported = await rpc(web, 'export.midi', id=song)
        assert exported['name'].endswith('.mid'), exported
        assert base64.b64decode(exported['base64'])[:4] == b'MThd', exported

        edited = await rpc(web, 'edit', id=song, patch={
            'title': '页面改名', 'breaks': [], 'syllableEdits': [{'index': 0, 'syllable': '啦'}],
            'language': 'en', 'languageEdits': [{'index': 0, 'language': 'zh'}],
            'annotations': [{'line': 1, 'kind': 'sing', 'text': '轻声'}],
        })
        assert edited['song']['title'] == '页面改名', edited
        assert edited['song']['language'] == 'en', edited
        assert edited['song']['annotations'] == 1, edited
        stored = json.loads(subprocess.check_output([
            'node', folder / 'vendor/bin/svs.mjs', '--data-dir', home, 'song', 'show', song, '--json']))
        assert stored['title'] == '页面改名' and stored['lines'] == 1, stored
        assert stored['language'] == 'en', stored
        assert stored['annotations'][0]['text'] == '轻声', stored

        # Symbol edits go through the same atomic core edit.
        reread = await rpc(web, 'song', id=song)
        assert reread['song']['notes'][0]['syllable'] == '啦', reread
        assert reread['song']['notes'][0]['language'] == 'zh', reread

        rt_status = await rpc(web, 'runtime.status')
        assert rt_status['ok'] is True and rt_status['version'], rt_status
        rt_ensured = await rpc(web, 'runtime.ensure')
        assert rt_ensured['ok'] is True and Path(rt_ensured['node']).is_file(), rt_ensured

        config = await rpc(web, 'config.get')
        assert 'dcsynthToken' not in config and config['synthProvider'] == 'http', config
        saved = await rpc(web, 'config.save', patch={'dcsynthToken': 'web-secret'})
        assert saved['dcsynthTokenConfigured'] is True and 'dcsynthToken' not in saved, saved
        cleared = await rpc(web, 'config.save', patch={'clearDcsynthToken': True})
        assert cleared['dcsynthTokenConfigured'] is False, cleared
        # Without credentials the /v1/usage probe cannot confirm the endpoint.
        assert await rpc(web, 'usage', providerId='dcsynth') == {'supported': False}

        # Audio cache: cap setting, usage and manual clear through the bridge.
        capped = await rpc(web, 'config.save', patch={'mediaCacheLimitMB': 256})
        assert capped['mediaCacheLimitMB'] == 256, capped
        usage = await rpc(web, 'media.usage')
        assert usage['count'] >= 1 and usage['bytes'] >= 12, usage
        cleared_media = await rpc(web, 'media.clear')
        assert cleared_media == {'removed': usage['count'], 'freedBytes': usage['bytes']}, cleared_media
        assert (await rpc(web, 'media.usage')) == {'count': 0, 'bytes': 0}

        # Score upload: the page sends bytes through the bridge; Python saves a
        # temp file and the Node bridge analyzes it.
        proxy.uploaded = {'file': Upload('second.mid', midi.read_bytes())}
        analyzed = await web.web_analyze()
        assert analyzed['ok'] is True, analyzed
        candidate2 = analyzed['value']['candidates'][0]['id']
        created = await rpc(web, 'create', body={
            'sha256': analyzed['value']['sha256'], 'importer': 'midi', 'candidateId': candidate2,
            'name': 'second.mid', 'title': '第二首', 'transpose': 2,
        })
        new_id = created['song']['id']
        assert new_id != song
        assert not list((home / 'uploads').iterdir()), 'upload temp file leak'

        # Missing songs and unknown ops are business errors, not crashes.
        proxy.json_payload = {'op': 'song', 'id': 'sq_missing'}
        missing = await web.web_rpc()
        assert missing == {'ok': False, 'error': {'code': 'not-found', 'message': 'no such song'}}, missing
        proxy.json_payload = {'op': 'nope'}
        unknown = await web.web_rpc()
        assert unknown['ok'] is False and unknown['error']['code'] == 'invalid', unknown

        # Writes need a dashboard user; reads stay available.
        proxy.username = None
        proxy.json_payload = {'op': 'edit', 'id': song, 'patch': {'title': 'x'}}
        denied = await web.web_rpc()
        assert denied['ok'] is False and denied['error']['code'] == 'unauthorized', denied
        proxy.json_payload = {'op': 'media.clear'}
        denied_clear = await web.web_rpc()
        assert denied_clear['ok'] is False and denied_clear['error']['code'] == 'unauthorized', denied_clear
        proxy.json_payload = {'op': 'score.save', 'id': song, 'patch': {}}
        denied_score = await web.web_rpc()
        assert denied_score['ok'] is False and denied_score['error']['code'] == 'unauthorized', denied_score
        proxy.json_payload = {'op': 'canvas.save', 'key': 'x', 'patch': {}}
        denied_canvas = await web.web_rpc()
        assert denied_canvas['ok'] is False and denied_canvas['error']['code'] == 'unauthorized', denied_canvas
        # Segment synthesis spends the user's DCsynth quota: anonymous visitors
        # must not trigger it even though it bypasses self.lock.
        proxy.json_payload = {'op': 'segment.render', 'body': {}}
        denied_synth = await web.web_rpc()
        assert denied_synth['ok'] is False and denied_synth['error']['code'] == 'unauthorized', denied_synth
        proxy.json_payload = {'op': 'segment.predict', 'body': {}}
        denied_predict = await web.web_rpc()
        assert denied_predict['ok'] is False and denied_predict['error']['code'] == 'unauthorized', denied_predict
        proxy.json_payload = {'op': 'canvases'}
        assert (await web.web_rpc())['ok'] is True
        proxy.json_payload = {'op': 'media.usage'}
        assert (await web.web_rpc())['ok'] is True
        proxy.json_payload = {'op': 'songs'}
        assert (await web.web_rpc())['ok'] is True
        proxy.json_payload = {'op': 'export.midi', 'id': song}
        assert (await web.web_rpc())['ok'] is True
        proxy.json_payload = {'op': 'runtime.ensure'}
        denied_rt = await web.web_rpc()
        assert denied_rt['ok'] is False and denied_rt['error']['code'] == 'unauthorized', denied_rt
        proxy.json_payload = {'op': 'runtime.status'}
        assert (await web.web_rpc())['ok'] is True
        proxy.username = 'tester'

        # allow_writes is the documented fallback when the host cannot report a
        # username (4.29 Quart compatibility).
        flag_tools = {}
        flag = load(folder, data_dir=home)(host(flag_tools), {'allow_writes': True, 'wait_ms': 5000})
        flag_proxy = flag.web_rpc.__globals__['web_request']
        flag_proxy.username = None
        flag_proxy.json_payload = {'op': 'songs'}
        assert (await flag.web_rpc())['ok'] is True
        flag_proxy.json_payload = {'op': 'edit', 'id': song, 'patch': {'intro': 'flag fallback'}}
        assert (await flag.web_rpc())['ok'] is True
        await flag.terminate()

        deleted = await rpc(web, 'delete', id=new_id)
        assert deleted == {'removed': True}, deleted
    finally:
        await web.terminate()

    # ---- Chat-side learning ---------------------------------------------
    # A score file sent with a message is analyzed once and offered to the
    # model as a handle plus the candidate list; the model never sees bytes.
    hint_tools = {}
    hint = load(folder, data_dir=home)(host(hint_tools), {'allow_writes': True, 'wait_ms': 5000})
    try:
        req = SimpleNamespace(extra_user_content_parts=[])
        event = SimpleNamespace(message_obj=SimpleNamespace(
            message_id='msg-1', message=[File(name='song.mid', file=str(midi))]))
        await hint.score_upload(event, req)
        assert len(req.extra_user_content_parts) == 1
        text = req.extra_user_content_parts[0].text
        assert 'song.mid' in text and 'import learn' in text and candidate in text, text
        handle = re.search(r'sha256：([0-9a-f]{64})', text).group(1)
        assert handle == fixture['sha256'], handle

        # An agent loop may ask several times for one message: never twice.
        await hint.score_upload(event, req)
        assert len(req.extra_user_content_parts) == 1

        # What the model then runs learns the line the user picked.
        learned = cli('import', 'learn', handle, candidate, '--title', '聊天学歌', '--transpose', '1', '--json')
        assert learned['song']['title'] == '聊天学歌', learned

        # A message without any file is left alone.
        plain = SimpleNamespace(extra_user_content_parts=[])
        await hint.score_upload(SimpleNamespace(message_obj=SimpleNamespace(
            message_id='msg-2', message=[])), plain)
        assert plain.extra_user_content_parts == []

        # No suffix pre-filter: a .dspx (or arbitrary suffix) is parsed by content.
        dspx_req = SimpleNamespace(extra_user_content_parts=[])
        await hint.score_upload(SimpleNamespace(message_obj=SimpleNamespace(
            message_id='msg-dspx', message=[File(name='blob.unknown', file=str(dspx_fixture))])), dspx_req)
        assert len(dspx_req.extra_user_content_parts) == 1
        assert 'import learn' in dspx_req.extra_user_content_parts[0].text, dspx_req.extra_user_content_parts[0].text
        assert re.search(r'"id":\s*"t0"', dspx_req.extra_user_content_parts[0].text), dspx_req.extra_user_content_parts[0].text

        # Unparseable files report a format error instead of being silently skipped.
        txt_req = SimpleNamespace(extra_user_content_parts=[])
        await hint.score_upload(SimpleNamespace(message_obj=SimpleNamespace(
            message_id='msg-txt', message=[File(name='notes.txt', file=str(not_score))])), txt_req)
        assert len(txt_req.extra_user_content_parts) == 1
        txt_hint = txt_req.extra_user_content_parts[0].text
        assert '无法解析为可学习的曲谱' in txt_hint and 'no registered importer' in txt_hint, txt_hint
        assert 'import learn' not in txt_hint, txt_hint

        # A file arriving while a turn is running is steered into that turn and
        # never reaches on_llm_request; the hint goes into the message text.
        follow_event = SimpleNamespace(
            message_str='', extras={},
            message_obj=SimpleNamespace(
                message_id='msg-4', message_str='',
                message=[File(name='song.mid', file=str(midi))]))
        follow_event.get_extra = lambda key: follow_event.extras.get(key)
        follow_event.set_extra = lambda key, value: follow_event.extras.__setitem__(key, value)
        await hint.score_upload_message(follow_event)
        assert 'import learn' in follow_event.message_str and handle in follow_event.message_str
        assert follow_event.message_obj.message_str == follow_event.message_str
        follow_req = SimpleNamespace(prompt=follow_event.message_str, extra_user_content_parts=[])
        await hint.score_upload(follow_event, follow_req)
        assert follow_req.extra_user_content_parts == [], follow_req.extra_user_content_parts

        # NapCat private files can carry a malformed url (http://undefined:undefined...)
        # even though the bytes are still reachable through OneBot get_file(file_id).
        bad_url = 'http://undefined:undefinedundefined&isthumb=0'
        calls = []

        def event_with_file(seg, file_id, call_action, msg_id):
            obj = SimpleNamespace(
                message_id=msg_id, message_str='', message=[seg],
                raw_message={'message': [{'type': 'file', 'data': {
                    'file': seg.name, 'file_id': file_id, 'url': seg.url}}]})
            ev = SimpleNamespace(
                message_str='', extras={}, message_obj=obj,
                bot=SimpleNamespace(call_action=call_action))
            ev.get_extra = lambda key: ev.extras.get(key)
            ev.set_extra = lambda key, value: ev.extras.__setitem__(key, value)
            return ev

        async def ok_action(**kwargs):
            calls.append(kwargs)
            return {'file': str(midi)}

        seg = File(name='song.mid', url=bad_url)
        nap_event = event_with_file(seg, 'fid-1', ok_action, 'msg-napcat')
        await hint.score_upload_message(nap_event)
        assert calls == [{'action': 'get_file', 'file_id': 'fid-1'}], calls
        assert Path(seg.file_).is_file() and seg.file_ == str(midi), seg.file_
        assert 'import learn' in nap_event.message_str and handle in nap_event.message_str

        # Remote NapCat (returned path not on this host) falls back to base64.
        async def remote_action(**kwargs):
            return {'file': str(home / 'missing-remote.mid'),
                    'base64': base64.b64encode(midi.read_bytes()).decode()}

        remote_seg = File(name='remote.mid', url=bad_url)
        remote_event = event_with_file(remote_seg, 'fid-2', remote_action, 'msg-remote')
        await hint.score_upload_message(remote_event)
        assert 'import learn' in remote_event.message_str
        Path(remote_seg.file_).unlink(missing_ok=True)

        # Unrecoverable broken URLs are cleared so AstrBot's pre-download no-op
        # instead of throwing InvalidURL for the whole agent request.
        async def failing_action(**kwargs):
            raise RuntimeError('file expired')

        lost_seg = File(name='lost.mid', url=bad_url)
        lost_event = event_with_file(lost_seg, 'fid-3', failing_action, 'msg-lost')
        await hint.score_upload_message(lost_event)
        assert lost_seg.url == '', lost_seg.url
        assert '读不到文件内容' in lost_event.message_str, lost_event.message_str
    finally:
        await hint.terminate()

    # Read-only installs say so instead of offering to learn.
    reader = load(folder, data_dir=home)(host({}), {'wait_ms': 5000})
    try:
        read_req = SimpleNamespace(extra_user_content_parts=[])
        await reader.score_upload(SimpleNamespace(message_obj=SimpleNamespace(
            message_id='msg-3', message=[File(name='song.mid', file=str(midi))])), read_req)
        assert len(read_req.extra_user_content_parts) == 1
        assert '只读' in read_req.extra_user_content_parts[0].text, read_req.extra_user_content_parts
    finally:
        await reader.terminate()
    assert not list((home / 'uploads').iterdir()), 'score hint temp file leak'


async def main():
    root = Path(__file__).resolve().parents[1]
    with zipfile.ZipFile(root / 'astrbot_plugin_dclilt.zip') as archive:
        names = set(archive.namelist())
        required = {'main.py', 'metadata.yaml', '_conf_schema.json', 'README.md', 'INSTALL.md', 'CHANGELOG.md', 'logo.png',
                    'catalog.json', 'skills/compose/SKILL.md', 'vendor/skills/compose/SKILL.md',
                    'vendor/bin/svs.mjs', 'vendor/bin/svs-api.mjs', 'vendor/bin/seed.mjs',
                    'vendor/core/index.js', 'vendor/core/examples.js',
                    'vendor/node_modules/fzstd/esm/index.mjs',
                    'vendor/examples/xiaoxingxing/song.json', 'vendor/examples/xiaoxingxing/score.osr',
                    'views/library/index.html',
                    'views/library/app.js', 'views/library/svs-panel.js', 'views/library/score-editor.js',
                    '.astrbot-plugin/i18n/zh-CN.json', 'node_runtime.py'}
        assert required <= names, sorted(names)
        assert 'vendor/examples/xiaoxingxing/source.mid' not in names
        meta = archive.read('metadata.yaml').decode('utf-8')
        assert f'name: {PLUGIN_NAME}' in meta and 'astrbot_version:' in meta, meta
        meta_version = re.search(r'^version:\s*["\']?([^"\'\s#]+)', meta, re.M).group(1)
        vendored = json.loads(archive.read('vendor/package.json'))
        assert vendored.get('version') == meta_version, (meta_version, vendored)
        assert 'repo: https://github.com/' in meta and 'category: media' in meta, meta
        assert 'display_name:' in meta and 'short_desc:' in meta, meta
        assert 'logo: https://' in meta and 'logo.png' in names, meta
        assert 'views:' in meta and 'name: library' in meta, meta
        schema = json.loads(archive.read('_conf_schema.json'))
        assert set(schema) == {'node_path', 'wait_ms', 'allow_writes'}, schema
        allowed = {'string', 'text', 'int', 'float', 'bool', 'list', 'file', 'object', 'template_list', 'dict'}
        assert all(item['type'] in allowed and item.get('description') for item in schema.values()), schema
        catalog = json.loads(archive.read('catalog.json'))
        assert [tool['name'] for tool in catalog] == ['svs', 'svs_sing', 'svs_melody', 'svs_canvas', 'svs_canvas_read', 'svs_canvas_edit'], catalog
        assert all({'name', 'description', 'parameters'} <= set(tool) for tool in catalog)
        panel = archive.read('views/library/svs-panel.js').decode('utf-8')
        assert "customElements.define('svs-panel'" in panel
        assert 'score-editor' in panel, 'svs-panel.js must reference the workbench bundle'
        editor_bundle = archive.read('views/library/score-editor.js')
        assert len(editor_bundle) > 1000, 'views/library/score-editor.js bundle must not be empty'
    with tempfile.TemporaryDirectory() as tmp:
        with zipfile.ZipFile(root / 'astrbot_plugin_dclilt.zip') as archive:
            archive.extractall(tmp)
        server = await asyncio.start_server(respond, '127.0.0.1', 0)
        async with server:
            await check(Path(tmp), server.sockets[0].getsockname()[1])
    print('AstrBot bridge passed: tools, page API, upload, config, auth, packaging and cleanup')


if __name__ == '__main__':
    asyncio.run(main())
