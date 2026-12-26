/**
 * Contract check: run every tool through the real `defineTool` schemas shipped
 * by a dsh installation and validate each returned value against its declared
 * output schema.
 *
 * Requires `@deepseek-ai/dsh-tools` to be resolvable next to this package, which
 * is true inside a dsh installation and can be arranged locally with a junction:
 *
 *   New-Item -ItemType Junction -Path node_modules\@deepseek-ai\dsh-tools `
 *     -Target <dsh-checkout>\packages\core\tools
 *
 * Run: node tools/contract-check.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const home = mkdtempSync(join(tmpdir(), 'dclilt-contract-'))
process.env.DSH_HOME = home

/* ------------------------------------------------------------ tiny MIDI file */

const u16 = (n) => [n >> 8 & 0xff, n & 0xff]
const u32 = (n) => [n >>> 24 & 0xff, n >>> 16 & 0xff, n >>> 8 & 0xff, n & 0xff]
const bytes = (text) => [...Buffer.from(text, 'utf8')]
const vlq = (value) => {
  const out = [value & 0x7f]
  let rest = value >> 7
  while (rest > 0) { out.unshift((rest & 0x7f) | 0x80); rest >>= 7 }
  return out
}
const meta = (type, data) => [0xff, type, ...vlq(data.length), ...data]
const chunk = (id, data) => [...bytes(id), ...u32(data.length), ...data]
const PPQ = 480
const events = [
  { tick: 0, data: meta(0x03, bytes('Vocal')) },
  { tick: 0, data: meta(0x51, [0x07, 0xa1, 0x20]) },
]
for (const [index, pitch] of [60, 62, 64, 65].entries()) {
  events.push({ tick: index * PPQ, data: meta(0x05, bytes('啦')) })
  events.push({ tick: index * PPQ, data: [0x90, pitch, 96] })
  events.push({ tick: (index + 1) * PPQ, data: [0x80, pitch, 0] })
}
events.sort((a, b) => a.tick - b.tick)
const body = []
let last = 0
for (const event of events) { body.push(...vlq(event.tick - last), ...event.data); last = event.tick }
body.push(...vlq(0), ...meta(0x2f, []))
const midi = Uint8Array.from([...chunk('MThd', [...u16(0), ...u16(1), ...u16(PPQ)]), ...chunk('MTrk', body)])

/* -------------------------------------------------------------------- setup */

const { buildSong } = await import('../core/score.js')
const library = await import('../core/library.js')
const { apply } = await import('../index.js')

const sha = library.putSource(midi)
const tools = []
const routes = []
const provided = new Map()
const ctx = {
  tools: { register: (tool) => { tools.push(tool); return () => {} } },
  provide: (key, value) => { provided.set(key, value) },
  get: (key) => (key === 'webServer' ? ctx.webServer : provided.get(key)),
  inject: (_names, callback) => callback(ctx),
  effect: (fn) => fn(),
  webServer: { host: '127.0.0.1', port: 3080, register: (route) => { routes.push(route); return () => {} } },
}
apply(ctx)
const service = provided.get('svs')

library.writeConfig({ synthProvider: 'mock', enableMockSynth: true })
service.registerSynth((await import('../core/synth/mock.js')).createMockSynth())

const { imported } = service.import(midi, { name: 'contract.mid' })
const song = buildSong({
  id: 'sq_contract',
  title: 'Contract Song',
  source: { sha256: sha, name: 'contract.mid', bytes: midi.byteLength, importer: 'midi' },
  imported,
  candidateId: imported.candidates[0].id,
  transpose: 0,
  phraseGapBeats: 1.5,
}).song
library.putSong(song)

/* ------------------------------------------------------------------- checks */

const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
assert.deepEqual(Object.keys(byName).sort(), ['svs', 'svs_canvas', 'svs_canvas_edit', 'svs_canvas_read', 'svs_melody', 'svs_sing'])
for (const tool of tools) {
  assert.match(tool.name, /^svs(?:_[a-z][a-z0-9]*)*$/, `${tool.name} must live in the svs_* family`)
}
assert.equal(typeof routes[0].auth, 'function', 'DSH 0.3 route auth rule must be declared')
assert.equal(routes[0].auth({ headers: { host: '127.0.0.1:3080' } }), 'anonymous')
assert.equal(routes[0].auth({ headers: { host: 'voice.example' } }), 'required')

/** @param {any} tool @param {unknown} value */
function contract(tool, value) {
  const violations = validateJsonSchemaValue(tool.output.schema, value, '')
  assert.deepEqual(violations, [], `${tool.name} output violates its schema: ${violations.join('; ')}`)
  assert.ok(Array.isArray(tool.output.render({}, value)), `${tool.name} render must return content blocks`)
}

const signal = new AbortController().signal
const { runCli } = await import('../core/cli.js')
const run = async (command, input) => {
  const tokens = String(command).trim().split(/\s+/).filter(Boolean)
  if (tokens[0] === 'edit' || tokens[0] === 'compose' || (tokens[0] === 'lyrics' && tokens[1] === 'update')) {
    return (await runCli(command, input, { service }))
  }
  return byName.svs.execute(input === undefined ? { command } : { command, input }, {})
}
contract(byName.svs, await run('help'))
contract(byName.svs, await run('caps'))
contract(byName.svs, await run('version'))
contract(byName.svs, await run('version --json'))
contract(byName.svs, await run('guide'))
contract(byName.svs, await run('guide compose'))
contract(byName.svs, await run('guide compose --json'))
contract(byName.svs, await run('song list'))
contract(byName.svs, await run('song list --json'))
assert.match((await run('song list')).output, /小星星/)
contract(byName.svs, await run(`song show ${song.id}`))
contract(byName.svs, await run(`song language ${song.id} --json`))
contract(byName.svs, await run(`lyrics show ${song.id} --lines 1 --json`))
contract(byName.svs, await run(`notes show ${song.id} --lines 1`))
contract(byName.svs, await run(`lyrics update ${song.id}`, '# START_UPDATE 1\n啦啦啦啦\n# END_UPDATE'))
assert.match((await run('help')).output, /import learn/)
contract(byName.svs, await run(`import analyze ${sha}`))
contract(byName.svs, await run(`import analyze ${sha} --json`))
contract(byName.svs, await run(`import learn ${sha} ${imported.candidates[0].id} --title "Contract Import" --json`))
contract(byName.svs, await run(`edit ${song.id} --name high --json`, JSON.stringify([{ kind: 'transpose', range: 'all', semitones: 2 }])))
contract(byName.svs, await run('compose --json', JSON.stringify({ title: 'Contract Compose', bpm: 96, lines: [{ notes: 'C4:1 D4:1 E4:2', lyrics: '啦 啦 啦' }] })))
contract(byName.svs, await run('compose --json', JSON.stringify({ title: 'Contract Compose EN', bpm: 96, language: 'en', lines: [{ notes: 'C4:1 D4:1 E4:2', lyrics: 'hel lo la' }, { notes: 'C4:1 D4:1', lyrics: '晚 风', language: 'zh' }] })))
const singLines = song.lines.map((line, index) => ({
  line: index + 1,
  syllables: Array.from({ length: line.last - line.first + 1 }, () => 'la').join(' '),
}))
const submitted = await byName.svs_sing.execute({ songId: song.id, syllableLines: singLines, language: 'zh' }, { signal })
contract(byName.svs_sing, submitted)
contract(byName.svs_sing, await byName.svs_sing.execute({ songId: song.id, syllableLines: singLines }, { signal }))
// Non-integer etaSeconds on a real async pending result: estimateSeconds rounds to 0.1s.
const floatSong = JSON.parse((await run('compose --json', JSON.stringify({ title: 'Contract Float ETA', bpm: 96, lines: [{ notes: 'C4:1 D4:1 E4:2', lyrics: '啦 啦 啦' }] }))).output)
const floatSubmitted = await byName.svs_sing.execute({ songId: floatSong.songId, syllableLines: [{ line: 1, syllables: 'la la la' }] }, { signal })
assert.equal(floatSubmitted.status, 'pending')
assert.ok(!Number.isInteger(floatSubmitted.etaSeconds), `expected fractional etaSeconds, got ${floatSubmitted.etaSeconds}`)
contract(byName.svs_sing, floatSubmitted)
let audioOut = await run(`audio ${submitted.jobId} --mode file --json`)
contract(byName.svs, audioOut)
let audio = JSON.parse(audioOut.output)
for (let i = 0; i < 100 && audio.status === 'pending'; i++) {
  await new Promise((resolve) => setTimeout(resolve, 10))
  audioOut = await run(`audio ${submitted.jobId} --mode file --json`)
  contract(byName.svs, audioOut)
  audio = JSON.parse(audioOut.output)
}
assert.equal(audio.status, 'ready')
await assert.rejects(() => run('audio j_missing_00000000 --json'), /Cached audio missing \[jobId: j_missing_00000000\]/)
contract(byName.svs, await run('usage --json'))
contract(byName.svs, await run('usage'))

// svs_melody output and the generated song's brief validate against their schemas.
const originalFetch = globalThis.fetch
const previousProviders = library.readConfig().providers
globalThis.fetch = async () => Response.json({
  type: 'result',
  melody: {
    score: {
      ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['晚风'],
      notes: [
        { pitch: 60, startTick: 0, durationTicks: 480, bar: 0, beat: 0, sentenceIndex: 0, syllableIndex: 0 },
        { pitch: 62, startTick: 480, durationTicks: 480, bar: 0, beat: 1, sentenceIndex: 0, syllableIndex: 0 },
        { pitch: 64, startTick: 960, durationTicks: 480, bar: 0, beat: 2, sentenceIndex: 0, syllableIndex: 1 },
      ],
    },
    seed: 3, meta: { key: 'C', sections: [{ lineFrom: 0, lineTo: 0, type: 'Verse' }] }, warnings: [],
  },
})
library.writeConfig({ providers: previousProviders.map((p) => p.id === 'dcsynth' ? { ...p, baseUrl: 'https://dcsynth.example.test', token: 'contract-token' } : p) })
let melodyResult
try {
  melodyResult = await byName.svs_melody.execute({ title: 'Contract Melody', lines: ['晚风'], intent: { section: 'verse', vocalRange: [60, 72] }, seed: 3 }, { signal })
} finally {
  globalThis.fetch = originalFetch
  library.writeConfig({ providers: previousProviders })
}
contract(byName.svs_melody, melodyResult)
// Melody generation writes the session canvas, not the song library.
assert.equal('songId' in melodyResult, false)
assert.equal(melodyResult.lineCount, 1)
assert.equal(melodyResult.noteCount, 3)
assert.match(melodyResult.fragmentId, /^fr_/)
assert.match((await byName.svs_canvas_read.execute({}, {})).view, /晚 - 风/)
assert.ok(melodyResult.writtenRange)
// Model svs tool refuses edit/compose/lyrics update.
await assert.rejects(() => byName.svs.execute({ command: 'edit ' + song.id }, {}), /画布/)
await assert.rejects(() => byName.svs.execute({ command: 'compose' }, {}), /画布/)

// svs_canvas contract checks across actions.
const cs = { signal, agent: { id: 'contract-canvas' } }
const beforeCount = library.readLibrary().songs.length
// Fragment target returns the full raw melody for the session without touching a canvas.
let fragmentMelody
const prevFetch1 = globalThis.fetch
globalThis.fetch = async () => Response.json({
  type: 'result',
  melody: {
    score: {
      ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['晚风'],
      notes: [
        { pitch: 60, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
        { pitch: 62, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
        { pitch: 64, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
      ],
    },
    seed: 4, meta: { key: 'C', sections: [{ lineFrom: 0, lineTo: 0, type: 'Verse' }] }, warnings: [],
  },
})
library.writeConfig({ providers: previousProviders.map((p) => p.id === 'dcsynth' ? { ...p, baseUrl: 'https://dcsynth.example.test', token: 'contract-token' } : p) })
try {
  fragmentMelody = await byName.svs_melody.execute({ title: 'Contract Fragment', target: 'fragment', syllableCounts: [2], syllables: ['la li'], intent: { section: 'verse' }, seed: 4 }, cs)
  contract(byName.svs_melody, fragmentMelody)
  assert.equal(fragmentMelody.lyricProxy, true)
  assert.equal(fragmentMelody.lineCount, 1)
  assert.equal(fragmentMelody.noteCount, 3)
  assert.equal(fragmentMelody.notes[0].pinyin, 'la')
  assert.equal(fragmentMelody.notes[1].syllable, '-')
  assert.equal(fragmentMelody.notes[1].pinyin, '-')
  assert.equal(fragmentMelody.notes[2].pinyin, 'li')
  assert.match(fragmentMelody.source, /@0 \[主歌\]/)
  assert.match(byName.svs_melody.output.render({}, fragmentMelody)[0].text, /Contract Fragment/)
  contract(byName.svs_sing, await byName.svs_sing.execute({ fragmentId: fragmentMelody.fragmentId }, cs))
} finally {
  globalThis.fetch = prevFetch1
  library.writeConfig({ providers: previousProviders })
}
// regenerate into contract-canvas session since previous call used default session
const prevFetch2 = globalThis.fetch
globalThis.fetch = async () => Response.json({
  type: 'result',
  melody: {
    score: { ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['晚风'], notes: [
      { pitch: 60, startTick: 0, durationTicks: 480, bar: 0, beat: 0, sentenceIndex: 0, syllableIndex: 0 },
      { pitch: 62, startTick: 480, durationTicks: 480, bar: 0, beat: 1, sentenceIndex: 0, syllableIndex: 0 },
      { pitch: 64, startTick: 960, durationTicks: 480, bar: 0, beat: 2, sentenceIndex: 0, syllableIndex: 1 },
    ] },
    seed: 3, meta: { key: 'C' }, warnings: [],
  },
})
library.writeConfig({ providers: previousProviders.map((p) => p.id === 'dcsynth' ? { ...p, baseUrl: 'https://dcsynth.example.test', token: 'contract-token' } : p) })
try {
  contract(byName.svs_melody, await byName.svs_melody.execute({ title: 'C Melody', lines: ['晚风'] }, cs))
} finally {
  globalThis.fetch = prevFetch2
  library.writeConfig({ providers: previousProviders })
}
assert.equal(library.readLibrary().songs.length, beforeCount)
contract(byName.svs_canvas_read, await byName.svs_canvas_read.execute({}, cs))
contract(byName.svs_canvas_read, await byName.svs_canvas_read.execute({ range: 'p1' }, cs))
contract(byName.svs_canvas_edit, await byName.svs_canvas_edit.execute({
  edits: [{ oldString: '词: 晚 - 风', newString: '词: 月 - 明' }],
}, cs))
contract(byName.svs_canvas_edit, await byName.svs_canvas_edit.execute({
  syllableLines: [{ line: 1, syllables: 'wan feng' }],
}, cs))
contract(byName.svs_sing, await byName.svs_sing.execute({ canvas: true }, cs))
contract(byName.svs_canvas_edit, await byName.svs_canvas_edit.execute({ bpm: 91 }, cs))
contract(byName.svs_canvas, await byName.svs_canvas.execute({ action: 'undo' }, cs))
contract(byName.svs_canvas, await byName.svs_canvas.execute({ action: 'apply', fragmentId: fragmentMelody.fragmentId }, cs))
contract(byName.svs_canvas, await byName.svs_canvas.execute({ action: 'undo' }, cs))
contract(byName.svs_canvas, await byName.svs_canvas.execute({ action: 'load', songId: song.id, range: 'p1' }, cs))
const csSaved = await byName.svs_canvas.execute({ action: 'save' }, cs)
contract(byName.svs_canvas, csSaved)
library.removeSong(csSaved.savedSongId)
// canvas singing (mock provider) validates against svs_sing output schema
library.writeConfig({ synthProvider: 'mock' })
await byName.svs_canvas.execute({ action: 'clear' }, cs)
contract(byName.svs_canvas, await byName.svs_canvas.execute({ action: 'load', songId: song.id }, cs))
const cLines = song.lines.map((l, i) => ({ line: i + 1, syllables: Array.from({ length: l.last - l.first + 1 }, () => 'la').join(' ') }))
contract(byName.svs_sing, await byName.svs_sing.execute({ canvas: true, syllableLines: cLines }, cs))
contract(byName.svs_sing, await byName.svs_sing.execute({ canvas: true }, cs))

// The other branches of the svs_sing union.
for (const shape of [
  { status: 'ready', jobId: 'j_1_abcdef01', title: 'Contract Song', notes: 4, seconds: 2.5, provider: 'mock', url: 'http://127.0.0.1/svs/media/j_1_abcdef01.wav' },
  { status: 'pending', jobId: 'j_1_abcdef01', etaSeconds: 12.3, hint: 'still rendering' },
  { status: 'pending', jobId: 'j_2_abcdef02' },
  { status: 'failed', jobId: 'j_3_abcdef03', error: 'the synth service answered 500' },
]) {
  const violations = validateJsonSchemaValue(byName.svs_sing.output.schema, shape, '')
  assert.deepEqual(violations, [], `svs_sing ${shape.status} shape violates its schema: ${violations.join('; ')}`)
}

// A route round trip, so the panel path is covered too.
const request = {
  method: 'POST', url: '/svs/api/analyze?name=contract.mid', headers: { host: '127.0.0.1:3080' },
  async *[Symbol.asyncIterator]() { yield Buffer.from(midi) },
}
const response = {
  statusCode: 0, headers: {}, body: '',
  writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}) },
  end(payload) { this.body = payload === undefined ? '' : String(payload) },
}
await routes[0].handler(request, response)
assert.equal(response.statusCode, 200)
const analyzed = JSON.parse(response.body)
assert.equal(analyzed.importer, 'midi')
assert.equal(analyzed.candidates.length, 1)

// Library MIDI export: HTTP route bytes and parse round trip.
const exportResponse = {
  statusCode: 0, headers: {}, body: Buffer.alloc(0),
  writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}) },
  end(payload) {
    this.body = payload === undefined ? Buffer.alloc(0)
      : ArrayBuffer.isView(payload) ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
        : Buffer.from(String(payload))
  },
}
await routes[0].handler({ method: 'GET', url: `/svs/api/songs/midi?id=${song.id}`, headers: { host: '127.0.0.1:3080' } }, exportResponse)
assert.equal(exportResponse.statusCode, 200)
assert.equal(exportResponse.headers['content-type'], 'audio/midi')
assert.equal(exportResponse.body.subarray(0, 4).toString('latin1'), 'MThd')
const { parseMidi } = await import('../core/midi.js')
const exportedMidi = parseMidi(new Uint8Array(exportResponse.body))
assert.equal(exportedMidi.tracks[0].channels[0].notes.length, song.notes.length)

// Piano workbench routes: whole-score save with optimistic concurrency, canvas
// listing/read-by-key, the bundled editor asset and segment render validation.
const callRoute = async (method, url, payload) => {
  const raw = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload), 'utf8')
  const req = {
    method, url, headers: { host: '127.0.0.1:3080' },
    ...(raw === undefined ? {} : { async *[Symbol.asyncIterator]() { yield raw } }),
  }
  const res = {
    statusCode: 0, headers: {}, body: Buffer.alloc(0),
    writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}) },
    end(chunk) {
      this.body = chunk === undefined ? Buffer.alloc(0)
        : Buffer.isBuffer(chunk) ? chunk
          : ArrayBuffer.isView(chunk) ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk))
    },
  }
  await routes[0].handler(req, res)
  const json = () => {
    try { return JSON.parse(res.body.toString('utf8')) } catch { return null }
  }
  return { status: res.statusCode, headers: res.headers, bytes: res.body, json }
}

const capsResponse = await callRoute('GET', '/svs/api/capabilities')
assert.equal(capsResponse.status, 200)
assert.equal(capsResponse.json().songEditor.scoreEditor, true)
assert.equal(capsResponse.json().songEditor.canvases, true)
assert.equal(capsResponse.json().songEditor.segmentRender, true)

const beforeSave = await callRoute('GET', `/svs/api/songs?id=${song.id}`)
assert.equal(beforeSave.status, 200)
const beforeSong = beforeSave.json().song
assert.equal(beforeSong.score.version, 2)
const savedScore = await callRoute('PUT', `/svs/api/songs/score?id=${song.id}`, {
  score: beforeSong.score, expectedUpdatedAt: beforeSong.updatedAt, title: 'Contract Score Edit', language: 'zh',
})
assert.equal(savedScore.status, 200)
assert.equal(savedScore.json().song.title, 'Contract Score Edit')
assert.notEqual(savedScore.json().song.updatedAt, beforeSong.updatedAt)
const staleScore = await callRoute('PUT', `/svs/api/songs/score?id=${song.id}`, {
  score: beforeSong.score, expectedUpdatedAt: beforeSong.updatedAt,
})
assert.equal(staleScore.status, 409)
assert.equal(staleScore.json().code, 'conflict')
assert.equal(staleScore.json().currentUpdatedAt, savedScore.json().song.updatedAt)
const afterConflict = await callRoute('GET', `/svs/api/songs?id=${song.id}`)
assert.equal(afterConflict.json().song.title, 'Contract Score Edit', 'a conflicted save must not overwrite disk')
const missingExpected = await callRoute('PUT', `/svs/api/songs/score?id=${song.id}`, { score: beforeSong.score })
assert.equal(missingExpected.status, 400)
assert.equal(missingExpected.json().code, 'invalid')

const canvasesResponse = await callRoute('GET', '/svs/api/canvases')
assert.equal(canvasesResponse.status, 200)
assert.ok(Array.isArray(canvasesResponse.json().canvases))
const missingCanvas = await callRoute('GET', '/svs/api/canvases?key=no_such_canvas')
assert.equal(missingCanvas.status, 404)
const invalidCanvasSave = await callRoute('PUT', '/svs/api/canvases?key=no_such_canvas', { score: beforeSong.score })
assert.equal(invalidCanvasSave.status, 400)
assert.equal(invalidCanvasSave.json().code, 'invalid')
const unknownCanvasSave = await callRoute('PUT', '/svs/api/canvases?key=no_such_canvas', {
  score: beforeSong.score, expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
})
assert.equal(unknownCanvasSave.status, 404)
assert.equal(unknownCanvasSave.json().code, 'not-found')

const editorAsset = await callRoute('GET', '/svs/web/score-editor.js')
assert.equal(editorAsset.status, 200)
assert.equal(editorAsset.headers['content-type'], 'text/javascript; charset=utf-8')
assert.ok(editorAsset.bytes.byteLength > 1000, 'score-editor.js bundle must be served')
const unknownAsset = await callRoute('GET', '/svs/web/other.js')
assert.equal(unknownAsset.status, 404)
const invalidRender = await callRoute('POST', '/svs/api/editor/render', {})
assert.equal(invalidRender.status, 400)
assert.equal(invalidRender.json().code, 'invalid')

console.log(`contract ok: ${tools.length} tools, ${analyzed.candidates.length} candidate row(s)`)
rmSync(home, { recursive: true, force: true })