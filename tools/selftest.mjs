/**
 * Self-test for the core, the job contract and the dsh adapter.
 *
 * Builds a synthetic MIDI file, then exercises: the contracts and their
 * validators, the `svs` service registries, the MIDI importer, score building
 * and edits, the on-disk library, the render jobs (pending, reuse, announce,
 * collect, failure, disposal), the model-facing tools, the `/svs/api` routes,
 * the neutral-to-DSH schema translation, and — the point of the whole refactor —
 * that a base can embed the core through `createSvs()` and `invoke()` without
 * importing a single dsh package.
 *
 * Run: node tools/selftest.mjs
 *
 * The Host half imports `@deepseek-ai/dsh-tools`, which only resolves inside a
 * dsh installation, so this script installs a throwaway shim for the run and
 * removes it afterwards.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createDcsynthSynth, encodeWav } from '../core/synth/dcsynth.js'
import { probeConnectionUsage } from '../core/usage.js'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const shimDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-tools')
const realTools = join(shimDir, 'lib', 'index.js')

/* ------------------------------------------------------------ MIDI builder */

const u16 = (n) => [n >> 8 & 0xff, n & 0xff]
const u32 = (n) => [n >>> 24 & 0xff, n >>> 16 & 0xff, n >>> 8 & 0xff, n & 0xff]
const ascii = (text) => [...Buffer.from(text, 'utf8')]

const vlq = (value) => {
  const out = [value & 0x7f]
  let rest = value >> 7
  while (rest > 0) { out.unshift((rest & 0x7f) | 0x80); rest >>= 7 }
  return out
}
const meta = (type, data) => [0xff, type, ...vlq(data.length), ...data]
const chunk = (id, data) => [...ascii(id), ...u32(data.length), ...data]

function track(events) {
  const sorted = events.slice().sort((a, b) => a.tick - b.tick)
  const body = []
  let last = 0
  for (const event of sorted) {
    body.push(...vlq(event.tick - last), ...event.bytes)
    last = event.tick
  }
  body.push(...vlq(0), ...meta(0x2f, []))
  return chunk('MTrk', body)
}

function melodyTrack(name, channel, program, notes, ppq) {
  const events = [
    { tick: 0, bytes: meta(0x03, ascii(name)) },
    { tick: 0, bytes: [0xc0 | channel, program] },
  ]
  for (const note of notes) {
    const on = Math.round(note.beat * ppq)
    const off = Math.round((note.beat + note.dur) * ppq)
    if (note.lyric !== undefined) events.push({ tick: on, bytes: meta(0x05, ascii(note.lyric)) })
    events.push({ tick: on, bytes: [0x90 | channel, note.pitch, 96] })
    events.push({ tick: off, bytes: [0x80 | channel, note.pitch, 0] })
  }
  return track(events)
}

function chordTrack(name, channel, program, chords, ppq) {
  const events = [
    { tick: 0, bytes: meta(0x03, ascii(name)) },
    { tick: 0, bytes: [0xc0 | channel, program] },
  ]
  for (const chord of chords) {
    const on = Math.round(chord.beat * ppq)
    const off = Math.round((chord.beat + chord.dur) * ppq)
    for (const pitch of chord.pitches) {
      events.push({ tick: on, bytes: [0x90 | channel, pitch, 80] })
      events.push({ tick: off, bytes: [0x80 | channel, pitch, 0] })
    }
  }
  return track(events)
}

const PPQ = 480

/** Valid baseline for `svs_melody`; each negative test overrides only the field under test. */
function validMelodyArgs(overrides = {}) {
  return { title: '测试旋律', lines: ['晚风'], syllables: ['wan feng'], ...overrides }
}

const vocalNotes = [
  { beat: 0, pitch: 60, dur: 1, lyric: '晚' },
  { beat: 1, pitch: 62, dur: 1, lyric: '风' },
  { beat: 2, pitch: 64, dur: 1, lyric: '穿' },
  { beat: 3, pitch: 65, dur: 1, lyric: '过' },
  { beat: 4, pitch: 67, dur: 1, lyric: '旧' },
  { beat: 5, pitch: 65, dur: 1, lyric: '站' },
  { beat: 6, pitch: 64, dur: 1, lyric: '台' },
  { beat: 7, pitch: 62, dur: 1, lyric: '啊' },
  { beat: 10, pitch: 60, dur: 1 },
  { beat: 11, pitch: 64, dur: 1 },
  { beat: 12, pitch: 67, dur: 1 },
  { beat: 13, pitch: 64, dur: 1 },
]
const chords = Array.from({ length: 14 }, (_, index) => ({ beat: index, pitches: [48, 55, 64, 72], dur: 1 }))

const midi = Uint8Array.from([
  ...chunk('MThd', [...u16(1), ...u16(3), ...u16(PPQ)]),
  ...track([
    { tick: 0, bytes: meta(0x03, ascii('tempo')) },
    { tick: 0, bytes: meta(0x51, [0x07, 0xa1, 0x20]) },
    { tick: 0, bytes: meta(0x58, [4, 2, 24, 8]) },
  ]),
  ...melodyTrack('Vocal', 0, 53, vocalNotes, PPQ),
  ...chordTrack('Piano', 1, 0, chords, PPQ),
])

// The same score at 54 BPM (1_111_111 µs per quarter): the tempo event sits on
// tick 0, which is exactly where a seeded 120 BPM default used to shadow it.
const SLOW_MIDI = Uint8Array.from([
  ...chunk('MThd', [...u16(1), ...u16(3), ...u16(PPQ)]),
  ...track([
    { tick: 0, bytes: meta(0x03, ascii('tempo')) },
    { tick: 0, bytes: meta(0x51, [0x10, 0xf4, 0x47]) },
    { tick: 0, bytes: meta(0x58, [4, 2, 24, 8]) },
  ]),
  ...melodyTrack('Vocal', 0, 53, vocalNotes, PPQ),
  ...chordTrack('Piano', 1, 0, chords, PPQ),
])

/* --------------------------------------------------------------- test setup */

const tempHome = mkdtempSync(join(tmpdir(), 'dclilt-selftest-'))
process.env.DSH_HOME = tempHome

// A real `@deepseek-ai/dsh-tools` (a junction to a checkout, or the installed
// package) is used as-is. Writing the stub over it would corrupt that package,
// so the shim is only installed when the dependency is genuinely absent.
const usingRealTools = existsSync(realTools)
let installedShim = false

const cleanup = () => {
  if (installedShim) rmSync(shimDir, { recursive: true, force: true })
  rmSync(tempHome, { recursive: true, force: true })
}

// The shim mirrors the real `defineTool` output shape: the property map the
// host passes in becomes a JSON Schema object rooted at `type: "object"`, with
// per-property `required: true` flags folded into a top-level `required` array.
const shimIndex = `export function defineTool(definition) {
  const properties = {}
  const required = []
  for (const [name, node] of Object.entries(definition.parameters ?? {})) {
    if (node !== null && typeof node === 'object' && node.required === true) {
      const { required: _required, ...rest } = node
      properties[name] = rest
      required.push(name)
    } else {
      properties[name] = node
    }
  }
  return {
    ...definition,
    parameters: { type: 'object', properties, ...(required.length === 0 ? {} : { required }) },
    async execute(...args) { return definition.execute(...args) },
  }
}
`

if (!usingRealTools) {
  mkdirSync(shimDir, { recursive: true })
  writeFileSync(join(shimDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-tools', type: 'module', main: 'index.js' }))
  writeFileSync(join(shimDir, 'index.js'), shimIndex)
  installedShim = true
}

const vocalNotesOf = (scoreDoc) => scoreDoc.tracks.find((track) => track.kind === 'vocal').notes

let failures = 0
async function check(label, body) {
  try {
    await body()
    console.log(`  ok   ${label}`)
  } catch (error) {
    failures++
    console.log(`  FAIL ${label}\n       ${error.message}`)
  }
}

try {
  const contracts = await import('../core/contracts.js')
  const { SvsService } = await import('../core/service.js')
  const { midiImporter } = await import('../core/import/midi-importer.js')
  const score = await import('../core/score.js')
  const languages = await import('../core/languages.js')
  const library = await import('../core/library.js')
  const annotations = await import('../core/annotations.js')
  const { createMockSynth } = await import('../core/synth/mock.js')

  console.log('\ncontracts')
  await check('rejects an importer without a sniff', () => {
    assert.throws(() => contracts.assertImporter({ id: 'x', label: 'x', extensions: ['.x'], import() {} }), /sniff must be a function/)
  })
  await check('rejects an operation with a bad kind', () => {
    assert.throws(() => contracts.assertOperation({ kind: 'Not valid', summary: 's', fields: [], apply() {} }), /lowerCamelCase/)
  })
  await check('rejects a synth without synthesize', () => {
    assert.throws(() => contracts.assertSynth({ id: 'x', label: 'x' }), /synthesize must be a function/)
  })
  await check('rejects an import with no candidates', () => {
    assert.throws(() => contracts.assertImported({ format: 'x', meta: {}, candidates: [], materialize() {} }, 'x'), /at least one candidate/)
  })
  await check('rejects notes with a non-positive duration', () => {
    assert.throws(() => contracts.assertNotes([{ midi: 60, pitch: 'C4', start: 0, dur: 0 }], 'x'), /positive beat count/)
  })

  console.log('\nservice registries')
  const service = new SvsService()
  service.registerImporter(midiImporter)
  await check('registers an importer and detects it', () => {
    assert.equal(service.importers.ids().join(), 'midi')
    assert.equal(service.detectImporter(midi).id, 'midi')
  })
  await check('rejects a duplicate id', () => {
    assert.throws(() => service.registerImporter(midiImporter), /already registered/)
  })
  await check('rejects bytes no importer claims', () => {
    assert.throws(() => service.detectImporter(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])), /no registered importer/)
  })
  await check('disposal removes only its own entry', () => {
    const dispose = service.registerImporter({ ...midiImporter, id: 'alt' })
    assert.equal(service.importers.size(), 2)
    dispose()
    assert.equal(service.importers.ids().join(), 'midi')
  })

  console.log('\nmidi importer')
  const { importer, imported } = service.import(midi, { name: 'test.mid' })
  await check('reports one candidate per non-empty line', () => {
    assert.equal(importer.id, 'midi')
    assert.equal(imported.candidates.length, 2)
    assert.deepEqual(imported.candidates.map((candidate) => candidate.id), ['t1c0', 't2c1'])
  })
  await check('measures the vocal line as monophonic', () => {
    const vocal = imported.candidates[0]
    assert.equal(vocal.notes, 12)
    assert.equal(vocal.lyrics, 8)
    assert.ok(vocal.monophonicRatio > 0.99, `got ${vocal.monophonicRatio}`)
    assert.equal(vocal.low, 'C4')
  })
  await check('measures the chordal line as polyphonic', () => {
    const piano = imported.candidates[1]
    assert.equal(piano.monophonicRatio, 0)
    assert.equal(piano.notes, 56)
  })
  await check('reports note length, span and opening pitches per line', () => {
    const vocal = imported.candidates[0]
    assert.equal(vocal.meanBeats, 1)
    assert.equal(vocal.startBeat, 0)
    assert.equal(vocal.endBeat, 14)
    assert.equal(vocal.preview, 'C4 D4 E4 F4 G4 F4 E4 D4 …')
    assert.equal(vocal.medianPitch, 'E4')
    assert.equal(vocal.chordShare, 0)
    assert.equal(vocal.maxPolyphony, 1)
    assert.equal(vocal.longestGapBeats, 2)
    assert.equal(vocal.melodicName, true)
    assert.equal(vocal.percussion, false)
    assert.equal(vocal.lyrics, 8)
    assert.equal(vocal.lyricSample, '晚风穿过旧站台啊')
    assert.equal(vocal.program, 53)
    assert.equal(vocal.programName, 'Voice Oohs')
    assert.equal(vocal.rangeWarning, undefined)
    const piano = imported.candidates[1]
    assert.equal(piano.startBeat, 0)
    assert.equal(piano.endBeat, 14)
    assert.ok(piano.preview.length > 0)
    assert.equal(piano.chordShare, 1)
    assert.equal(piano.maxPolyphony, 4)
    assert.equal(piano.longestGapBeats, 0)
    assert.equal(piano.melodicName, false)
    assert.equal(piano.medianPitch, 'C4')
    assert.equal(piano.programName, 'Acoustic Grand Piano')
  })
  await check('counts lyric meta events separately from text meta events', () => {
    const textMidi = Uint8Array.from([
      ...chunk('MThd', [...u16(0), ...u16(1), ...u16(PPQ)]),
      ...track([
        { tick: 0, bytes: meta(0x03, ascii('Lead')) },
        { tick: 0, bytes: [0xc0, 73] },
        { tick: 0, bytes: meta(0x01, ascii('copyright notice')) },
        { tick: 0, bytes: meta(0x05, ascii('啦')) },
        { tick: 0, bytes: [0x90, 60, 96] },
        { tick: PPQ, bytes: [0x80, 60, 0] },
      ]),
    ])
    const parsed = service.import(textMidi, { name: 'text.mid' }).imported
    assert.equal(parsed.candidates[0].lyrics, 1)
    assert.equal(parsed.candidates[0].lyricSample, '啦')
    assert.equal(parsed.candidates[0].melodicName, true)
    assert.equal(parsed.candidates[0].programName, 'Flute')
    const { notes } = parsed.materialize('t0c0')
    assert.equal(notes[0].syllable, '啦')
  })
  await check('materializes notes with syllables', () => {
    const { notes } = imported.materialize('t1c0')
    assert.equal(notes.length, 12)
    assert.equal(notes[0].pitch, 'C4')
    assert.equal(notes[0].syllable, '晚')
    assert.equal(notes[8].syllable, undefined)
  })
  await check('materialize honors transposition', () => {
    const { notes } = imported.materialize('t1c0', { transpose: -2 })
    assert.equal(notes[0].pitch, 'A#3')
  })
  await check('materialize rejects an unknown line', () => {
    assert.throws(() => imported.materialize('t9c9'), /candidate id|no line/)
  })
  await check('reads the tempo written at tick 0 instead of a 120 BPM default', () => {
    const slow = service.import(SLOW_MIDI, { name: 'slow.mid' }).imported
    assert.equal(slow.meta.bpm, 54)
    const { notes } = slow.materialize('t1c0')
    assert.equal(notes.length, 12)
  })

  console.log('\nsong building')
  const built = score.buildSong({
    id: 'sq_test',
    title: 'Test Song',
    source: { sha256: 'a'.repeat(64), name: 'test.mid', bytes: midi.byteLength, importer: 'midi' },
    imported,
    candidateId: 't1c0',
    transpose: 0,
    phraseGapBeats: 1.5,
  })
  const song = built.song
  // One token per note: singing takes an explicit pinyin syllable sequence.
  const syllablesOf = (count) => Array.from({ length: count }, () => 'la').join(' ')
  // One entry per line, which is how svs_sing takes lyrics.
  const lineEntries = (phrases = song.lines) => phrases.map((phrase, index) => ({ line: index + 1, syllables: syllablesOf(phrase.last - phrase.first + 1) }))
  const entriesFor = (range, phrases = song.lines) => {
    const resolved = score.resolveRange(range, phrases)
    return lineEntries(phrases).filter((entry) => entry.line >= resolved.from && entry.line <= resolved.to)
  }
  await check('keeps the chosen line and format', () => {
    assert.equal(song.candidate.id, 't1c0')
    assert.equal(song.source.format, 'midi')
    assert.equal(song.bpm, 120)
  })
  await check('segments lines at the 3-beat gap', () => {
    assert.equal(song.lines.length, 2)
    assert.equal(song.lines[0].lyric, '晚风穿过旧站台啊')
    assert.equal(song.lines[1].notes, 4)
    assert.equal(song.lines[1].lyric, '呐呐呐呐')
    assert.equal(song.segmentation.mode, 'gap')
  })
  await check('fills missing imported lyrics with the default syllable', () => {
    assert.equal(song.notes[0].syllable, '晚')
    assert.equal(song.notes[8].syllable, '呐')
    assert.equal(vocalNotesOf(song.score)[8].lyric, '呐')
  })
  await check('language helpers normalize codes, split by language and pick default lyrics', () => {
    assert.equal(languages.DEFAULT_LANGUAGE, 'zh')
    assert.equal(languages.normalizeLanguage(' EN '), 'en')
    assert.equal(languages.parseLanguageCode('zh'), 'zh')
    assert.equal(languages.parseLanguageCode('', { optional: true }), '')
    assert.throws(() => languages.parseLanguageCode(''), /language code/)
    assert.throws(() => languages.parseLanguageCode('123'), /not a language code/)
    assert.throws(() => languages.parseLanguageCode('x'.repeat(25)), /not a language code/)
    assert.equal(languages.defaultLyricFor('zh'), '呐')
    assert.equal(languages.defaultLyricFor('en'), 'la')
    assert.equal(languages.defaultLyricFor('ja'), 'la')
    assert.deepEqual(languages.splitSyllables('晚 风 hello', 'zh'), ['晚', '风', 'hello'])
    assert.deepEqual(languages.splitSyllables('晚风 hello', 'zh'), ['晚', '风', 'hello'])
    assert.deepEqual(languages.splitSyllables('晚风 hello', 'en'), ['晚风', 'hello'])
  })
  await check('buildSong stores the song language and uses it for default lyrics', () => {
    const source = { sha256: 'e'.repeat(64), name: 'test.mid', bytes: midi.byteLength, importer: 'midi' }
    assert.equal(song.language, 'zh')
    const en = score.buildSong({ id: 'sq_lang_en', title: 'English', source, imported, candidateId: 't1c0', language: 'EN' }).song
    assert.equal(en.language, 'en')
    assert.equal(en.notes[0].syllable, '晚')
    assert.equal(en.notes[8].syllable, 'la')
    assert.equal(vocalNotesOf(en.score)[8].lyric, 'la')
    assert.throws(() => score.buildSong({ id: 'sq_bad_lang', title: 'Bad', source, imported, candidateId: 't1c0', language: 'bad code' }), /language/)
  })

  console.log('\nmidi exporter')
  const { midiFileName, songMidi } = await import('../core/export/midi-exporter.js')
  await check('exports a song as a MIDI file its importer reads back', () => {
    const bytes = songMidi(song)
    assert.equal(Buffer.from(bytes.subarray(0, 4)).toString('latin1'), 'MThd')
    const { imported: reopened } = service.import(bytes, { name: 'export.mid' })
    assert.equal(reopened.meta.bpm, 120)
    assert.equal(reopened.candidates.length, 1)
    const candidate = reopened.candidates[0]
    assert.equal(candidate.notes, 12)
    assert.equal(candidate.lyrics, 12)
    assert.equal(candidate.name, 'Test Song')
    const { notes } = reopened.materialize(candidate.id)
    assert.deepEqual(notes.map((note) => note.pitch), song.notes.map((note) => note.pitch))
    assert.deepEqual(notes.map((note) => note.start), song.notes.map((note) => note.start))
    assert.deepEqual(notes.map((note) => note.dur), song.notes.map((note) => note.dur))
    assert.deepEqual(notes.map((note) => note.syllable), song.notes.map((note) => note.syllable))
  })
  await check('names an exported file safely from the title', () => {
    assert.equal(midiFileName('晚风 / 星辰'), '晚风 星辰.mid')
    assert.equal(midiFileName('  '), 'song.mid')
  })

  console.log('\ndspx adapter & importer')
  const { zstdCompressSync } = await import('node:zlib')
  const { dspxAdapter, parseDspx, writeDspx, dspxToDoc, dspxFileName, DSPX_TPQN } = await import('../core/dspx/index.js')
  const { dspxImporter } = await import('../core/import/dspx-importer.js')
  const { assertImportableDoc } = await import('@yungui/omni-score')

  const dspxNote = (pos, length, keyNum, lyric, extra = {}) => ({
    centShift: 0,
    keyNum,
    length,
    lyric,
    pos,
    language: '',
    phonemes: { edited: [], original: [] },
    pronunciation: { edited: '', original: '' },
    vibrato: { amp: 0, end: 0, freq: 0, offset: 0, phase: 0, points: { amp: [], freq: [] }, start: 0 },
    workspace: {},
    ...extra,
  })
  const dspxFixture = () => ({
    version: '1.0.0',
    $schema: 'https://dspx.diffscope.org/schema/1.0.0/dspx.schema.json',
    content: {
      global: { author: 'tester', centShift: 0, editorId: 'org.diffscope.diffscope', editorName: 'DiffScope', name: '混合工程' },
      master: { control: { gain: 0, mute: false, pan: 0 } },
      timeline: {
        tempos: [{ pos: 0, value: 120 }, { pos: 4800, value: 60 }],
        timeSignatures: [{ index: 0, numerator: 4, denominator: 4 }, { index: 2, numerator: 3, denominator: 4 }],
        labels: [],
      },
      tracks: [
        {
          name: '主旋律',
          control: { gain: 0, mute: false, pan: 0, solo: false },
          workspace: {},
          clips: [
            {
              type: 'singing',
              name: '片段A',
              control: { gain: 0, mute: false, pan: 0 },
              // Visible project window = [960, 4320), all inside the constant 120 BPM region.
              time: { pos: 960, clipStart: 480, clipLen: 3360, length: 10000 },
              params: {},
              sources: null,
              workspace: { diffscope: { defaultLanguage: 'zh' } },
              notes: [
                dspxNote(0, 240, 62, '裁'), // content [0,240) -> project [480,720), before visible window
                dspxNote(240, 480, 60, '你'), // project [720,1200) -> visible [960,1200), len 240
                dspxNote(720, 480, 62, '-'), // project [1200,1680)
                dspxNote(750, 200, 64, '叠'), // overlaps previous note -> dropped
                dspxNote(1200, 480, 64, ''), // empty lyric -> rest gap
                dspxNote(1680, 480, 64, '停', { pronunciation: { edited: 'SP', original: '' } }), // SP -> rest gap
                dspxNote(2160, 480, 67, '+'), // multi-syllable continuation -> '你'
                dspxNote(2640, 480, 65, 'Hello', { language: 'eng' }), // note-level language override
                dspxNote(5280, 480, 72, '尾裁'), // outside right edge
              ],
            },
            {
              type: 'singing',
              name: '变速片段',
              control: { gain: 0, mute: false, pan: 0 },
              time: { pos: 4800, clipStart: 0, clipLen: 1920, length: 1920 },
              params: {},
              sources: { category: 'diffsinger', singers: [{ type: 'single', id: 'voice-a', extra: {}, workspace: {} }], mix: [] },
              workspace: { diffscope: { defaultLanguage: 'eng' } },
              notes: [dspxNote(0, 480, 67, '猫'), dspxNote(480, 480, 69, '喵')],
            },
          ],
        },
        {
          name: '伴奏',
          control: { gain: 0, mute: false, pan: 0, solo: false },
          workspace: {},
          clips: [
            { type: 'audio', name: '音频', path: 'a.wav' },
            {
              type: 'singing',
              name: '无限内容',
              control: { gain: 0, mute: false, pan: 0 },
              time: { pos: 10000, clipStart: 0, clipLen: 960, length: 0 },
              params: {},
              sources: null,
              workspace: {},
              notes: [dspxNote(0, 480, 60, '前'), dspxNote(1440, 480, 64, '超界')], // second note beyond clipLen 960
            },
            {
              type: 'singing',
              name: '零可见长度',
              control: { gain: 0, mute: false, pan: 0 },
              time: { pos: 12000, clipStart: 0, clipLen: 0, length: 4800 },
              params: {},
              sources: null,
              workspace: {},
              notes: [dspxNote(0, 480, 60, '空')],
            },
          ],
        },
      ],
    },
  })

  const dspxPlain = new TextEncoder().encode(JSON.stringify(dspxFixture()))
  const dspxZstd = new Uint8Array(zstdCompressSync(dspxPlain))

  await check('sniffs DSPX 1.0.0 in both plain JSON and zstd, ignoring .osr and MIDI', () => {
    assert.equal(dspxAdapter.sniff(dspxPlain), true)
    assert.equal(dspxAdapter.sniff(dspxZstd), true)
    assert.equal(dspxAdapter.sniff(new TextEncoder().encode(JSON.stringify({ version: 2, tracks: [] }))), false)
    assert.equal(dspxAdapter.sniff(midi), false)
  })

  let dspxParsed
  await check('groups candidates per vocal track, merges clips on timeline with trim/overlap/rest rules', () => {
    dspxParsed = parseDspx(dspxZstd)
    assert.equal(dspxParsed.compressed, true)
    assert.deepEqual(dspxParsed.candidates.map((c) => c.id), ['t0', 't1'])
    assert.equal(dspxParsed.candidates[0].label, '主旋律 · voice-a')
    assert.equal(dspxParsed.candidates[0].lyricCount, 5)
    assert.ok(dspxParsed.candidates[0].detail.includes('2 个片段'))
    const e0 = dspxParsed.entries[0]
    assert.equal(e0.clipCount, 2)
    assert.deepEqual(e0.notes.map((n) => [n.start, n.length, n.midi, n.lyric]), [
      [960, 240, 60, '你'], // visible window starts at project tick 960; stays at its timeline position
      [1200, 480, 62, '-'],
      [2640, 480, 67, '你'], // '+' inherited previous normal lyric; real rest gap before it
      [3120, 480, 65, 'Hello'],
      [4800, 960, 67, '猫'], // second clip on the same track follows in place, not concatenated or zeroed
      [5760, 960, 69, '喵'],
    ])
    assert.equal(e0.notes[1].groupId, e0.notes[0].groupId)
    assert.notEqual(e0.notes[2].groupId, e0.notes[0].groupId)
    assert.equal(e0.notes[3].language, 'en')
    assert.equal(e0.notes[4].language, 'en')
    assert.ok(e0.notes[0].language === undefined)
    assert.ok(e0.warnings.some((w) => w.includes('重叠') && w.includes('1 个')))
    assert.ok(e0.warnings.some((w) => w.includes('+')))
  })

  await check('maps tempo changes by real seconds, measure-index time signatures and length=0 content', () => {
    const e0 = dspxParsed.entries[0]
    // At 60 BPM (project tick 4800+) each 480-tick quarter lasts 1s -> 960 ticks at 120 BPM.
    assert.deepEqual(e0.notes.slice(4).map((n) => [n.start, n.length]), [[4800, 960], [5760, 960]])
    assert.equal(e0.language, 'zh')
    assert.deepEqual(e0.meter, [4, 4])
    const e1 = dspxParsed.entries[1]
    assert.equal(e1.id, 't1')
    assert.deepEqual(e1.notes.map((n) => [n.start, n.length, n.lyric]), [[15200, 960, '前']]) // 1s at 60 BPM -> 960 main-tempo ticks
    assert.deepEqual(e1.meter, [3, 4])
    assert.equal(dspxParsed.meter[0], 4)
    assert.equal(dspxParsed.durationSec, 16.8)
    assert.ok(dspxParsed.warnings.some((w) => w.includes('变速')))
    assert.ok(dspxParsed.warnings.some((w) => w.includes('非 singing')))
  })

  await check('dspxToDoc builds an importable StudioDoc with track and note language', () => {
    const doc = dspxToDoc(dspxParsed, { candidateIds: ['t0'] })
    assert.equal(doc.version, 2)
    assert.equal(doc.ticksPerBeat, 480)
    assert.equal(doc.tracks.length, 1)
    assert.equal(doc.tracks[0].name, '主旋律')
    assert.equal(doc.tracks[0].language, 'zh')
    assert.deepEqual(doc.meter, [4, 4])
    assertImportableDoc(doc)
    // Melisma tail becomes omni-score canonical non-carrier (`lyric: ''`, shared groupId).
    assert.equal(doc.tracks[0].notes[0].lyric, '你')
    assert.equal(doc.tracks[0].notes[1].lyric, '')
    assert.equal(doc.tracks[0].notes[1].groupId, doc.tracks[0].notes[0].groupId)
    assert.throws(() => dspxToDoc(dspxParsed, { candidateIds: ['nope'] }), /不存在/)
    // Selecting multiple source tracks yields one vocal track per source at real positions, ids/groups unique.
    const multi = dspxToDoc(dspxParsed, { candidateIds: ['t0', 't1'] })
    assert.equal(multi.tracks.length, 2)
    const allNotes = multi.tracks.flatMap((t) => t.notes)
    assert.equal(new Set(allNotes.map((n) => n.id)).size, allNotes.length)
    const g0 = new Set(multi.tracks[0].notes.map((n) => n.groupId))
    assert.ok(multi.tracks[1].notes.every((n) => !g0.has(n.groupId)), 'groupIds must not collide across tracks')
    assert.equal(multi.tracks[1].notes[0].start, 15200)
  })

  await check('writeDspx round-trips plain JSON and injected zstd compression', () => {
    const doc = dspxToDoc(dspxParsed, { candidateIds: ['t0'] })
    const plainBytes = writeDspx(doc, { compress: false, singerId: 'voice-x' })
    const zstdBytes = writeDspx(doc, { compress: true, zstdCompress: (u8) => new Uint8Array(zstdCompressSync(u8)), singerId: 'voice-x' })
    assert.equal(dspxAdapter.sniff(zstdBytes), true)
    assert.throws(() => writeDspx(doc, { compress: true }), /压缩器/)
    const backPlain = parseDspx(plainBytes)
    const backZstd = parseDspx(zstdBytes)
    for (const back of [backPlain, backZstd]) {
      assert.deepEqual(
        back.entries[0].notes.map((n) => [n.start, n.length, n.midi, n.lyric]),
        doc.tracks[0].notes.map((n) => [n.start, n.length, n.midi, n.lyric === '' ? '-' : n.lyric]),
      )
    }
    assert.equal(dspxFileName('晚风 / 星辰'), '晚风 星辰.dspx')
  })

  await check('manual note length edits survive commit and DSPX export for melisma groups', async () => {
    const { resizeNote } = await import('@yungui/omni-score')
    const { transformCommitDoc, prepareEditorDoc } = await import('../web/editor-src/doc-model.js')
    const initial = prepareEditorDoc(dspxToDoc(dspxParsed, { candidateIds: ['t0'] }), { title: 't', language: 'zh' })
    // Carrier originally [960, 1200), tail [1200, 1680) with lyric: '' in same group.
    const shortened = transformCommitDoc(initial, resizeNote(initial, initial.tracks[0].notes[0].id, 1080))
    assert.equal(shortened.tracks[0].notes[0].length, 120, 'shortening carrier to open a gap must not be reverted')
    const lengthened = transformCommitDoc(shortened, resizeNote(shortened, shortened.tracks[0].notes[0].id, 1360))
    assert.equal(lengthened.tracks[0].notes[0].length, 400, 'lengthening carrier past tail onset must not be clipped')
    const tailResized = transformCommitDoc(lengthened, resizeNote(lengthened, lengthened.tracks[0].notes[1].id, 1860))
    assert.equal(tailResized.tracks[0].notes[1].length, 1860 - tailResized.tracks[0].notes[1].start)

    const json = JSON.parse(new TextDecoder().decode(writeDspx(tailResized)))
    const outNotes = json.content.tracks[0].clips[0].notes
    assert.equal(outNotes.length, 6, 'canonical lyric:"" melisma tail is exported, not dropped')
    assert.deepEqual(outNotes.map((n) => [n.pos, n.length, n.lyric]), [
      [960, 240, '你'],
      [1200, 660, '-'],
      [2640, 480, '你'],
      [3120, 480, 'Hello'],
      [4800, 960, '猫'],
      [5760, 960, '喵'],
    ], 'exported slurs clip overlap at the next onset without dropping members')
    const roundTrip = parseDspx(writeDspx(tailResized))
    assert.deepEqual(roundTrip.entries[0].notes.map((n) => [n.start, n.length, n.lyric]), [
      [960, 240, '你'],
      [1200, 660, '-'],
      [2640, 480, '你'],
      [3120, 480, 'Hello'],
      [4800, 960, '猫'],
      [5760, 960, '喵'],
    ], 're-importing an overlapping-duration export keeps every slur note')
  })

  await check('import analyze accepts any file extension and reports format errors from parsers', async () => {
    const { runCli } = await import('../core/cli.js')
    const cliService = new SvsService()
    cliService.registerImporter(dspxImporter)
    const oddPath = join(tempHome, 'chat-upload.unknown-ext')
    writeFileSync(oddPath, dspxPlain)
    const analyzed = JSON.parse((await runCli(`import analyze "${oddPath}" --json`, undefined, { service: cliService })).output)
    assert.equal(analyzed.importer, 'dspx')
    assert.equal(analyzed.candidates.length, 2)

    const garbagePath = join(tempHome, 'notes.txt')
    writeFileSync(garbagePath, 'plain text, definitely not a score')
    await assert.rejects(runCli(`import analyze "${garbagePath}"`, undefined, { service: cliService }), /no registered importer/)
    const emptyMid = join(tempHome, 'empty.mid')
    writeFileSync(emptyMid, '')
    await assert.rejects(runCli(`import analyze "${emptyMid}"`, undefined, { service: cliService }), /no registered importer/)
  })

  await check('import analyze downloads http(s) URLs with size cap, redirects and fname filename', async () => {
    const { runCli } = await import('../core/cli.js')
    const { createServer } = await import('node:http')
    const { readConfig } = await import('../core/library.js')
    const cliService = new SvsService()
    cliService.registerImporter(dspxImporter)
    const limit = readConfig().maxMidiBytes
    const server = createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1')
      if (u.pathname === '/redirect') {
        res.writeHead(302, { location: `/download/ftn?fname=${encodeURIComponent('群文件 试作曲.mid')}` })
        res.end()
        return
      }
      if (u.pathname === '/download/ftn') {
        // ftn URLs end in an opaque hash segment with empty fname; here fname carries the name.
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(Buffer.from(dspxPlain))
        return
      }
      if (u.pathname === '/opaque/') {
        res.writeHead(200, { 'content-length': String(dspxPlain.byteLength) })
        res.end(Buffer.from(dspxPlain))
        return
      }
      if (u.pathname === '/stream-too-big') {
        // No content-length: must be stopped by the streaming cap.
        res.writeHead(200, { 'transfer-encoding': 'chunked' })
        res.write(Buffer.alloc(limit + 1))
        res.end()
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    try {
      const direct = JSON.parse((await runCli(`import analyze "${base}/redirect" --json`, undefined, { service: cliService })).output)
      assert.equal(direct.importer, 'dspx')
      assert.equal(direct.name, '群文件 试作曲.mid', 'name comes from fname query parameter, not the hash path')

      const opaque = JSON.parse((await runCli(`import analyze "${base}/opaque/" --json`, undefined, { service: cliService })).output)
      assert.equal(opaque.importer, 'dspx')

      await assert.rejects(runCli(`import analyze "${base}/missing"`, undefined, { service: cliService }), /HTTP 404/)
      await assert.rejects(runCli(`import analyze "${base}/stream-too-big"`, undefined, { service: cliService }), /at most .* bytes/)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  await check('dspxImporter integrates into SvsService without turning rests into 呐', async () => {
    const svsService = new SvsService()
    svsService.registerImporter(dspxImporter)
    const { importer, imported } = svsService.import(dspxZstd, { name: '混合工程.dspx' })
    assert.equal(importer.id, 'dspx')
    assert.deepEqual(imported.candidates.map((c) => c.id), ['t0', 't1'])
    assert.equal(imported.meta.durationSec, 16.8)
    assert.equal(imported.candidates[0].startBeat, 2)
    assert.equal(imported.candidates[0].endBeat, 14)
    const materialized = imported.materialize('t0')
    assert.deepEqual(materialized.notes.map((n) => n.start), [0, 0.5, 3.5, 4.5, 8, 10])
    const built = score.buildSong({
      id: 'sq_dspx_test',
      title: 'DSPX测试',
      source: { name: '混合工程.dspx', importer: 'dspx' },
      imported,
      candidateId: 't0',
      language: 'zh',
    })
    const lyrics = built.song.notes.map((n) => n.syllable)
    assert.deepEqual(lyrics, ['你', '-', '你', 'Hello', '猫', '喵'])
    assert.equal(built.song.notes[0].dur, 0.5)
    assert.equal(built.song.notes[3].language, 'en')
    assert.ok(!lyrics.includes('呐'), 'rest gap must not become placeholder lyric 呐')
  })

  await check('analyze + learn learn a DSPX clip through createSvs', async () => {
    const { createSvs } = await import('../core/index.js')
    const ingest = await import('../core/ingest.js')
    const prevHome = library.svsHome()
    const embedded = createSvs({ dataDir: join(tempHome, 'svs-dspx-learn') })
    try {
      assert.deepEqual(embedded.service.capabilities().importers.map((i) => i.id).slice(0, 2), ['midi', 'dspx'])
      const analyzed = ingest.analyze(embedded.service, dspxZstd, '混合工程.dspx')
      assert.equal(analyzed.importer, 'dspx')
      const learned = ingest.learn(embedded.service, {
        sha256: analyzed.sha256,
        candidateId: 't0',
        name: '混合工程.dspx',
        importer: 'dspx',
        title: 'DSPX学歌',
      })
      assert.equal(learned.song.format, 'dspx')
      assert.equal(learned.song.language, 'zh')
      const stored = library.getSong(learned.song.id)
      const storedNotes = vocalNotesOf(stored.score)
      assert.deepEqual(storedNotes.map((n) => n.lyric), ['你', '-', '你', 'Hello', '猫', '喵'])
      assert.equal(storedNotes[3].language, 'en')
    } finally {
      embedded.dispose()
      library.configure({ dataDir: prevHome })
    }
  })

  await check('learn defaults song language from DSPX candidate and accepts --language override', async () => {
    const { runCli } = await import('../core/cli.js')
    const ingest = await import('../core/ingest.js')
    const { createSvs } = await import('../core/index.js')
    const enRoot = {
      version: '1.0.0',
      content: {
        timeline: { tempos: [{ pos: 0, value: 120 }], timeSignatures: [{ index: 0, numerator: 4, denominator: 4 }] },
        tracks: [{
          name: 'EN',
          clips: [{
            type: 'singing', name: 'en-clip',
            time: { pos: 0, clipStart: 0, clipLen: 960, length: 960 },
            workspace: { diffscope: { defaultLanguage: 'eng' } },
            notes: [dspxNote(0, 480, 60, 'Hello'), dspxNote(480, 480, 62, 'world')],
          }],
        }],
      },
    }
    const enBytes = new TextEncoder().encode(JSON.stringify(enRoot))
    const prevHome = library.svsHome()
    const embedded = createSvs({ dataDir: join(tempHome, 'svs-dspx-en-learn') })
    try {
      const analyzed = ingest.analyze(embedded.service, enBytes, 'en.dspx')
      const learned = ingest.learn(embedded.service, {
        sha256: analyzed.sha256, candidateId: analyzed.candidates[0].id, importer: 'dspx',
      })
      assert.equal(learned.song.language, 'en')
      const explicit = JSON.parse((await runCli(
        `import learn ${analyzed.sha256} ${analyzed.candidates[0].id} --transpose 2 --language ja --json`,
        undefined,
        { service: embedded.service },
      )).output)
      assert.equal(explicit.song.language, 'ja')

      const { decompressZstd } = await import('../core/dspx/codec.js')
      assert.throws(() => decompressZstd(dspxZstd, 16), (error) => /文件内容超过 16 字节上限/.test(error.message) && !error.message.includes('解压失败'))
    } finally {
      embedded.dispose()
      library.configure({ dataDir: prevHome })
    }
  })

  console.log('\nline model')
  await check('buildLines splits at explicit breaks', () => {
    const built = score.buildLines(song.notes, [4, 8])
    assert.deepEqual(built.map((line) => [line.first, line.last]), [[0, 3], [4, 7], [8, 11]])
    assert.equal(built[0].i, 1)
  })
  await check('buildLines rejects a break on the first note', () => {
    assert.throws(() => score.buildLines(song.notes, [0]), /outside 1\.\.11/)
  })
  await check('buildLines keeps an explicit split the gaps would not make', () => {
    const built = score.buildLines(song.notes, [3])
    assert.deepEqual(built.map((line) => [line.first, line.last]), [[0, 2], [3, 11]])
  })
  await check('assertLines rejects a hole in the coverage', () => {
    assert.throws(() => score.assertLines(12, [{ first: 0, last: 4 }, { first: 6, last: 11 }]), /must start at note 6/)
  })
  await check('assertLines rejects lines that stop short', () => {
    assert.throws(() => score.assertLines(12, [{ first: 0, last: 4 }]), /cover 5 of 12/)
  })
  await check('buildSong honours explicit breaks and records why', () => {
    const built = score.buildSong({
      id: 'sq_manual',
      title: 'Manual',
      source: { sha256: 'b'.repeat(64), name: 'test.mid', bytes: midi.byteLength, importer: 'midi' },
      imported,
      candidateId: 't1c0',
      breaks: [4, 8],
    })
    assert.deepEqual(built.song.lines.map((line) => line.notes), [4, 4, 4])
    assert.equal(built.song.segmentation.mode, 'manual')
  })
  await check('buildSong honours an explicit tempo and rejects out-of-range values', () => {
    const source = { sha256: 'c'.repeat(64), name: 'test.mid', bytes: midi.byteLength, importer: 'midi' }
    const timed = score.buildSong({ id: 'sq_tempo', title: 'Tempo', source, imported, candidateId: 't1c0', tempo: 96 }).song
    assert.equal(timed.bpm, 96)
    assert.equal(timed.score.tempo, 96)
    assert.equal(timed.manual.tempo, true)
    assert.throws(() => score.buildSong({ id: 'sq_bad', title: 'Bad', source, imported, candidateId: 't1c0', tempo: 0 }), /within 1\.\.300/)
  })

  console.log('\noperations')
  for (const operation of (await import('../core/ops.js')).builtinOperations) service.registerOperation(operation)
  await check('every built-in operation is registered', () => {
    assert.deepEqual(service.operations.ids(), ['transpose', 'shift', 'drop', 'setLyrics', 'setNotes', 'patchNotes', 'setText'])
  })
  await check('transposes only the selected line', () => {
    const edited = score.applyOps(service, song, [{ kind: 'transpose', range: 'p2', semitones: -2 }])
    assert.equal(edited.notes[0].pitch, 'C4')
    assert.equal(edited.notes[8].pitch, 'A#3')
  })
  await check('drops a line and renumbers', () => {
    const edited = score.applyOps(service, song, [{ kind: 'drop', range: 'p2' }])
    assert.equal(edited.notes.length, 8)
    assert.equal(edited.lines.length, 1)
  })
  await check('applies operations in order with renumbered lines', () => {
    const edited = score.applyOps(service, song, [
      { kind: 'drop', range: 'p2' },
      { kind: 'transpose', range: 'p1', semitones: 1 },
    ])
    assert.equal(edited.notes[0].pitch, 'C#4')
  })
  await check('rejects a line outside the song', () => {
    assert.throws(() => score.applyOps(service, song, [{ kind: 'transpose', range: 'p3', semitones: 1 }]), /outside this song \(1\.\.2\)/)
  })
  await check('rejects line 0 as below the first line', () => {
    assert.throws(() => score.applyOps(service, song, [{ kind: 'transpose', range: 'p0', semitones: 1 }]), /below line 1/)
  })
  await check('rejects an unknown operation with the available kinds', () => {
    assert.throws(() => score.applyOps(service, song, [{ kind: 'quantize', range: 'p1' }]), /unknown operation .*available: transpose, shift, drop, setLyrics, setNotes, patchNotes, setText/)
  })
  await check('rejects a syllable mismatch with both counts', () => {
    assert.throws(() => score.applyOps(service, song, [{ kind: 'setLyrics', range: 'p2', text: '一二三' }]), /expected 4 syllable\(s\) for 4 note\(s\), got 3/)
  })
  await check('shifts a line later', () => {
    const edited = score.applyOps(service, song, [{ kind: 'shift', range: 'p2', beats: 1 }])
    assert.equal(edited.notes[8].start, 11)
  })
  await check('keeps the explicit lines of a hand-broken song through a variant', () => {
    const manual = score.buildSong({
      id: 'sq_manual_ops',
      title: 'Manual Ops',
      source: { sha256: 'd'.repeat(64), name: 'test.mid', bytes: midi.byteLength, importer: 'midi' },
      imported,
      candidateId: 't1c0',
      breaks: [4, 8],
    }).song
    const transposed = score.applyOps(service, manual, [{ kind: 'transpose', range: 'p2', semitones: -2 }])
    assert.deepEqual(transposed.lines.map((line) => [line.first, line.last]), [[0, 3], [4, 7], [8, 11]])
    const dropped = score.applyOps(service, manual, [{ kind: 'drop', range: 'p2' }])
    assert.deepEqual(dropped.lines.map((line) => [line.first, line.last]), [[0, 3], [4, 7]])
    const shifted = score.applyOps(service, manual, [{ kind: 'shift', range: 'p3', beats: 1 }])
    assert.deepEqual(shifted.lines.map((line) => [line.first, line.last]), [[0, 3], [4, 7], [8, 11]])
    // A shift that interleaves the notes of two hand-broken lines cannot keep
    // those lines; the gap segmentation takes over instead of mislabeling them.
    const crossed = score.applyOps(service, manual, [{ kind: 'shift', range: 'p2', beats: -2 }])
    assert.deepEqual(crossed.lines.map((line) => [line.first, line.last]), [[0, 7], [8, 11]])
  })
  await check('setNotes rewrites pitch, duration and rests while shifting later lines', () => {
    const manual = score.buildSong({
      id: 'sq_set_notes_ops',
      title: 'SetNotes Ops',
      source: { sha256: 'e'.repeat(64), name: 'test.mid', bytes: midi.byteLength, importer: 'midi' },
      imported,
      candidateId: 't1c0',
      breaks: [4, 8],
    }).song
    const originalLines = manual.lines.map((line) => [line.first, line.last])
    // Line 2 (4 notes) becomes 3 notes + a half-beat rest; line 3 shifts by the delta.
    const edited = score.applyOps(service, manual, [{
      kind: 'setNotes', range: 'p2', notes: 'C5:1 R:0.5 D5:0.5 E5:1',
    }])
    assert.equal(edited.lines.length, 3)
    assert.equal(edited.notes.length, manual.notes.length - 1)
    assert.deepEqual(edited.notes.slice(4, 7).map((n) => [n.pitch, n.dur, n.syllable]), [
      ['C5', 1, manual.notes[4].syllable],
      ['D5', 0.5, manual.notes[5].syllable],
      ['E5', 1, manual.notes[6].syllable],
    ])
    const oldLine2End = manual.notes[7].start + manual.notes[7].dur
    const newLine2End = edited.notes[6].start + edited.notes[6].dur
    const delta = newLine2End - oldLine2End
    assert.ok(Math.abs(edited.notes[7].start - (manual.notes[8].start + delta)) < 1e-6)
    // Line tags stay on the source lines, so manual breaks survive.
    assert.deepEqual(edited.lines.map((line) => [line.first, line.last]), [[0, 3], [4, 6], [7, edited.notes.length - 1]])
    assert.deepEqual(originalLines, [[0, 3], [4, 7], [8, 11]])
    assert.throws(() => score.applyOps(service, manual, [{ kind: 'setNotes', range: 'p1', notes: 'R:1' }]), /at least one note/)
    assert.throws(() => score.applyOps(service, manual, [{ kind: 'setNotes', range: 'p1', notes: 'SP:1 C4:1' }]), /SP/)
  })

  console.log('\npayload')
  await check('projects a synth request for one range', () => {
    const request = score.singPayload(song, song.notes, song.lines, { range: 'p2', voice: 'v1', syllables: 'la la la la' })
    assert.equal(request.notes.length, 4)
    assert.equal(request.notes[0].start, 0)
    assert.equal(request.notes[0].syllable, 'la')
    assert.equal(request.lyrics, 'la la la la')
    assert.equal(request.voice, 'v1')
  })
  await check('keeps tone marks as written', () => {
    const request = score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'háng la la la' })
    assert.equal(request.notes[0].syllable, 'háng')
  })
  await check('refuses a missing syllable sequence', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { range: 'p2' }), /needs "syllables"/)
  })
  await check('refuses a syllable count that does not fit the range', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'la la' }), /range p2 has 4 note.*2 syllable/)
  })
  await check('refuses a hanzi in the syllable sequence', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'la 行 la la' }), /syllable 2 is "行"/)
  })
  await check('keeps the silence before a later line as an explicit rest', () => {
    const before = JSON.stringify(song.notes)
    const request = score.singPayload(song, song.notes, song.lines, { syllables: syllablesOf(song.notes.length) })
    // The 12 notes of the song plus one rest across the two-beat gap after note 8.
    assert.equal(request.notes.length, 13)
    assert.equal(request.notes[8].syllable, 'SP')
    assert.equal(request.notes[8].dur, 2)
    assert.equal(request.notes[9].start, 10)
    assert.equal(request.lyrics, 'la la la la la la la la SP la la la la')
    assert.deepEqual(request.timing, { rests: 1, breaths: 0, shortened: 0 })
    assert.equal(request.warnings, undefined)
    assert.equal(JSON.stringify(song.notes), before)
  })
  await check('leaves a line whose notes run on exactly as it was', () => {
    const request = score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'la la la la' })
    assert.deepEqual(request.notes.map((note) => [note.syllable, note.start, note.dur]), [['la', 0, 1], ['la', 1, 1], ['la', 2, 1], ['la', 3, 1]])
    assert.deepEqual(request.timing, { rests: 0, breaths: 0, shortened: 0 })
  })
  await check('takes the lyrics one line at a time', () => {
    const request = score.singPayload(song, song.notes, song.lines, {
      lyrics: [{ line: 2, syllables: syllablesOf(4) }, { line: 1, syllables: syllablesOf(8) }],
    })
    assert.equal(request.lyrics, `${syllablesOf(8)} SP ${syllablesOf(4)}`)
    assert.deepEqual(request.segments, [{ first: 0, last: 7 }, { first: 9, last: 12 }])
  })
  await check('fills melisma notes from a line that only names its singing slots', () => {
    const templated = song.notes.map((note, index) => (index === 1 ? { ...note, syllable: '-' } : note))
    const request = score.singPayload(song, templated, song.lines, {
      lyrics: [
        { line: 1, syllables: 'wan feng chuan guo jiu zhan tai' },
        { line: 2, syllables: syllablesOf(4) },
      ],
    })
    assert.equal(request.lyrics, 'wan - feng chuan guo jiu zhan tai SP la la la la')
    // A full-length line still decides where '-' goes, so melisma can be moved.
    const moved = score.singPayload(song, templated, song.lines, {
      lyrics: [
        { line: 1, syllables: 'wan feng - chuan guo jiu zhan tai' },
        { line: 2, syllables: syllablesOf(4) },
      ],
    })
    assert.equal(moved.lyrics, 'wan feng - chuan guo jiu zhan tai SP la la la la')
    assert.throws(() => score.singPayload(song, templated, song.lines, {
      lyrics: [{ line: 1, syllables: 'la la' }, { line: 2, syllables: syllablesOf(4) }],
    }), /line 1 has 8 note\(s\).*give 8 \(one per note, "-" for melisma\) or 7 \(singing slots only, "-" filled in place\)/)
    // Slot-only input may not place '-' itself.
    assert.throws(() => score.singPayload(song, templated, song.lines, {
      lyrics: [{ line: 1, syllables: 'wan - feng chuan guo jiu zhan' }, { line: 2, syllables: syllablesOf(4) }],
    }), /line 1 has 8 note\(s\).*or 7 \(singing slots only/)
  })
  await check('refuses lines that leave one out', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { lyrics: [{ line: 1, syllables: syllablesOf(8) }] }), /no entry for line 2/)
  })
  await check('refuses a line with the wrong number of syllables', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, {
      lyrics: [{ line: 1, syllables: syllablesOf(8) }, { line: 2, syllables: 'la la la' }],
    }), /line 2 has 4 note\(s\) but its "syllables" has 3 syllable/)
  })
  await check('refuses a line that is given twice', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, {
      lyrics: [{ line: 1, syllables: syllablesOf(8) }, { line: 1, syllables: syllablesOf(8) }],
    }), /line 1 is given twice/)
  })
  await check('refuses a line outside the range', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, {
      range: 'p2',
      lyrics: [{ line: 1, syllables: syllablesOf(8) }, { line: 2, syllables: syllablesOf(4) }],
    }), /line 1 is outside range p2 \(lines 2-2\)/)
  })
  await check('names the line that holds a hanzi', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, {
      lyrics: [{ line: 1, syllables: syllablesOf(8) }, { line: 2, syllables: 'la 行 la la' }],
    }), /line 2 syllable 2 is "行"/)
  })
  await check('carries a non-zh language on the request and skips the zh-only hanzi refusal', () => {
    const english = score.singPayload(song, song.notes, song.lines, { range: 'p2', language: 'en', syllables: 'hel lo la la' })
    assert.equal(english.language, 'en')
    assert.equal(english.lyrics, 'hel lo la la')
    const hanziAsEn = score.singPayload(song, song.notes, song.lines, { range: 'p2', language: 'en', syllables: 'la 行 la la' })
    assert.equal(hanziAsEn.notes[1].syllable, '行')
    const japanese = score.singPayload(song, song.notes, song.lines, { range: 'p2', language: 'ja', syllables: 'あ い う え' })
    assert.equal(japanese.language, 'ja')
    assert.equal(japanese.notes[0].syllable, 'あ')
    // Omitted language stays off the request (legacy direct callers).
    const legacy = score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'la la la la' })
    assert.equal('language' in legacy, false)
  })
  await check('per-line and per-note languages drive mixed-language payloads', () => {
    const oneEn = song.notes.map((note, index) => (index === 9 ? { ...note, language: 'en' } : note))
    const mixed = score.singPayload(song, oneEn, song.lines, { range: 'p2', language: 'zh', syllables: 'la 行 la la' })
    assert.equal('language' in mixed.notes[0], false)
    assert.equal(mixed.notes[1].syllable, '行')
    assert.equal(mixed.notes[1].language, 'en')
    const byLine = score.singPayload(song, song.notes, song.lines, {
      range: 'p2', language: 'zh',
      lyrics: [{ line: 2, syllables: 'la 行 la la', language: 'EN' }],
    })
    assert.equal(byLine.language, 'zh')
    assert.equal(byLine.notes[1].language, 'en')
    assert.equal(byLine.notes[1].syllable, '行')
    const storedOnly = score.singPayload(song, oneEn, song.lines, { range: 'p2', syllables: 'la 行 la la' })
    assert.equal('language' in storedOnly.notes[0], false)
    assert.equal(storedOnly.notes[1].language, 'en')
    assert.equal(storedOnly.notes[1].syllable, '行')
    assert.throws(() => score.singPayload(song, song.notes, song.lines, {
      range: 'p2', language: 'en',
      lyrics: [{ line: 2, syllables: 'la 行 la la', language: 'zh' }],
    }), /line 2 syllable 2 is "行"/)
    assert.throws(() => score.singPayload(song, song.notes, song.lines, {
      range: 'p2', lyrics: [{ line: 2, syllables: 'la la la la', language: 'bad code' }],
    }), /line 2 language/)
  })
  await check('puts a breath in the silence a line boundary leaves', () => {
    const request = score.singPayload(song, song.notes, song.lines, { lyrics: lineEntries(), breatheAfter: [8] })
    // The next phrase opens with its lead rest and then the breath, so the
    // breath sits right before the phrase's first note; the rest of the gap is
    // written locally and the previous phrase ends at its last note.
    assert.deepEqual(request.notes.slice(8, 12).map((note) => [note.syllable, note.start, note.dur, note.role]), [['SP', 8, 0.4, 'rest'], ['SP', 8.4, 0.6, 'rest'], ['AP', 9, 1, 'breath'], ['la', 10, 1, 'sing']])
    assert.deepEqual(request.segments, [{ first: 0, last: 7 }, { first: 9, last: 14 }])
    assert.equal(request.timing.breaths, 1)
    assert.equal(request.timing.rests, 2)
    // Nothing moves: 14 beats of music either way.
    assert.equal(request.notes.reduce((sum, note) => sum + note.dur, 0), 14)
  })
  await check('refuses a breath where the notes run on', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { range: 'p2', lyrics: [{ line: 2, syllables: syllablesOf(4) }], breatheAfter: [9] }), /only 0 s of silence follows note 9/)
  })
  await check('refuses a breath after the last note', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { range: 'p2', lyrics: [{ line: 2, syllables: syllablesOf(4) }], breatheAfter: [12] }), /note 12 is the last note/)
  })
  await check('refuses a breath outside the range', () => {
    assert.throws(() => score.singPayload(song, song.notes, song.lines, { range: 'p2', lyrics: [{ line: 2, syllables: syllablesOf(4) }], breatheAfter: [1] }), /note 1 is outside range p2 \(notes 9-12\)/)
  })

  console.log('\ncompile')
  const { compileScore, assertSequential, breathRoom, breathSlots } = await import('../core/compile.js')
  const { pitchName } = await import('../core/midi.js')
  const line = (positions) => positions.map(([start, dur, midi = 60]) => ({ midi, pitch: pitchName(midi), start, dur, syllable: 'la' }))
  const shape = (notes) => notes.map((note) => `${note.syllable}:${note.dur}@${note.start}`)
  await check('turns each silence into a rest of the same length', () => {
    const { notes, timing, warnings } = compileScore(line([[0, 1], [1, 1], [6, 1, 62], [7.5, 1], [8.5, 2]]))
    assert.deepEqual(shape(notes), ['la:1@0', 'la:1@1', 'SP:4@2', 'la:1@6', 'SP:0.5@7', 'la:1@7.5', 'la:2@8.5'])
    assert.deepEqual(timing, { rests: 2, breaths: 0, shortened: 0 })
    assert.deepEqual(warnings, [])
    // A rest is unvoiced: it takes the pitch of the note before it.
    assert.equal(notes[4].midi, 62)
    assert.equal(notes[2].role, 'rest')
    assert.equal(notes[3].role, 'sing')
  })
  await check('leaves notes that run on unchanged', () => {
    const { notes, timing } = compileScore(line([[0, 1], [1, 0.5], [1.5, 3]]))
    assert.deepEqual(shape(notes), ['la:1@0', 'la:0.5@1', 'la:3@1.5'])
    assert.deepEqual(timing, { rests: 0, breaths: 0, shortened: 0 })
  })
  await check('joins a silence too short to be a rest to the note before it', () => {
    const { notes, timing } = compileScore(line([[0, 1], [1, 0.96], [2, 1]]))
    assert.deepEqual(shape(notes), ['la:1@0', 'la:1@1', 'la:1@2'])
    assert.equal(timing.rests, 0)
  })
  await check('ends a note where the next one starts when they overlap', () => {
    const { notes, timing, warnings } = compileScore(line([[0, 2], [1.5, 1]]))
    assert.deepEqual(shape(notes), ['la:1.5@0', 'la:1@1.5'])
    assert.deepEqual(timing, { rests: 0, breaths: 0, shortened: 1 })
    assert.match(warnings.join(' '), /note 1 was shortened by 0\.5 beat\(s\) because note 2 starts before it ends/)
  })
  await check('gives the lead the next phrase needs before a breath at a cut', () => {
    // 1 beat of silence at 120 BPM is 0.5 s: the lead (0.3 s) comes out of it
    // first, the breath takes the rest. Giving the breath first would leave the
    // next phrase without a lead and its first note gets squeezed; the breath
    // follows the lead, right before the next phrase's first note.
    const { notes, segments, timing, warnings } = compileScore(line([[0, 1], [1, 1], [2, 1], [4, 1]]), {
      first: 1, splitAfter: [3], breatheAfter: [3], bpm: 120,
    })
    assert.deepEqual(shape(notes), ['la:1@0', 'la:1@1', 'la:1@2', 'SP:0.6@3', 'AP:0.4@3.6', 'la:1@4'])
    assert.deepEqual(segments, [{ first: 0, last: 2 }, { first: 3, last: 5 }])
    assert.deepEqual(timing, { rests: 1, breaths: 1, shortened: 0 })
    assert.deepEqual(warnings, [])
  })
  await check('refuses a breath at a line end that leaves too little, and names one that fits', () => {
    // 0.5 beat at 120 BPM is 0.25 s. A line end gives the next phrase its 0.3 s
    // lead first, so nothing is left for a breath — that is refused before a
    // request leaves, and the message points at a silence that would work.
    assert.throws(
      () => compileScore(line([[0, 1], [1, 1], [2, 1], [3.5, 1], [5, 1]]), {
        first: 1, splitAfter: [3], breatheAfter: [3], bpm: 120,
      }),
      /only 0\.25 s of silence follows note 3, and a line end first gives the next phrase its 0\.3 s lead, but a breath needs 0\.15 s; the notes that can hold a breath are 4$/,
    )
  })
  await check('measures the room a silence leaves for a breath', () => {
    const fits = (beats, atCut) => breathRoom(beats, { atCut, bpm: 120 }) > 0
    assert.equal(fits(0.9, true), true)    // 0.45 s: the 0.3 s lead and a 0.15 s breath
    assert.equal(fits(0.88, true), false)  // 0.44 s: 0.14 s left, under one breath
    assert.equal(fits(0.3, false), true)   // 0.15 s inside a line needs no lead
    assert.equal(fits(0.28, false), false)
    // The line end after note 1 leaves 0.25 s, too little; the same silence
    // inside the next line is enough because there is no lead to give.
    assert.deepEqual(breathSlots(line([[0, 1], [1.5, 1], [3, 1]]), { cuts: [1], bpm: 120 }), [2])
  })
  await check('does not report a tick of legato overlap', () => {
    const { warnings } = compileScore(line([[0, 1.02], [1, 1]]))
    assert.deepEqual(warnings, [])
  })
  await check('refuses two notes that start together', () => {
    assert.throws(() => compileScore(line([[4, 1, 60], [4, 1, 64]])), /notes 1 and 2 both start at beat 4 \(C4 and E4\); a singing line takes one note at a time/)
  })
  await check('numbers its messages from the first note of the range', () => {
    assert.throws(() => compileScore(line([[4, 1, 60], [4, 1, 64]]), { first: 9 }), /notes 9 and 10 both start at beat 4/)
  })
  await check('is idempotent', () => {
    const once = compileScore(line([[0, 1], [3, 1], [4, 2]])).notes
    assert.deepEqual(shape(compileScore(once).notes), shape(once))
  })
  await check('does not change the notes it is given', () => {
    const notes = line([[0, 1], [3, 1]])
    notes.forEach((note) => Object.freeze(note))
    Object.freeze(notes)
    assert.deepEqual(shape(compileScore(notes).notes), ['la:1@0', 'SP:2@1', 'la:1@3'])
  })
  await check('keeps an SP written for a note as that note', () => {
    const notes = line([[0, 1], [1, 1]])
    notes[1].syllable = 'SP'
    const compiled = compileScore(notes).notes
    assert.deepEqual(compiled.map((note) => [note.role, note.syllable, note.dur]), [['sing', 'la', 1], ['sing', 'SP', 1]])
  })
  await check('accepts a compiled sequence', () => {
    assertSequential(compileScore(line([[0, 1], [3, 1]])).notes)
  })
  await check('reports silence that was never compiled', () => {
    assert.throws(() => assertSequential(line([[0, 1], [3, 1]]), 'test request'), /note 2 of test request starts 2 beat\(s\) after the previous note ends; silence has to be compiled/)
  })
  await check('reports an overlap that was never compiled', () => {
    assert.throws(() => assertSequential(line([[0, 2], [1, 1]])), /note 2 of the synth request overlaps the previous note by 1 beat\(s\)/)
  })
  await check('ignores notes it cannot read', () => {
    assertSequential(undefined)
    assertSequential([null, 3])
  })
  await check('puts a breath at the end of an inner silence', () => {
    const { notes, timing, segments } = compileScore(line([[0, 1], [1, 1], [2.5, 1]]), { breatheAfter: [2], bpm: 120 })
    // The 0.5 beats of silence (0.25 s) all go to the breath, so no rest is left.
    assert.deepEqual(shape(notes), ['la:1@0', 'la:1@1', 'AP:0.5@2', 'la:1@2.5'])
    assert.deepEqual(timing, { rests: 0, breaths: 1, shortened: 0 })
    assert.deepEqual(segments, [{ first: 0, last: 3 }])
  })
  await check('refuses a breath with no silence to go in', () => {
    assert.throws(() => compileScore(line([[0, 1], [1, 1]]), { breatheAfter: [1] }), /only 0 s of silence follows note 1, but a breath needs 0\.15 s; the notes that can hold a breath are none/)
  })
  await check('folds a leftover sliver of rest into a breath at a cut', () => {
    // 1.62 beats: the 0.6-beat lead comes first and the 1-beat breath leaves
    // 0.02 beats, which is too short to stand as a rest, so the breath keeps it.
    const { notes, segments, timing } = compileScore(line([[0, 1], [2.62, 1]]), { splitAfter: [1], breatheAfter: [1], bpm: 120 })
    assert.deepEqual(shape(notes), ['la:1@0', 'SP:0.6@1', 'AP:1.02@1.6', 'la:1@2.62'])
    assert.deepEqual(segments, [{ first: 0, last: 0 }, { first: 1, last: 3 }])
    assert.deepEqual(timing, { rests: 1, breaths: 1, shortened: 0 })
  })
  await check('refuses a breath after the last note of the music', () => {
    assert.throws(() => compileScore(line([[0, 1], [1, 1]]), { breatheAfter: [2] }), /note 2 is the last note/)
  })
  await check('refuses a breath on a note that is not being sung', () => {
    assert.throws(() => compileScore(line([[0, 1], [1, 1]]), { first: 9, breatheAfter: [1] }), /note 1 is not being sung \(the notes are 9-10\)/)
  })
  await check('cuts the request where a line begins after a rest', () => {
    const { notes, segments } = compileScore(line([[0, 1], [1, 1], [4, 1], [5, 1]]), { splitAfter: [2] })
    assert.deepEqual(shape(notes), ['la:1@0', 'la:1@1', 'SP:2@2', 'la:1@4', 'la:1@5'])
    // The rest between the two phrases belongs to neither of them.
    assert.deepEqual(segments, [{ first: 0, last: 1 }, { first: 3, last: 4 }])
  })
  await check('keeps lines whose notes run on in one phrase', () => {
    const { segments } = compileScore(line([[0, 1], [1, 1], [2, 1]]), { splitAfter: [2] })
    assert.deepEqual(segments, [{ first: 0, last: 2 }])
  })
  await check('cuts at a rest too long for the service wherever it falls', () => {
    const { segments } = compileScore(line([[0, 1], [1, 1], [31, 1]]), { maxRestBeats: 10 })
    assert.deepEqual(segments, [{ first: 0, last: 1 }, { first: 3, last: 3 }])
  })
  await check('sends each line of the range as a phrase of its own', () => {
    const request = score.singPayload(song, song.notes, song.lines, { syllables: syllablesOf(song.notes.length) })
    assert.deepEqual(request.segments, [{ first: 0, last: 7 }, { first: 9, last: 12 }])
    const second = score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'la la la la' })
    assert.deepEqual(second.segments, [{ first: 0, last: 3 }])
  })

  console.log('\nsynth seam')
  const mock = createMockSynth()
  await check('resolveSynth fails loud when nothing is registered', () => {
    assert.throws(() => service.resolveSynth(''), /no synth provider is registered/)
  })
  service.registerSynth(mock)
  await check('resolveSynth picks the only provider', () => {
    assert.equal(service.resolveSynth('').id, 'mock')
  })
  await check('resolveSynth rejects an unknown selection', () => {
    assert.throws(() => service.resolveSynth('elevenlabs'), /no synth provider "elevenlabs"/)
  })
  await check('mock provider renders a WAV', async () => {
    const result = await mock.synthesize({ notes: song.notes, lyrics: '啊', bpm: 120, meter: [4, 4] })
    assert.equal(result.format, 'wav')
    assert.ok(result.bytes.byteLength > 44)
    assert.equal(new TextDecoder().decode(result.bytes.subarray(0, 4)), 'RIFF')
  })
  await check('DCsynth marks a rate limit as worth another attempt', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response('busy', { status: 429, headers: { 'retry-after': '2' } })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'test' }))
      const error = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
        .then(() => undefined, (failure) => failure)
      assert.equal(error.retryable, true)
      assert.equal(error.retryAfterMs, 2000)
      assert.match(error.message, /HTTP 429/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth does not mark a rejected request as worth another attempt', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response('bad lyric', { status: 400 })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'test' }))
      const error = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
        .then(() => undefined, (failure) => failure)
      assert.equal(error.retryable, undefined)
      assert.match(error.message, /HTTP 400/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth marks a streaming 5xx error event as worth another attempt', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(`${JSON.stringify({ type: 'error', problem: { code: 'E_AUTH_UNAVAILABLE', message: '认证服务暂不可用，请稍后重试', status: 503 } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'test' }))
      const error = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
        .then(() => undefined, (failure) => failure)
      assert.equal(error.retryable, true)
      assert.match(error.message, /E_AUTH_UNAVAILABLE/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth does not retry a streaming 4xx error event', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response(`${JSON.stringify({ type: 'error', problem: { code: 'E_PROJECT_INVALID', message: 'bad score', status: 422 } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'test' }))
      const error = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
        .then(() => undefined, (failure) => failure)
      assert.equal(error.retryable, undefined)
      assert.match(error.message, /E_PROJECT_INVALID/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth rejects missing syllables before network access', async () => {
    const provider = createDcsynthSynth(() => ({ dcsynthSinger: 'bank', synthKeyEnv: 'TEST_DCSYNTH_TOKEN' }))
    await assert.rejects(provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: '' }], lyrics: '', bpm: 120, meter: [4, 4] }, new AbortController().signal), /没有音节/)
  })
  await check('DCsynth refuses a hanzi syllable before network access', async () => {
    const provider = createDcsynthSynth(() => ({ dcsynthSinger: 'bank', synthKeyEnv: 'TEST_DCSYNTH_TOKEN' }))
    await assert.rejects(provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: '行' }], lyrics: '行', bpm: 120, meter: [4, 4] }, new AbortController().signal), /只接收拼音音节/)
  })
  await check('DCsynth reports missing token and singer together with safe onboarding steps', () => {
    const provider = createDcsynthSynth(() => ({
      providers: [{ id: 'dcsynth', builtin: true, name: 'DCsynth', baseUrl: 'https://example.test', token: '', singer: '', engine: 'diffsinger' }],
      activeProvider: 'dcsynth',
    }))
    assert.throws(
      () => provider.validate({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], bpm: 120, meter: [4, 4] }),
      (error) => {
        assert.equal(error.code, 'missing-credential')
        assert.deepEqual(error.missing, ['token', 'singer'])
        assert.match(error.message, /\[MISSING_CREDENTIAL\]/)
        assert.match(error.message, /https:\/\/example\.test\/web\/account/)
        assert.match(error.message, /订阅免费版/)
        assert.match(error.message, /只显示这一次/)
        assert.match(error.message, /切勿让用户把 Token 发到聊天里/)
        return true
      },
    )
    const tokenOnly = createDcsynthSynth(() => ({ dcsynthSinger: 'bank' }))
    assert.throws(
      () => tokenOnly.validate({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }] }),
      (error) => { assert.deepEqual(error.missing, ['token']); return true },
    )
    const singerOnly = createDcsynthSynth(() => ({ dcsynthToken: 'tok', dcsynthBaseUrl: 'https://example.test' }))
    assert.throws(
      () => singerOnly.validate({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }] }),
      (error) => { assert.deepEqual(error.missing, ['singer']); return true },
    )
  })
  await check('DCsynth maps 401 synthesis answers to invalid-credential guidance instead of generic upstream error', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response('invalid key', { status: 401 })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'bad-key' }))
      const error = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], bpm: 120, meter: [4, 4] }, new AbortController().signal)
        .then(() => undefined, (failure) => failure)
      assert.equal(error.code, 'invalid-credential')
      assert.equal(error.retryable, undefined)
      assert.match(error.message, /\[INVALID_CREDENTIAL\]/)
      assert.match(error.message, /重新生成/)
      assert.match(error.message, /切勿让用户把新 Token 发到聊天里/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth offers mono PCM, so a score can be rendered phrase by phrase', () => {
    assert.equal(createDcsynthSynth(() => ({})).capabilities().pcm, true)
  })
  await check('DCsynth cacheKey tracks the resolved singer, speaker, engine and endpoint', () => {
    const config = { providers: [{ id: 'dcsynth', baseUrl: 'https://a.test', singer: 'bank-a', engine: 'diffsinger', speaker: '' }], activeProvider: 'dcsynth' }
    const key = () => createDcsynthSynth(() => config).cacheKey({})
    const initial = key()
    assert.equal(key(), initial)
    config.providers[0].singer = 'bank-b'
    assert.notEqual(key(), initial)
    const singerB = key()
    config.providers[0].speaker = 'voice-a'
    assert.notEqual(key(), singerB)
    const speakerB = key()
    config.providers[0].engine = 'other'
    assert.notEqual(key(), speakerB)
    const engineB = key()
    config.providers[0].baseUrl = 'https://b.test'
    assert.notEqual(key(), engineB)
  })
  await check('DCsynth generateMelody posts to /v1/melody/generate without needing a singer and reads NDJSON', async () => {
    const originalFetch = globalThis.fetch
    let seen
    const melodyPayload = {
      score: { ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['晚风'], notes: [{ pitch: 60, startTick: 0, durationTicks: 480, bar: 0, beat: 0, sentenceIndex: 0, syllableIndex: 0 }] },
      seed: 5, meta: { key: 'C' }, warnings: [],
    }
    globalThis.fetch = async (url, init) => {
      seen = { url: String(url), auth: init.headers.authorization, accept: init.headers.accept, body: JSON.parse(init.body) }
      return new Response(`${JSON.stringify({ type: 'progress', progress: 0.5 })}\n${JSON.stringify({ type: 'result', melody: melodyPayload })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
    }
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test/', dcsynthToken: 'tok', dcsynthSinger: '' }))
      assert.equal(typeof provider.generateMelodyContinue, 'undefined', 'melody continuation is not part of the provider')
      const got = await provider.generateMelody({ lines: ['晚风'], intent: { section: 'chorus' }, seed: 5 }, new AbortController().signal)
      assert.deepEqual(got, melodyPayload)
      assert.equal(seen.url, 'https://example.test/v1/melody/generate')
      assert.equal(seen.auth, 'Bearer tok')
      assert.deepEqual(seen.body, { version: 1, lyrics: { lines: ['晚风'] }, intent: { section: 'chorus' }, seed: 5 })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth generateMelody classifies 422 and streaming 5xx like synth', async () => {
    const originalFetch = globalThis.fetch
    try {
      globalThis.fetch = async () => Response.json({ status: 422, code: 'E_PROJECT_INVALID', detail: 'unknown intent field meter' }, { status: 422 })
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthToken: 'tok' }))
      const bad = await provider.generateMelody({ lines: ['晚风'] }).then(() => undefined, (e) => e)
      assert.equal(bad.retryable, undefined)
      assert.match(bad.message, /HTTP 422/)
      assert.match(bad.message, /unknown intent field meter/)

      globalThis.fetch = async () => new Response(`${JSON.stringify({ type: 'error', problem: { code: 'E_RENDER_FAILED', message: 'infer busy', status: 503 } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
      const busy = await provider.generateMelody({ lines: ['晚风'] }).then(() => undefined, (e) => e)
      assert.equal(busy.retryable, true)
      assert.match(busy.message, /E_RENDER_FAILED/)

      globalThis.fetch = async () => Response.json({ type: 'result', melody: { score: { notes: [] } } })
      await assert.rejects(() => provider.generateMelody({ lines: ['晚风'] }), /score/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth usage reads /v1/usage with the bearer token', async () => {
    const originalFetch = globalThis.fetch
    let seen
    globalThis.fetch = async (url, init) => {
      seen = { url: String(url), auth: init?.headers?.authorization }
      return Response.json({
        ok: true, accountId: 'acc-1',
        plan: { id: 'free', name: '免费版' }, subscription: null,
        period: { start: '2026-12-19T20:00:00.000Z', end: '2026-12-20T20:00:00.000Z' },
        quota: { unit: 'credit', unlimited: false, window: 'daily', credits: 10000, resetHour: 4, resetUtcOffsetMinutes: 480, usedCredits: 0, remainingCredits: 10000, grantCredits: 3000, grantExpiresAt: '2026-12-31T15:59:59.000Z' },
        usage: { calls: 0, ok: 0, failed: 0, cancelled: 0, credits: 0, taskSec: 0, audioMs: 0, gpuMs: 0 },
      })
    }
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test/', dcsynthToken: 'tkn' }))
      const usage = await provider.usage()
      assert.equal(seen.url, 'https://example.test/v1/usage')
      assert.equal(seen.auth, 'Bearer tkn')
      assert.equal(usage.quota.remainingCredits, 10000)
      assert.equal(usage.quota.grantCredits, 3000)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth usage explains a rejected token', async () => {
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => new Response('invalid token', { status: 401 })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthToken: 'bad' }))
      await assert.rejects(provider.usage(), /HTTP 401（Token 无效或已过期）/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('probeConnectionUsage only reports support when /v1/usage answers as DCSVS', async () => {
    const originalFetch = globalThis.fetch
    const config = {
      synthProvider: 'dcsynth',
      providers: [
        { id: 'dcsynth', builtin: true, name: 'DCsynth', protocol: 'dcsvs', baseUrl: 'https://dcsynth.test', token: 'tkn-a', singer: '', engine: 'diffsinger', speaker: '' },
        { id: 'pv_other', builtin: false, name: 'Other', protocol: 'dcsvs', baseUrl: 'https://other.test/', token: 'tkn-b', singer: '', engine: 'diffsinger', speaker: '' },
        { id: 'pv_legacy', builtin: false, name: 'Legacy', protocol: 'dcsvs', baseUrl: 'https://legacy.test', token: 'tkn-c', singer: '', engine: 'diffsinger', speaker: '' },
        { id: 'pv_bad', builtin: false, name: 'Bad', protocol: 'dcsvs', baseUrl: 'https://bad.test', token: 'tkn-d', singer: '', engine: 'diffsinger', speaker: '' },
        { id: 'pv_down', builtin: false, name: 'Down', protocol: 'dcsvs', baseUrl: 'https://down.test', token: 'tkn-e', singer: '', engine: 'diffsinger', speaker: '' },
      ],
      activeProvider: 'dcsynth',
    }
    const service = { resolveSynth: () => createDcsynthSynth(() => config) }
    const seen = []
    globalThis.fetch = async (url, init) => {
      seen.push({ url: String(url), auth: init?.headers?.authorization })
      if (String(url).startsWith('https://other.test')) {
        return Response.json({
          ok: true, plan: { id: 'free', name: '免费版' }, period: { start: '2026-12-19T20:00:00.000Z', end: '2026-12-20T20:00:00.000Z' },
          quota: { unit: 'credit', unlimited: false, window: 'daily', credits: 10000, resetHour: 4, resetUtcOffsetMinutes: 480, usedCredits: 1234, remainingCredits: 8766, grantCredits: 3000, grantExpiresAt: '2026-12-31T15:59:59.000Z' },
          usage: { calls: 42, ok: 40, failed: 2, credits: 1234, taskSec: 12, audioMs: 192000, gpuMs: 66000 },
        })
      }
      if (String(url).startsWith('https://legacy.test')) return new Response('not found', { status: 404 })
      if (String(url).startsWith('https://down.test')) throw new TypeError('fetch failed')
      return Response.json({ status: 401, code: 'E_AUTH_REJECTED', detail: 'invalid token' }, { status: 401 })
    }
    try {
      const other = await probeConnectionUsage(service, () => config, 'pv_other')
      assert.equal(other.supported, true)
      assert.equal(other.error, undefined)
      assert.equal(other.usage.provider, 'pv_other')
      assert.equal(other.usage.usedCredits, 1234)
      assert.equal(other.usage.grantCredits, 3000)
      assert.equal(seen[0].url, 'https://other.test/v1/usage')
      assert.equal(seen[0].auth, 'Bearer tkn-b')

      assert.deepEqual(await probeConnectionUsage(service, () => config, 'pv_legacy'), { supported: false })
      assert.deepEqual(await probeConnectionUsage(service, () => config, 'pv_unknown'), { supported: false })

      const bad = await probeConnectionUsage(service, () => config, 'pv_bad')
      assert.equal(bad.supported, true)
      assert.match(bad.error, /HTTP 401/)

      const down = await probeConnectionUsage(service, () => config, 'pv_down')
      assert.equal(down.supported, true)
      assert.match(down.error, /配额查询失败/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('probeConnectionUsage hides a provider without credentials', async () => {
    const config = {
      synthProvider: 'dcsynth',
      providers: [{ id: 'dcsynth', builtin: true, name: 'DCsynth', protocol: 'dcsvs', baseUrl: 'https://dcsynth.test', token: '', singer: '', engine: 'diffsinger', speaker: '' }],
      activeProvider: 'dcsynth',
    }
    const service = { resolveSynth: () => createDcsynthSynth(() => config) }
    assert.deepEqual(await probeConnectionUsage(service, () => config, 'dcsynth'), { supported: false })
  })
  await check('DCsynth refuses notes that still carry silence between them', async () => {
    const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'test' }))
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => { calls += 1; return new Response('{}') }
    try {
      const notes = line([[0, 1], [3, 1]])
      await assert.rejects(provider.synthesize({ notes, lyrics: 'la la', bpm: 120, meter: [4, 4] }, new AbortController().signal), /note 2 of the DCsynth request starts 2 beat\(s\)/)
      assert.equal(calls, 0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('DCsynth maps score units and encodes NDJSON PCM as WAV', async () => {
    const previous = process.env.TEST_DCSYNTH_TOKEN
    process.env.TEST_DCSYNTH_TOKEN = 'test-token'
    const originalFetch = globalThis.fetch
    let sent
    globalThis.fetch = async (url, options) => {
      sent = { url: String(url), body: JSON.parse(options.body), authorization: options.headers.authorization }
      return new Response(`${JSON.stringify({ type: 'progress', status: 'executing' })}\n${JSON.stringify({ type: 'result', audio: { sampleRate: 8000, channels: 1, samples: [0, 0.5, -0.5] } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
    }
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank-id', dcsynthEngine: 'diffsinger', dcsynthSpeaker: 'voice-a', synthKeyEnv: 'TEST_DCSYNTH_TOKEN' }))
      const result = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
      assert.equal(sent.url, 'https://example.test/v1/diffsinger/synth')
      assert.equal(sent.authorization, 'Bearer test-token')
      assert.equal(sent.body.audioFormat, 'wav')
      assert.deepEqual(sent.body.notes, [{ lyric: 'wan', midi: 72, duration: 0.5 }])
      assert.equal(sent.body.speaker, 'voice-a')
      assert.equal(result.format, 'wav')
      assert.equal(new TextDecoder().decode(result.bytes.subarray(0, 4)), 'RIFF')
      assert.equal(result.bytes.byteLength, 50)
    } finally {
      globalThis.fetch = originalFetch
      if (previous === undefined) delete process.env.TEST_DCSYNTH_TOKEN
      else process.env.TEST_DCSYNTH_TOKEN = previous
    }
  })
  await check('DCsynth accepts compact base64 WAV payload and rejects malformed WAV', async () => {
    const previous = process.env.TEST_DCSYNTH_TOKEN_WAV
    process.env.TEST_DCSYNTH_TOKEN_WAV = 'test-token'
    const originalFetch = globalThis.fetch
    const wavBytes = encodeWav([0, 0.5, -0.5, 0.25], 8000)
    const wavBase64 = Buffer.from(wavBytes).toString('base64')
    let reply = { type: 'result', audio: { sampleRate: 8000, channels: 1, format: 'wav', data: wavBase64 } }
    globalThis.fetch = async () => new Response(`${JSON.stringify({ type: 'progress', status: 'executing' })}\n${JSON.stringify(reply)}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank-id', synthKeyEnv: 'TEST_DCSYNTH_TOKEN_WAV' }))
      const result = await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
      assert.equal(result.format, 'wav')
      assert.deepEqual(Array.from(result.bytes), Array.from(wavBytes))
      reply = { type: 'result', audio: { sampleRate: 8000, channels: 1, format: 'wav', data: Buffer.from('not-a-wav').toString('base64') } }
      await assert.rejects(
        provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal),
        /无效的 WAV/,
      )
    } finally {
      globalThis.fetch = originalFetch
      if (previous === undefined) delete process.env.TEST_DCSYNTH_TOKEN_WAV
      else process.env.TEST_DCSYNTH_TOKEN_WAV = previous
    }
  })
  await check('DCsynth forwards the explicit lyric language and omits it when unset', async () => {
    const previous = process.env.TEST_DCSYNTH_TOKEN2
    process.env.TEST_DCSYNTH_TOKEN2 = 'test-token'
    const originalFetch = globalThis.fetch
    const bodies = []
    globalThis.fetch = async (url, options) => {
      bodies.push(JSON.parse(options.body))
      return new Response(JSON.stringify({ type: 'result', audio: { sampleRate: 8000, channels: 1, samples: [0] } }), { headers: { 'content-type': 'application/json' } })
    }
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', synthKeyEnv: 'TEST_DCSYNTH_TOKEN2' }))
      await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'hel' }], lyrics: 'hel', bpm: 120, meter: [4, 4], language: 'en' }, new AbortController().signal)
      assert.equal(bodies[0].language, 'en')
      // Non-zh loads do not apply the hanzi refusal locally.
      await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: '行' }], lyrics: '行', bpm: 120, meter: [4, 4], language: 'en' }, new AbortController().signal)
      assert.equal(bodies[1].language, 'en')
      // The language code is normalized to lower case.
      await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4], language: 'ZH' }, new AbortController().signal)
      assert.equal(bodies[2].language, 'zh')
      // No language: field omitted (legacy direct callers leave it to the service).
      await provider.synthesize({ notes: [{ midi: 72, start: 0, dur: 1, syllable: 'wan' }], lyrics: 'wan', bpm: 120, meter: [4, 4] }, new AbortController().signal)
      assert.equal('language' in bodies[3], false)
    } finally {
      globalThis.fetch = originalFetch
      if (previous === undefined) delete process.env.TEST_DCSYNTH_TOKEN2
      else process.env.TEST_DCSYNTH_TOKEN2 = previous
    }
  })
  await check('DCsynth forwards per-note language overrides and applies zh rules per note', async () => {
    const previous = process.env.TEST_DCSYNTH_TOKEN3
    process.env.TEST_DCSYNTH_TOKEN3 = 'test-token'
    const originalFetch = globalThis.fetch
    const bodies = []
    globalThis.fetch = async (url, options) => {
      bodies.push(JSON.parse(options.body))
      return new Response(JSON.stringify({ type: 'result', audio: { sampleRate: 8000, channels: 1, samples: [0] } }), { headers: { 'content-type': 'application/json' } })
    }
    try {
      const provider = createDcsynthSynth(() => ({ dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', synthKeyEnv: 'TEST_DCSYNTH_TOKEN3' }))
      await provider.synthesize({
        notes: [
          { midi: 72, start: 0, dur: 1, syllable: 'wan', language: 'zh' },
          { midi: 72, start: 1, dur: 1, syllable: 'hello', language: 'en' },
        ],
        lyrics: 'wan hello', bpm: 120, meter: [4, 4], language: 'en',
      }, new AbortController().signal)
      assert.equal(bodies[0].language, 'en')
      assert.deepEqual(bodies[0].notes, [
        { lyric: 'wan', midi: 72, duration: 0.5, language: 'zh' },
        { lyric: 'hello', midi: 72, duration: 0.5, language: 'en' },
      ])
      // A hanzi on an en note is allowed even when the request language is zh.
      await provider.synthesize({
        notes: [{ midi: 72, start: 0, dur: 1, syllable: '行', language: 'en' }],
        lyrics: '行', bpm: 120, meter: [4, 4], language: 'zh',
      }, new AbortController().signal)
      assert.equal(bodies[1].notes[0].language, 'en')
      // A hanzi on a zh-overridden note inside an en request is refused.
      await assert.rejects(() => provider.synthesize({
        notes: [{ midi: 72, start: 0, dur: 1, syllable: '行', language: 'zh' }],
        lyrics: '行', bpm: 120, meter: [4, 4], language: 'en',
      }, new AbortController().signal), /第 1 个音符的音节是汉字/)
    } finally {
      globalThis.fetch = originalFetch
      if (previous === undefined) delete process.env.TEST_DCSYNTH_TOKEN3
      else process.env.TEST_DCSYNTH_TOKEN3 = previous
    }
  })
  await check('WAV PCM clamps to signed 16-bit range', () => {
    const wav = encodeWav([-2, 2], 8000)
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
    assert.equal(view.getInt16(44, true), -32768)
    assert.equal(view.getInt16(46, true), 32767)
  })

  console.log('\ntimeline')
  const { renderTimeline, PHRASE_LEAD_SECONDS, PHRASE_TAIL_SECONDS } = await import('../core/timeline.js')
  const wav = await import('../core/wav.js')
  const { decodeWav, encodeWav: encodePcm } = wav
  /**
   * A provider that answers every request with a constant level, 1 kHz: one
   * tenth per call, so each answer can be told apart in the joined audio. It
   * also remembers how many answers were in flight at once.
   */
  const levels = (delayMs = 0) => ({
    id: 'levels', label: 'Constant levels', calls: [], inFlight: 0, peak: 0,
    capabilities: () => ({ pcm: true }),
    async synthesize(request) {
      this.calls.push(request)
      this.inFlight += 1
      this.peak = Math.max(this.peak, this.inFlight)
      try {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
        const seconds = request.notes.reduce((sum, note) => sum + note.dur, 0) * 60 / request.bpm
        return { bytes: encodePcm(new Float32Array(Math.round(seconds * 1000)).fill(this.calls.length / 10), 1000), format: 'wav', seconds }
      } finally {
        this.inFlight -= 1
      }
    },
  })
  const whole = score.singPayload(song, song.notes, song.lines, { syllables: syllablesOf(song.notes.length) })
  /** Levels pass through 16-bit samples, so they are compared with a tolerance. */
  const levelsAt = (samples, sampleRate, seconds) => seconds.map((second) => Math.round(samples[Math.round(second * sampleRate)] * 1000) / 1000)
  await check('sends one request per phrase and lays each answer on the timeline', async () => {
    const provider = levels()
    const result = await renderTimeline(provider, whole)
    const { sampleRate, samples } = decodeWav(result.bytes)
    assert.equal(result.format, 'wav')
    // The file gains the first phrase's 0.3 s lead and the last phrase's 0.3 s
    // tail; the score's beat 0 sits one lead into the audio.
    assert.equal(result.seconds, 7.6)
    assert.equal(samples.length, 7600)
    assert.equal(result.scoreSeconds, 7)
    assert.equal(provider.calls.length, 2)
    assert.deepEqual(levelsAt(samples, sampleRate, [0.3, 4.2, 4.4, 4.9, 5.1, 7.2]), [0.1, 0.1, 0, 0, 0.2, 0.2])
    assert.equal(provider.calls[0].notes.length, 9)
    assert.equal(provider.calls[0].notes[0].syllable, 'SP')
    assert.equal(provider.calls[0].notes[0].dur * 0.5, PHRASE_LEAD_SECONDS)
    assert.equal(provider.calls[1].notes[0].syllable, 'SP')
    assert.equal(provider.calls[1].notes[0].dur * 0.5, PHRASE_LEAD_SECONDS)
    assert.equal(provider.calls[1].notes.at(-1).syllable, 'SP')
    assert.equal(provider.calls[1].notes.at(-1).dur * 0.5, PHRASE_TAIL_SECONDS)
    assert.equal(provider.calls[1].notes[1].note, 9)
    for (const call of provider.calls) assertSequential(call.notes)
  })
  await check('keeps the language on each phrase request', async () => {
    const provider = levels()
    const request = score.singPayload(song, song.notes, song.lines, { syllables: syllablesOf(song.notes.length), language: 'en' })
    await renderTimeline(provider, request)
    assert.equal(provider.calls.length, 2)
    assert.equal(provider.calls.every((call) => call.language === 'en'), true)
    // The single-phrase path (withBoundaryRests) keeps it too.
    const lone = score.singPayload(song, song.notes, song.lines, { range: 'p2', syllables: 'hel lo la la', language: 'en' })
    const solo = levels()
    await renderTimeline(solo, lone)
    assert.equal(solo.calls[0].language, 'en')
  })
  const { phraseSignature } = await import('../core/phrase-cache.js')
  await check('phrase cache identity includes the language', () => {
    const base = { notes: [{ midi: 60, start: 0, dur: 1, syllable: 'la' }], lyrics: 'la', bpm: 120, meter: [4, 4] }
    assert.notEqual(phraseSignature('dcsynth', { ...base, language: 'zh' }), phraseSignature('dcsynth', { ...base, language: 'en' }))
    assert.equal(phraseSignature('dcsynth', { ...base, language: 'zh' }), phraseSignature('dcsynth', { ...base, language: 'zh' }))
    const perNote = { ...base, notes: [{ ...base.notes[0], language: 'en' }] }
    assert.notEqual(phraseSignature('dcsynth', perNote), phraseSignature('dcsynth', base))
  })
  await check('asks for no lead longer than the rest before the phrase', async () => {
    const provider = levels()
    const request = { ...compileScore(line([[0, 1], [1, 1], [2.2, 1]]), { splitAfter: [2] }), bpm: 120, meter: [4, 4] }
    const { sampleRate, samples } = decodeWav((await renderTimeline(provider, request)).bytes)
    // The rest is 0.2 beats (0.1 s), so the second phrase keeps a 0.1 s lead,
    // and the first phrase's 0.3 s lead moves everything 0.3 s later.
    assert.equal(provider.calls[1].notes[0].dur, 0.2)
    assert.deepEqual(levelsAt(samples, sampleRate, [1.25, 1.35]), [0.1, 0.2])
  })
  await check('gives a single-phrase request the same lead and tail', async () => {
    const provider = levels()
    const request = { ...compileScore(line([[0, 1], [1, 1]]), { bpm: 120 }), bpm: 120, meter: [4, 4] }
    assert.equal(request.segments.length, 1)
    const result = await renderTimeline(provider, request)
    assert.equal(provider.calls.length, 1)
    assert.deepEqual(
      provider.calls[0].notes.map((note) => [note.syllable, note.start, note.dur]),
      [['SP', 0, 0.6], ['la', 0.6, 1], ['la', 1.6, 1], ['SP', 2.6, 0.6]],
    )
    // The answer is used as the service returned it, tail included.
    assert.equal(result.seconds, 1.6)
    assert.equal(result.scoreSeconds, 1)
  })
  await check('leaves a phrase made of nothing but rests to the silence', async () => {
    const provider = levels()
    const notes = line([[0, 1], [1, 1], [4, 1], [5, 1]])
    notes[2].syllable = 'SP'
    notes[3].syllable = 'SP'
    const request = { ...compileScore(notes, { splitAfter: [2] }), bpm: 120, meter: [4, 4] }
    const { samples } = decodeWav((await renderTimeline(provider, request)).bytes)
    assert.equal(provider.calls.length, 1)
    assert.equal(samples.length, 3300)
    assert.deepEqual(levelsAt(samples, 1000, [0.5]), [0.1])
    assert.deepEqual(levelsAt(samples, 1000, [2.3, 2.5]), [0, 0])
  })
  await check('sends the whole request as one when the provider returns no PCM', async () => {
    const provider = { ...levels(), capabilities: () => ({}) }
    await renderTimeline(provider, whole)
    assert.equal(provider.calls.length, 1)
    assert.equal(provider.calls[0], whole)
  })
  await check('names the phrase that could not be rendered', async () => {
    const provider = levels()
    const synthesize = provider.synthesize
    provider.synthesize = async (request, signal) => {
      if (provider.calls.length === 1) throw new Error('upstream said no')
      return synthesize.call(provider, request, signal)
    }
    await assert.rejects(renderTimeline(provider, whole), /phrase 2 of 2 \(notes 9-12\) could not be rendered: upstream said no/)
  })
  await check('stops without asking for the next phrase once aborted', async () => {
    const provider = levels()
    const controller = new AbortController()
    controller.abort(new Error('the caller left'))
    await assert.rejects(renderTimeline(provider, whole, controller.signal), /the caller left/)
    assert.equal(provider.calls.length, 0)
  })
  await check('sings a breath before the first note of the phrase it leads into', async () => {
    const provider = levels()
    const request = score.singPayload(song, song.notes, song.lines, { lyrics: lineEntries(), breatheAfter: [8] })
    const { sampleRate, samples } = decodeWav((await renderTimeline(provider, request)).bytes)
    assert.equal(samples.length, 7600)
    // The breath belongs to phrase 2, right after its lead rest and before its first note.
    assert.equal(provider.calls[0].notes.at(-1).syllable, 'la')
    assert.deepEqual(provider.calls[1].notes.slice(0, 3).map((note) => [note.syllable, note.start, note.dur]), [['SP', 0, 0.6], ['AP', 0.6, 1], ['la', 1.6, 1]])
    assert.deepEqual(levelsAt(samples, sampleRate, [4.2, 4.4, 4.7, 7.2]), [0.1, 0, 0.2, 0.2])
  })
  await check('sends at most the configured number of phrases at once', async () => {
    const request = { ...compileScore(line([[0, 1], [2, 1], [4, 1], [6, 1]]), { splitAfter: [1, 2, 3], bpm: 120 }), bpm: 120, meter: [4, 4] }
    assert.equal(request.segments.length, 4)
    const together = levels(15)
    await renderTimeline(together, request, undefined, { concurrency: 2 })
    assert.equal(together.calls.length, 4)
    assert.equal(together.peak, 2)
    const one = levels(15)
    await renderTimeline(one, request, undefined, { concurrency: 1 })
    assert.equal(one.peak, 1)
  })
  await check('keeps the score order when answers arrive out of order', async () => {
    const request = { ...compileScore(line([[0, 1], [2, 1], [4, 1]]), { splitAfter: [1, 2], bpm: 120 }), bpm: 120, meter: [4, 4] }
    /** @type {((level: number) => void)[]} */
    const held = []
    const provider = {
      id: 'held', label: 'Held answers', calls: [], peak: 0,
      capabilities: () => ({ pcm: true }),
      synthesize(phrase) {
        this.calls.push(phrase)
        this.peak = Math.max(this.peak, this.calls.length)
        return new Promise((resolve) => {
          held.push((level) => {
            const seconds = phrase.notes.reduce((sum, note) => sum + note.dur, 0) * 60 / phrase.bpm
            resolve({ bytes: encodePcm(new Float32Array(Math.round(seconds * 1000)).fill(level), 1000), format: 'wav', seconds })
          })
        })
      },
    }
    const rendered = renderTimeline(provider, request, undefined, { concurrency: 3 })
    while (held.length < 3) await new Promise((resolve) => setTimeout(resolve, 1))
    // Answer last phrase first: the join must still follow the score.
    held[2](0.3)
    held[1](0.2)
    held[0](0.1)
    const { sampleRate, samples } = decodeWav((await rendered).bytes)
    assert.deepEqual(levelsAt(samples, sampleRate, [0.4, 0.9, 1.4, 1.9, 2.4]), [0.1, 0, 0.2, 0, 0.3])
  })
  await check('tries a phrase again when the failure says it is transient', async () => {
    const provider = levels()
    let attempts = 0
    const flaky = {
      ...provider,
      async synthesize(request, signal) {
        attempts += 1
        if (attempts === 2) throw Object.assign(new Error('busy'), { retryable: true, retryAfterMs: 0 })
        return provider.synthesize(request, signal)
      },
    }
    const result = await renderTimeline(flaky, whole, undefined, { concurrency: 1, retries: 2 })
    assert.equal(result.seconds, 7.6)
    // Phrase 1, then phrase 2 twice: only the failed phrase was sent again.
    assert.equal(attempts, 3)
    assert.deepEqual(provider.calls.map((call) => call.notes.filter((note) => note.note !== undefined).at(-1).note), [8, 12])
  })
  await check('does not send a phrase again when the failure is final', async () => {
    const provider = { id: 'final', label: 'Final', calls: 0, capabilities: () => ({ pcm: true }),
      async synthesize() { this.calls += 1; throw new Error('bad lyric') } }
    await assert.rejects(
      () => renderTimeline(provider, whole, undefined, { concurrency: 1, retries: 2 }),
      /phrase 1 of 2 \(notes 1-8\) could not be rendered: bad lyric/,
    )
    assert.equal(provider.calls, 1)
  })
  await check('says how many attempts a phrase took', async () => {
    const provider = { id: 'busy', label: 'Busy', calls: 0, capabilities: () => ({ pcm: true }),
      async synthesize() { this.calls += 1; throw Object.assign(new Error('busy'), { retryable: true, retryAfterMs: 0 }) } }
    await assert.rejects(
      () => renderTimeline(provider, whole, undefined, { concurrency: 1, retries: 2 }),
      /phrase 1 of 2 \(notes 1-8\) could not be rendered, after 3 attempts: busy/,
    )
    assert.equal(provider.calls, 3)
  })
  await check('stops the phrases still in flight when one can never succeed', async () => {
    const request = { ...compileScore(line([[0, 1], [2, 1], [4, 1], [6, 1]]), { splitAfter: [1, 2, 3], bpm: 120 }), bpm: 120, meter: [4, 4] }
    const provider = levels(10)
    const dying = {
      ...provider,
      async synthesize(request, signal) {
        if (request.notes.at(-1).note === 2) throw new Error('nope')
        return provider.synthesize(request, signal)
      },
    }
    await assert.rejects(
      () => renderTimeline(dying, request, undefined, { concurrency: 2, retries: 2 }),
      /phrase 2 of 4 \(notes 2-2\) could not be rendered: nope/,
    )
    // Phrase 1 was already in flight; phrase 4 is never sent.
    assert.deepEqual(provider.calls.map((call) => call.notes.at(-1).note), [1])
  })
  await check('reuses the phrases that came back when a render is tried again', async () => {
    const { createPhraseCache } = await import('../core/phrase-cache.js')
    const cache = createPhraseCache()
    const provider = levels()
    let failOnce = true
    const flaky = {
      ...provider,
      async synthesize(request, signal) {
        if (failOnce && request.notes.some((note) => note.note === 12)) {
          failOnce = false
          throw new Error('nope')
        }
        return provider.synthesize(request, signal)
      },
    }
    await assert.rejects(
      () => renderTimeline(flaky, whole, undefined, { concurrency: 1, retries: 0, cache }),
      /phrase 2 of 2 \(notes 9-12\) could not be rendered: nope/,
    )
    assert.equal(cache.size(), 1)
    const result = await renderTimeline(flaky, whole, undefined, { concurrency: 1, retries: 0, cache })
    const { sampleRate, samples } = decodeWav(result.bytes)
    assert.equal(result.seconds, 7.6)
    // Only the phrase that failed was sent again; the first one came from the cache.
    assert.deepEqual(provider.calls.map((call) => call.notes.filter((note) => note.note !== undefined).at(-1).note), [8, 12])
    assert.deepEqual(levelsAt(samples, sampleRate, [0.4, 5.1]), [0.1, 0.2])
  })
  await check('disk phrase cache lets a fresh-process retry skip already rendered phrases', async () => {
    const { createPhraseCache } = await import('../core/phrase-cache.js')
    const dir = mkdtempSync(join(tmpdir(), 'dclilt-phrase-cache-'))
    try {
      let failSecond = true
      const firstProvider = levels()
      const flaky = {
        ...firstProvider,
        async synthesize(request, signal) {
          if (failSecond && request.notes.some((note) => note.note === 12)) {
            failSecond = false
            throw Object.assign(new Error('HTTP 502 GPU sidecar'), { retryable: true })
          }
          return firstProvider.synthesize(request, signal)
        },
      }
      const cache1 = createPhraseCache({ dir })
      let failure
      await renderTimeline(flaky, whole, undefined, { concurrency: 1, retries: 0, cache: cache1 }).catch((error) => { failure = error })
      assert.ok(failure instanceof Error)
      assert.equal(failure.retryable, true, 'phraseFailure must preserve the transient retryable marker')
      assert.equal(firstProvider.calls.length, 1, 'run 1 rendered phrase 1 (phrase 2 threw before reaching the underlying synth)')

      // Simulate AstrBot's fresh Node subprocess: brand-new cache instance, same directory.
      const cache2 = createPhraseCache({ dir })
      const secondProvider = levels()
      await secondProvider.synthesize(whole) // consume level 0.1 so phrase 2 renders at level 0.2
      const beforeCalls = secondProvider.calls.length
      const result = await renderTimeline(secondProvider, whole, undefined, { concurrency: 1, retries: 0, cache: cache2 })
      assert.equal(secondProvider.calls.length - beforeCalls, 1, 'run 2 only synthesizes the missing phrase')
      assert.equal(secondProvider.calls.at(-1).notes.filter((note) => note.note !== undefined).at(-1).note, 12)
      const { sampleRate, samples } = decodeWav(result.bytes)
      assert.deepEqual(levelsAt(samples, sampleRate, [0.4, 5.1]), [0.1, 0.2], 'cached phrase 1 and fresh phrase 2 join at their score positions')

      // Expired disk entries are ignored and removed.
      const baseNow = Date.now()
      let clock = baseNow
      const timed = createPhraseCache({ dir, ttlMs: 1000, now: () => clock })
      timed.set('a'.repeat(64), { bytes: new Uint8Array([1, 2, 3]), format: 'wav', seconds: 0.1 })
      clock += 2000
      const timedFresh = createPhraseCache({ dir, ttlMs: 1000, now: () => clock })
      assert.equal(timedFresh.get('a'.repeat(64)), undefined)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  await check('a phrase signature follows the words and the notes', async () => {
    const { phraseSignature } = await import('../core/phrase-cache.js')
    const phrase = { notes: [{ midi: 60, start: 0, dur: 1, syllable: 'la', role: 'sing' }], lyrics: 'la', bpm: 120, meter: [4, 4], voice: 'v1' }
    const base = phraseSignature('mock', phrase)
    assert.equal(base, phraseSignature('mock', { ...phrase }))
    assert.notEqual(base, phraseSignature('dcsynth', phrase))
    assert.notEqual(base, phraseSignature('mock', { ...phrase, lyrics: 'lu', notes: [{ ...phrase.notes[0], syllable: 'lu' }] }))
    assert.notEqual(base, phraseSignature('mock', { ...phrase, voice: 'v2' }))
    assert.notEqual(base, phraseSignature('mock', { ...phrase, bpm: 100 }))
  })
  await check('WAV round-trips through 16-bit mono', () => {
    const { sampleRate, samples } = decodeWav(encodeWav([-1, -0.5, 0, 0.5, 1], 8000))
    assert.equal(sampleRate, 8000)
    assert.deepEqual([...samples].map((value) => Math.round(value * 100) / 100), [-1, -0.5, 0, 0.5, 1])
    assert.throws(() => decodeWav(new Uint8Array(44)), /not a RIFF\/WAVE file/)
    const source = encodeWav([0.25], 8000)
    const reordered = new Uint8Array(source.length)
    reordered.set(source.slice(0, 12), 0)
    reordered.set(source.slice(36), 12)
    reordered.set(source.slice(12, 36), 12 + (source.length - 36))
    const shuffled = decodeWav(reordered)
    assert.equal(shuffled.sampleRate, 8000)
    assert.equal(Math.round(shuffled.samples[0] * 100) / 100, 0.25, 'data may precede fmt')
  })

  console.log('\nlibrary')
  library.putSong(song)
  await check('round-trips a song', () => {
    assert.equal(library.getSong(song.id).title, 'Test Song')
    assert.equal(library.listSongs().length, 1)
  })
  await check('stores the score as an .osr and keeps only metadata and breaks in library.json', () => {
    const raw = JSON.parse(readFileSync(join(tempHome, 'svs', 'library.json'), 'utf8'))
    assert.equal(raw.version, 8)
    const record = raw.songs.find((entry) => entry.id === song.id)
    assert.equal(record.language, 'zh')
    assert.equal(record.notes, undefined)
    assert.equal(record.bpm, undefined)
    assert.equal(record.lines, undefined)
    assert.equal(record.score, undefined)
    assert.equal(record.formatVersion, 8)
    assert.equal(record.scorePath, `scores/${song.id}.osr`)
    assert.equal(record.noteCount, 12)
    assert.deepEqual(record.breaks, [8])
    const score = JSON.parse(readFileSync(join(tempHome, 'svs', record.scorePath), 'utf8'))
    assert.equal(score.version, 2)
    assert.equal(score.name, 'Test Song')
    assert.equal(score.tempo, 120)
    assert.equal(score.ticksPerBeat, 1000)
    assert.equal(score.tracks.length, 1)
    assert.equal(score.tracks[0].kind, 'vocal')
    const notes = vocalNotesOf(score)
    assert.equal(notes.length, 12)
    assert.equal(notes[0].id, 'n1')
    assert.equal(notes[0].start, 0)
    assert.equal(notes[0].length, 1000)
    assert.equal(notes[0].lyric, '晚')
    assert.equal(notes[0].pinyin, '')
    assert.equal(notes[0].groupId, 'n1')
    const stored = library.getSong(song.id)
    assert.equal(stored.bpm, 120)
    assert.deepEqual(stored.notes, song.notes)
    assert.deepEqual(stored.breaks, [8])
    assert.deepEqual(stored.lines, song.lines)
  })
  await check('appends and finds a variant', () => {
    library.addVariant(song.id, { id: 'v1', name: 'low', ops: [{ kind: 'transpose', range: 'p1', semitones: -2 }] })
    const stored = library.getSong(song.id)
    assert.equal(stored.variants.length, 1)
    assert.equal(library.findVariant(stored, 'v1').name, 'low')
  })
  const migrations = await import('../core/migrations.js')
  const canvasModule = await import('../core/canvas.js')
  const migrationRoot = join(tempHome, 'svs')
  const migrationLibraryPath = join(migrationRoot, 'library.json')
  const originalLibraryText = readFileSync(migrationLibraryPath, 'utf8')
  const legacyIds = new Set()
  let legacyCanvasKey = ''
  const cleanupMigrationArtifacts = () => {
    writeFileSync(migrationLibraryPath, originalLibraryText, 'utf8')
    for (const id of legacyIds) rmSync(join(migrationRoot, 'scores', `${id}.osr`), { force: true })
    legacyIds.clear()
    if (legacyCanvasKey !== '') {
      rmSync(join(migrationRoot, 'canvas', `${legacyCanvasKey}.json`), { force: true })
      rmSync(join(migrationRoot, 'canvas', `${legacyCanvasKey}.osr`), { force: true })
      legacyCanvasKey = ''
    }
    rmSync(join(migrationRoot, 'backups'), { recursive: true, force: true })
    rmSync(join(migrationRoot, 'quarantine'), { recursive: true, force: true })
    rmSync(join(migrationRoot, 'migration-report.json'), { force: true })
  }
  const legacyRecord = (id, extra = {}) => ({
    id,
    title: song.title,
    intro: '',
    language: 'zh',
    source: JSON.parse(JSON.stringify(song.source)),
    candidate: { id: 't1c0', label: 'Vocal' },
    meter: [4, 4],
    annotations: [],
    variants: [],
    manual: {},
    ...extra,
  })
  // A version-1 flat ScoreDoc: tick positions, lyric per note.
  const flatLegacyScore = () => ({
    version: 1,
    name: song.title,
    tempo: 120,
    ticksPerBeat: 1000,
    notes: JSON.parse(JSON.stringify(vocalNotesOf(song.score))),
  })

  await check('startup migration is a cheap no-op for a v8 library with no report', () => {
    assert.deepEqual(migrations.readMigrationStatus(), { pending: 0 })
    const result = migrations.runStartupMigrations()
    assert.equal(result.skipped, true)
    assert.equal(existsSync(join(migrationRoot, 'migration-report.json')), false)
  })
  await check('startup unlinks legacy source.sha256 and removes sources/ only on writable starts', () => {
    const id = 'sq_lgunlink'
    legacyIds.add(id)
    const template = JSON.parse(originalLibraryText).songs[0]
    const legacySourceSha = 'c'.repeat(64)
    const record = {
      ...template,
      id,
      scorePath: `scores/${id}.osr`,
      source: { ...template.source, name: 'legacy.mid', sha256: legacySourceSha },
    }
    const legacySources = join(migrationRoot, 'sources')
    try {
      writeFileSync(join(migrationRoot, 'scores', `${id}.osr`), readFileSync(join(migrationRoot, template.scorePath)))
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 8, songs: [record] }), 'utf8')
      mkdirSync(legacySources, { recursive: true })
      writeFileSync(join(legacySources, `${legacySourceSha}.mid`), Buffer.from('legacy-midi'))
      const before = readFileSync(migrationLibraryPath, 'utf8')
      const readonly = migrations.runStartupMigrations({ retryQuarantine: false })
      assert.equal(readonly.skipped, true, 'read-only start leaves legacy source cleanup untouched')
      assert.equal(existsSync(legacySources), true)
      assert.equal(readFileSync(migrationLibraryPath, 'utf8'), before)

      const cleaned = migrations.runStartupMigrations()
      assert.notEqual(cleaned.skipped, true)
      assert.equal(existsSync(legacySources), false)
      const manifest = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.equal(manifest.songs.length, 1)
      assert.equal(manifest.songs[0].source.sha256, undefined)
      assert.equal(manifest.songs[0].source.name, 'legacy.mid')
      assert.equal(library.getSong(id).title, record.title)
      assert.equal(migrations.runStartupMigrations().skipped, true, 'cleanup is a one-time no-op afterwards')
    } finally {
      rmSync(legacySources, { recursive: true, force: true })
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a version-1 library to 1-based lines and v8 storage', () => {
    legacyIds.add('sq_lgv1')
    const legacy = {
      version: 1,
      songs: [legacyRecord('sq_lgv1', {
        notes: song.notes,
        bpm: 120,
        phrases: song.lines.map((line, index) => ({ ...line, i: index })),
        variants: [{ id: 'v9', name: 'legacy', ops: [{ kind: 'transpose', range: 'p0..p1', semitones: 1 }] }],
      })],
    }
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify(legacy), 'utf8')
      const result = migrations.runStartupMigrations()
      assert.equal(result.fromVersion, 1)
      assert.equal(result.backup, 'backups/library.v1.json')
      assert.deepEqual(result.migrated.map((entry) => entry.id), ['sq_lgv1'])
      assert.deepEqual(result.failed, [])
      assert.equal(readFileSync(join(migrationRoot, 'backups', 'library.v1.json'), 'utf8'), JSON.stringify(legacy))
      const raw = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.equal(raw.version, 8)
      assert.equal(raw.songs.length, 1)
      assert.equal(raw.songs[0].formatVersion, 8)
      assert.equal(raw.songs[0].scorePath, 'scores/sq_lgv1.osr')
      assert.equal(raw.songs[0].score, undefined)
      assert.equal(raw.songs[0].phrases, undefined)
      const migrated = library.getSong('sq_lgv1')
      assert.equal(migrated.lines[0].i, 1)
      assert.equal(migrated.lines[1].i, 2)
      assert.equal(migrated.variants[0].ops[0].range, 'p1..p2')
      assert.equal(migrated.intro, '')
      assert.deepEqual(migrated.annotations, [])
      assert.equal(typeof migrated.createdAt, 'string')
      assert.equal(migrated.segmentation.mode, 'gap')
      assert.equal(migrated.phrases, undefined)
      const osr = JSON.parse(readFileSync(join(migrationRoot, 'scores', 'sq_lgv1.osr'), 'utf8'))
      assert.equal(osr.version, 2)
      assert.equal(osr.tracks.length, 1)
      assert.equal(vocalNotesOf(osr).length, 12)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a version-2 library from phrases to lines', () => {
    legacyIds.add('sq_lgv2')
    const legacy = {
      version: 2,
      songs: [legacyRecord('sq_lgv2', { notes: song.notes, bpm: 120, phrases: song.lines })],
    }
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify(legacy), 'utf8')
      migrations.runStartupMigrations()
      const migrated = library.getSong('sq_lgv2')
      assert.equal(migrated.lines.length, 2)
      assert.equal(migrated.lines[0].i, 1)
      assert.equal(migrated.phrases, undefined)
      assert.equal(migrated.segmentation.mode, 'gap')
      assert.equal(migrated.segmentation.gapBeats, 1.5)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a version-4 library from beat notes to a StudioDoc v2 .osr', () => {
    legacyIds.add('sq_lgv4')
    const legacyNotes = song.notes
    const legacy = {
      version: 4,
      songs: [legacyRecord('sq_lgv4', { notes: legacyNotes, bpm: 120, lines: song.lines })],
    }
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify(legacy), 'utf8')
      migrations.runStartupMigrations()
      const migrated = library.getSong('sq_lgv4')
      assert.equal(migrated.score.version, 2)
      assert.equal(migrated.score.name, 'Test Song')
      assert.equal(migrated.score.tempo, 120)
      assert.equal(migrated.score.ticksPerBeat, 1000)
      assert.equal(vocalNotesOf(migrated.score).length, 12)
      assert.equal(vocalNotesOf(migrated.score)[0].lyric, '晚')
      assert.equal(migrated.bpm, 120)
      assert.deepEqual(migrated.notes, legacyNotes)
      assert.deepEqual(migrated.breaks, [8])
      assert.deepEqual(migrated.lines.map((line) => [line.first, line.last]), [[0, 7], [8, 11]])
      const raw = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.equal(raw.version, 8)
      assert.equal(raw.songs[0].score, undefined)
      assert.equal(raw.songs[0].notes, undefined)
      assert.equal(raw.songs[0].bpm, undefined)
      assert.equal(raw.songs[0].lines, undefined)
      assert.equal(raw.songs[0].scorePath, 'scores/sq_lgv4.osr')
      assert.deepEqual(raw.songs[0].breaks, [8])
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a version-5 library from materialized lines to breaks', () => {
    legacyIds.add('sq_lgv5')
    const legacy = {
      version: 5,
      songs: [legacyRecord('sq_lgv5', { score: flatLegacyScore(), lines: song.lines })],
    }
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify(legacy), 'utf8')
      migrations.runStartupMigrations()
      const migrated = library.getSong('sq_lgv5')
      assert.deepEqual(migrated.breaks, [8])
      assert.deepEqual(migrated.lines.map((line) => line.first), [0, 8])
      const raw = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.equal(raw.version, 8)
      assert.equal(raw.songs[0].score, undefined)
      assert.equal(raw.songs[0].lines, undefined)
      assert.equal(raw.songs[0].scorePath, 'scores/sq_lgv5.osr')
      assert.deepEqual(raw.songs[0].breaks, [8])
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a version-6 library by defaulting the song language to zh', () => {
    legacyIds.add('sq_lgv6')
    const record = legacyRecord('sq_lgv6', { score: flatLegacyScore(), breaks: [8] })
    delete record.language
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 6, songs: [record] }), 'utf8')
      migrations.runStartupMigrations()
      const migrated = library.getSong('sq_lgv6')
      assert.equal(migrated.language, 'zh')
      assert.equal(migrated.score.tracks[0].language, 'zh')
      const raw = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.equal(raw.version, 8)
      assert.equal(raw.songs[0].language, 'zh')
      assert.equal(raw.songs[0].formatVersion, 8)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a version-7 library into an external StudioDoc v2 .osr', () => {
    legacyIds.add('sq_lgv7')
    const record = legacyRecord('sq_lgv7', { score: flatLegacyScore(), breaks: [8], language: 'zh' })
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 7, songs: [record] }), 'utf8')
      const result = migrations.runStartupMigrations()
      assert.equal(result.fromVersion, 7)
      assert.equal(result.backup, 'backups/library.v7.json')
      assert.deepEqual(result.migrated.map((entry) => entry.id), ['sq_lgv7'])
      const osrPath = join(migrationRoot, 'scores', 'sq_lgv7.osr')
      assert.equal(existsSync(osrPath), true)
      const osr = JSON.parse(readFileSync(osrPath, 'utf8'))
      assert.equal(osr.version, 2)
      assert.equal(osr.name, 'Test Song')
      assert.equal(osr.tempo, 120)
      assert.equal(osr.ticksPerBeat, 1000)
      assert.equal(osr.tracks.length, 1)
      assert.equal(osr.tracks[0].kind, 'vocal')
      assert.equal(vocalNotesOf(osr).length, 12)
      const raw = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.equal(raw.version, 8)
      assert.equal(raw.songs[0].score, undefined)
      assert.equal(raw.songs[0].scorePath, 'scores/sq_lgv7.osr')
      assert.equal(raw.songs[0].noteCount, 12)
      assert.equal(raw.songs[0].formatVersion, 8)
      const migrated = library.getSong('sq_lgv7')
      assert.equal(migrated.bpm, 120)
      assert.equal(migrated.notes.length, 12)
      assert.deepEqual(migrated.notes, song.notes)
      assert.equal(migrated.durationSec, song.durationSec)
      const status = migrations.readMigrationStatus()
      assert.equal(status.pending, 0)
      assert.equal(status.reportPath, 'migration-report.json')
      assert.equal(status.backup, 'backups/library.v7.json')
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('projects lines, notes and bpm from the canonical score with no write-back', () => {
    const copy = library.copySong(song.id, { title: 'Projection' })
    try {
      const record = library.getSong(copy.id)
      assert.deepEqual(record.breaks, [8])
      assert.equal(record.lines.length, 2)
      record.score = {
        ...record.score,
        tempo: 90,
        tracks: record.score.tracks.map((track) => track.kind === 'vocal'
          ? { ...track, notes: track.notes.map((note, index) => (index === 0 ? { ...note, midi: 72, lyric: '啦' } : note)) }
          : track),
      }
      assert.equal(record.bpm, 90)
      assert.equal(record.notes[0].pitch, 'C5')
      assert.equal(record.lines[0].pitches[0], 72)
      assert.equal(record.lines[0].lyric[0], '啦')
      assert.equal(record.lines[1].lyric[0], song.lines[1].lyric[0])
      assert.throws(() => { record.notes = [] }, TypeError)
      assert.throws(() => { record.bpm = 100 }, TypeError)
      library.putSong(record)
      const raw = JSON.parse(readFileSync(join(tempHome, 'svs', 'library.json'), 'utf8'))
      const stored = raw.songs.find((entry) => entry.id === copy.id)
      assert.equal(stored.lines, undefined)
      assert.equal(stored.notes, undefined)
      assert.equal(stored.bpm, undefined)
      assert.equal(stored.score, undefined)
      assert.equal(stored.formatVersion, 8)
      assert.equal(stored.scorePath, `scores/${copy.id}.osr`)
      assert.deepEqual(stored.breaks, [8])
      assert.equal(stored.durationSec, 9.3)
      const osr = JSON.parse(readFileSync(join(tempHome, 'svs', stored.scorePath), 'utf8'))
      assert.equal(osr.tempo, 90)
      assert.equal(vocalNotesOf(osr)[0].midi, 72)
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('quarantines a broken legacy song and retries it on the next start', () => {
    legacyIds.add('sq_lgok')
    legacyIds.add('sq_lgbad')
    const good = legacyRecord('sq_lgok', { score: flatLegacyScore(), breaks: [8] })
    const badScore = flatLegacyScore()
    badScore.notes = badScore.notes.map((note, index) => (index === 3 ? { ...note, midi: 999 } : note))
    const bad = legacyRecord('sq_lgbad', { score: badScore, breaks: [8] })
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 7, songs: [good, bad] }), 'utf8')
      const first = migrations.runStartupMigrations()
      assert.deepEqual(first.migrated.map((entry) => entry.id), ['sq_lgok'])
      assert.equal(first.failed.length, 1)
      assert.equal(first.failed[0].id, 'sq_lgbad')
      assert.match(first.failed[0].reason, /MIDI|音高/)
      const raw = JSON.parse(readFileSync(migrationLibraryPath, 'utf8'))
      assert.deepEqual(raw.songs.map((entry) => entry.id), ['sq_lgok'])
      assert.equal(library.getSong('sq_lgbad'), undefined)
      const quarantinePath = join(migrationRoot, 'quarantine', 'sq_lgbad.json')
      const quarantine = JSON.parse(readFileSync(quarantinePath, 'utf8'))
      assert.equal(quarantine.id, 'sq_lgbad')
      assert.equal(quarantine.sourceVersion, 7)
      assert.equal(quarantine.song.id, 'sq_lgbad')
      let status = migrations.readMigrationStatus()
      assert.equal(status.pending, 1)
      assert.equal(status.pendingSongs, 1)
      // A later 0.3.x patch fixes the converter; the next start retries quarantine files.
      quarantine.song.score.notes[3].midi = 64
      writeFileSync(quarantinePath, JSON.stringify(quarantine), 'utf8')
      const second = migrations.runStartupMigrations()
      assert.deepEqual(second.migrated.map((entry) => entry.id), ['sq_lgbad'])
      assert.deepEqual(second.failed, [])
      assert.equal(second.backup, 'backups/library.v7.json', 'later starts keep the original backup pointer')
      assert.equal(second.fromVersion, 7)
      assert.equal(existsSync(quarantinePath), false)
      assert.equal(library.getSong('sq_lgbad').title, 'Test Song')
      status = migrations.readMigrationStatus()
      assert.equal(status.pending, 0)
      assert.equal(status.backup, 'backups/library.v7.json')
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('migrates a legacy session canvas to .osr, clearing snapshots and keeping a backup', () => {
    legacyCanvasKey = canvasModule.sessionKey('legacy-session')
    const legacyCanvas = {
      session: 'legacy-session',
      title: '旧画布',
      bpm: 88,
      meter: [4, 4],
      language: 'zh',
      notes: song.notes.slice(0, 4),
      breaks: [2],
      tags: ['A', 'B'],
      snapshots: [{ label: 'snap', at: '2026-01-01T00:00:00.000Z', notes: song.notes.slice(0, 2) }],
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    try {
      mkdirSync(join(migrationRoot, 'canvas'), { recursive: true })
      writeFileSync(join(migrationRoot, 'canvas', `${legacyCanvasKey}.json`), JSON.stringify(legacyCanvas), 'utf8')
      const result = migrations.runStartupMigrations()
      assert.deepEqual(result.canvas.migrated.map((entry) => entry.file), [`canvas/${legacyCanvasKey}.json`])
      assert.deepEqual(result.canvas.failed, [])
      assert.equal(
        readFileSync(join(migrationRoot, 'backups', 'canvas', `${legacyCanvasKey}.json`), 'utf8'),
        JSON.stringify(legacyCanvas),
      )
      const manifest = JSON.parse(readFileSync(join(migrationRoot, 'canvas', `${legacyCanvasKey}.json`), 'utf8'))
      assert.equal(manifest.version, 2)
      assert.equal(manifest.scorePath, `canvas/${legacyCanvasKey}.osr`)
      assert.deepEqual(manifest.snapshots, [])
      assert.deepEqual(manifest.breaks, [2])
      assert.deepEqual(manifest.tags, ['A', 'B'])
      assert.equal(manifest.bpm, 88)
      const osr = JSON.parse(readFileSync(join(migrationRoot, 'canvas', `${legacyCanvasKey}.osr`), 'utf8'))
      assert.equal(osr.version, 2)
      assert.equal(osr.tempo, 88)
      assert.equal(osr.name, '旧画布')
      assert.equal(vocalNotesOf(osr).length, 4)
      const state = canvasModule.readCanvas('legacy-session')
      assert.equal(state.title, '旧画布')
      assert.equal(state.notes.length, 4)
      assert.equal(state.notes[0].syllable, '晚')
      assert.equal(state.notes[0].pinyin, '')
      assert.equal(state.snapshots.length, 0)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('library refuses score paths outside scores/ and missing or non-v2 .osr files', () => {
    const manifest = JSON.parse(originalLibraryText)
    const base = manifest.songs[0]
    const writeWith = (song) => writeFileSync(migrationLibraryPath, JSON.stringify({ version: 8, songs: [song] }), 'utf8')
    try {
      writeWith({ ...base, id: 'sq_escape', scorePath: 'canvas/other.osr' })
      assert.throws(() => library.getSong('sq_escape'), /scores\/<name>\.osr|scorePath/)
      writeWith({ ...base, id: 'sq_traverse', scorePath: 'scores/../escape.osr' })
      assert.throws(() => library.getSong('sq_traverse'), /parent segments|scorePath/)
      writeWith({ ...base, id: 'sq_missing_osr', scorePath: 'scores/sq_missing_osr.osr' })
      assert.throws(() => library.getSong('sq_missing_osr'), /乐谱文件不存在/)
      writeFileSync(
        join(migrationRoot, 'scores', 'sq_old.osr'),
        JSON.stringify({ version: 1, name: 'old', tempo: 120, ticksPerBeat: 1000, notes: [] }),
        'utf8',
      )
      writeWith({ ...base, id: 'sq_old', scorePath: 'scores/sq_old.osr' })
      assert.throws(() => library.getSong('sq_old'), /乐谱文件损坏/)
    } finally {
      rmSync(join(migrationRoot, 'scores', 'sq_old.osr'), { force: true })
      writeFileSync(migrationLibraryPath, originalLibraryText, 'utf8')
    }
  })
  await check('quarantine retries keep the report stable, leave library.json alone and are skipped by read-only starts', async () => {
    legacyIds.add('sq_lgkeep')
    const record = legacyRecord('sq_lgkeep', { score: flatLegacyScore(), breaks: [8] })
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 7, songs: [record] }), 'utf8')
      const migrated = migrations.runStartupMigrations()
      assert.equal(migrated.backup, 'backups/library.v7.json')
      const libraryAfterMigrate = readFileSync(migrationLibraryPath, 'utf8')
      const quarantineDir = join(migrationRoot, 'quarantine')
      mkdirSync(quarantineDir, { recursive: true })
      const stuckPath = join(quarantineDir, 'sq_stuck.json')
      writeFileSync(stuckPath, JSON.stringify({
        id: 'sq_stuck',
        title: '卡住的旧曲',
        sourceVersion: 7,
        reason: 'old failure',
        quarantinedAt: '2026-01-01T00:00:00.000Z',
        song: { id: 'sq_stuck', title: '卡住的旧曲', score: { version: 1, name: 'x', tempo: 120, ticksPerBeat: 1000, notes: [{ midi: 999, start: 0, length: 1000, lyric: '啊' }] } },
      }), 'utf8')
      const first = migrations.runStartupMigrations()
      assert.equal(first.failed.length, 1)
      assert.equal(first.backup, 'backups/library.v7.json', 'the backup pointer survives later starts')
      assert.equal(first.fromVersion, 7)
      assert.equal(readFileSync(migrationLibraryPath, 'utf8'), libraryAfterMigrate, 'a failed retry must not rewrite library.json')
      const reportPath = join(migrationRoot, 'migration-report.json')
      const reportText = readFileSync(reportPath, 'utf8')
      assert.match(reportText, /"backup": "backups\/library\.v7\.json"/)
      const reportJson = JSON.parse(reportText)
      assert.deepEqual(reportJson.migrated.map((entry) => entry.id), ['sq_lgkeep'], 'a later start keeps the earlier migration list')
      assert.deepEqual(reportJson.canvas.migrated, [], 'an empty canvas list stays empty')
      const stuckTextAfterFirst = readFileSync(stuckPath, 'utf8')
      await new Promise((resolve) => setTimeout(resolve, 5))
      const second = migrations.runStartupMigrations()
      assert.equal(second.failed.length, 1)
      assert.equal(readFileSync(reportPath, 'utf8'), reportText, 'an unchanged retry result must not rewrite the report')
      assert.equal(readFileSync(stuckPath, 'utf8'), stuckTextAfterFirst, 'an unchanged quarantine wrapper must not be rewritten')
      // Read-only starts never take the lock or retry quarantine files.
      const readonly = migrations.runStartupMigrations({ retryQuarantine: false })
      assert.equal(readonly.skipped, true)
      assert.equal(readonly.pending, 1)
      assert.equal(existsSync(join(migrationRoot, '.migration.lock')), false)
      assert.equal(existsSync(stuckPath), true)
      // A stale lock (its holder timestamp expired) is taken over instead of blocking startup.
      writeFileSync(join(migrationRoot, '.migration.lock'), JSON.stringify({ pid: 1, token: 'stale', at: Date.now() - 600_000 }), 'utf8')
      const afterStale = migrations.runStartupMigrations()
      assert.equal(afterStale.skipped, undefined)
      assert.equal(existsSync(join(migrationRoot, '.migration.lock')), false)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('a quarantined song whose id matches a live song never overwrites the live score', () => {
    legacyIds.add('sq_lgclash')
    const record = legacyRecord('sq_lgclash', { score: flatLegacyScore(), breaks: [8] })
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 7, songs: [record] }), 'utf8')
      migrations.runStartupMigrations()
      const osrPath = join(migrationRoot, 'scores', 'sq_lgclash.osr')
      const live = JSON.parse(readFileSync(osrPath, 'utf8'))
      vocalNotesOf(live)[0].midi = 72
      writeFileSync(osrPath, JSON.stringify(live), 'utf8')
      const staleScore = flatLegacyScore()
      staleScore.notes = staleScore.notes.map((note) => ({ ...note, midi: 60 }))
      mkdirSync(join(migrationRoot, 'quarantine'), { recursive: true })
      const qPath = join(migrationRoot, 'quarantine', 'sq_lgclash.json')
      writeFileSync(qPath, JSON.stringify({
        id: 'sq_lgclash',
        title: '旧副本',
        sourceVersion: 7,
        reason: '旧数据待恢复',
        quarantinedAt: '2026-01-01T00:00:00.000Z',
        song: legacyRecord('sq_lgclash', { score: staleScore, breaks: [8] }),
      }), 'utf8')
      const result = migrations.runStartupMigrations()
      assert.deepEqual(result.migrated.map((entry) => entry.id), ['sq_lgclash'], 'no new migration is recorded; the earlier list stays')
      assert.equal(result.failed.length, 1)
      assert.match(result.failed[0].reason, /冲突/)
      assert.equal(existsSync(qPath), true, 'the quarantined file stays for manual recovery')
      const osrAfter = JSON.parse(readFileSync(osrPath, 'utf8'))
      assert.equal(vocalNotesOf(osrAfter)[0].midi, 72, 'the live score is untouched')
      assert.equal(library.getSong('sq_lgclash').notes[0].midi, 72)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('two failing legacy records with the same id are quarantined as separate files', () => {
    legacyIds.add('sq_lgtwice')
    const scoreA = flatLegacyScore()
    scoreA.notes = scoreA.notes.map((note, index) => (index === 0 ? { ...note, midi: 999 } : note))
    const scoreB = flatLegacyScore()
    scoreB.notes = scoreB.notes.map((note, index) => (index === 1 ? { ...note, midi: 900 } : note))
    const first = legacyRecord('sq_lgtwice', { score: scoreA, breaks: [8], title: '坏曲 A' })
    const second = legacyRecord('sq_lgtwice', { score: scoreB, breaks: [8], title: '坏曲 B' })
    try {
      writeFileSync(migrationLibraryPath, JSON.stringify({ version: 7, songs: [first, second] }), 'utf8')
      const result = migrations.runStartupMigrations()
      assert.equal(result.failed.length, 2)
      const files = readdirSync(join(migrationRoot, 'quarantine')).filter((name) => name.startsWith('sq_lgtwice'))
      assert.equal(files.length, 2, 'both failures keep their own file')
      const titles = files
        .map((name) => JSON.parse(readFileSync(join(migrationRoot, 'quarantine', name), 'utf8')).title)
        .sort()
      assert.deepEqual(titles, ['坏曲 A', '坏曲 B'])
      assert.equal(existsSync(join(migrationRoot, 'scores', 'sq_lgtwice.osr')), false)
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('canvas save round-trips StudioNote ids and extension fields', () => {
    legacyCanvasKey = canvasModule.sessionKey('canvas-extension-keep')
    try {
      const state = canvasModule.createCanvas({ session: 'canvas-extension-keep', title: '扩展字段', bpm: 90, language: 'zh' })
      state.notes = [
        { midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: '风', pinyin: 'feng', groupId: 'g1' },
        { midi: 62, pitch: 'D4', start: 1, dur: 1, syllable: '雨', pinyin: 'yu', groupId: 'g2' },
      ]
      canvasModule.writeCanvas(state)
      const osrPath = join(migrationRoot, 'canvas', `${legacyCanvasKey}.osr`)
      const osr = JSON.parse(readFileSync(osrPath, 'utf8'))
      const notes = vocalNotesOf(osr)
      notes[0].id = 'custom-1'
      notes[0].syllable = { phonemes: ['f', 'eng'] }
      writeFileSync(osrPath, JSON.stringify(osr), 'utf8')
      const reopened = canvasModule.readCanvas('canvas-extension-keep')
      assert.equal(reopened.notes[0].syllable, '风')
      reopened.notes[1].pinyin = 'yv'
      canvasModule.writeCanvas(reopened)
      const kept = vocalNotesOf(JSON.parse(readFileSync(osrPath, 'utf8')))
      assert.equal(kept[0].id, 'custom-1', 'the note id survives a canvas save')
      assert.deepEqual(kept[0].syllable, { phonemes: ['f', 'eng'] }, 'the structured syllable spec survives')
      assert.equal(kept[0].lyric, '风')
      assert.equal(kept[1].pinyin, 'yv')
      assert.equal(kept[1].lyric, '雨')
    } finally {
      cleanupMigrationArtifacts()
    }
  })
  await check('persistedSong keeps breaks on manifest records without noteCount and composeSummary reads manifest shapes', async () => {
    const { persistedSong } = await import('../core/document.js')
    const { composeSummary } = await import('../core/compose.js')
    const manifestOnly = { id: 'sq_metaonly', formatVersion: 8, scorePath: 'scores/sq_metaonly.osr', breaks: [4, 8], title: 'meta' }
    const persisted = persistedSong(manifestOnly)
    assert.deepEqual(persisted.breaks, [4, 8])
    assert.equal(persisted.noteCount, 0)
    const summary = composeSummary({ song: manifestOnly, created: false, warnings: [] })
    assert.equal(summary.lines, 3)
    assert.equal(summary.notes, 0)
  })

  console.log('\npiano workbench core')
  const workspace = await import('../core/score-workspace.js')
  const segmentRender = await import('../core/segment-render.js')
  const fileLock = await import('../core/file-lock.js')
  const docModel = await import('../web/editor-src/doc-model.js')
  const editorBackendModule = await import('../web/editor-src/backend.js')
  const { decodeWav: decodeWavPcm } = await import('../core/wav.js')
  const {
    emptyCurves: omniEmptyCurves, defaultCurveStep: omniDefaultCurveStep,
    resolveTimeline: omniResolveTimeline, splitSegments: omniSplitSegments, buildSegmentPayloadDetailed: omniBuildSegmentPayloadDetailed,
  } = await import('@yungui/omni-score')

  await check('file-lock supports reentrant sync sections and times out on a live foreign lock', () => {
    const lockPath = join(tempHome, 'locks', 'unit-test.lock')
    const nested = fileLock.withFileLock(lockPath, () => fileLock.withFileLock(lockPath, () => 42))
    assert.equal(nested, 42)
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'other', at: Date.now() }), 'utf8')
    try {
      assert.throws(
        () => fileLock.withFileLock(lockPath, () => 'nope', { timeoutMs: 80, staleMs: 60_000 }),
        (error) => error.code === 'busy' && /写锁超时/.test(error.message) && !error.message.includes(lockPath),
      )
    } finally {
      rmSync(lockPath, { force: true })
    }
  })

  await check('canvas list and read-by-key never re-hash key or leak session/snapshots', () => {
    const sessionA = 'piano-ws-session-A'
    const sessionB = '中文会话:群:99887766'
    const keys = [canvasModule.sessionKey(sessionA), canvasModule.sessionKey(sessionB)]
    try {
      for (const [session, title] of [[sessionA, '甲画布'], [sessionB, '乙画布']]) {
        const state = canvasModule.createCanvas({ session, title, bpm: 95 })
        state.notes = [0, 1, 2, 3].map((i) => ({ midi: 60 + i, start: i, dur: 1, syllable: `s${i}` }))
        state.breaks = [2]
        state.tags = ['主歌', '副歌']
        canvasModule.writeCanvas(state)
      }
      const listed = canvasModule.listCanvases().filter((item) => keys.includes(item.key))
      assert.equal(listed.length, 2)
      for (const item of listed) {
        assert.ok(!('session' in item) && !('snapshots' in item) && !('score' in item))
        assert.equal(item.noteCount, 4)
      }
      const loaded = canvasModule.readCanvasByKey(keys[1])
      assert.equal(loaded.key, keys[1])
      assert.equal(loaded.title, '乙画布')
      assert.throws(() => canvasModule.readCanvasByKey('../escape'), (error) => error.code === 'invalid')
      assert.equal(canvasModule.readCanvasByKey('no_such_canvas_key'), null)

      writeFileSync(join(migrationRoot, 'canvas', 'corrupt_canvas.json'), '{broken json', 'utf8')
      keys.push('corrupt_canvas')
      const withBroken = canvasModule.listCanvases().find((item) => item.key === 'corrupt_canvas')
      assert.ok(withBroken && typeof withBroken.error === 'string' && withBroken.error !== '')
      assert.ok(!withBroken.error.includes(migrationRoot), 'canvas list errors must not leak host paths')
    } finally {
      for (const key of keys) {
        rmSync(join(migrationRoot, 'canvas', `${key}.json`), { force: true })
        rmSync(join(migrationRoot, 'canvas', `${key}.osr`), { force: true })
      }
    }
  })

  await check('saveCanvasDocument writes StudioDoc directly, remaps breaks/tags by note id and rejects stale saves atomically', () => {
    const session = 'piano-ws-canvas-save'
    const key = canvasModule.sessionKey(session)
    try {
      const state = canvasModule.createCanvas({ session, title: '草稿', bpm: 90 })
      state.notes = [0, 1, 2, 3].map((i) => ({ midi: 60 + i, start: i, dur: 1, syllable: `w${i}`, groupId: `g${i}` }))
      state.breaks = [2]
      state.tags = ['A', 'B']
      canvasModule.writeCanvas(state)

      const view = workspace.loadCanvasDocument(key)
      assert.ok(!('session' in view.canvas) && !('snapshots' in view.canvas))
      const doc = structuredClone(view.score)
      doc.tracks[0].notes[2].midi = 79
      // Insert a note just before old line 2's first note (index 2, tick 2000).
      doc.tracks[0].notes.push({ id: 'inserted_before_p2', start: 1500, length: 500, midi: 61, lyric: 'na', pinyin: '', groupId: 'inserted_before_p2' })
      doc.tracks.push({ id: 'extra-vocal', kind: 'vocal', name: '副轨', notes: [], curves: omniEmptyCurves(omniDefaultCurveStep(1000)) })
      const saved = workspace.saveCanvasDocument(key, { score: doc, expectedUpdatedAt: view.updatedAt, title: '钢琴窗新标题' })
      assert.equal(saved.canvas.title, '钢琴窗新标题')
      assert.equal(saved.canvas.noteCount, 5)
      assert.equal(saved.score.tracks.length, 1)
      assert.equal(saved.score.tracks[0].id, 'vt_main')
      // Sorted notes: old 0 (1000), ins(1500), old1(2000), old2(3000, midi 79) -> n3 at index 2? Let's compute exact below.
      const disk = canvasModule.readCanvasByKey(key)
      const diskNotes = disk.score.tracks[0].notes
      assert.equal(diskNotes.find((n) => n.id === 'inserted_before_p2')?.midi, 61)
      assert.equal(diskNotes.some((n) => n.midi === 79), true, 'edited pitch must not be clobbered by _canvasNotes')
      const idOfOldIndex2 = view.score.tracks[0].notes[2].id
      const newIndexOfOldLine2 = diskNotes.findIndex((n) => n.id === idOfOldIndex2)
      assert.deepEqual(saved.canvas.breaks, [newIndexOfOldLine2])
      assert.deepEqual(saved.canvas.tags, ['A', 'B'])

      // Stale expectedUpdatedAt -> conflict, bytes untouched on disk.
      const osrPath = join(migrationRoot, 'canvas', `${key}.osr`)
      const jsonPath = join(migrationRoot, 'canvas', `${key}.json`)
      const beforeOsr = readFileSync(osrPath, 'utf8')
      const beforeJson = readFileSync(jsonPath, 'utf8')
      assert.throws(
        () => workspace.saveCanvasDocument(key, { score: doc, expectedUpdatedAt: view.updatedAt }),
        (error) => error.code === 'conflict',
      )
      assert.throws(
        () => workspace.saveCanvasDocument(key, { score: doc }),
        (error) => error.code === 'invalid',
      )
      assert.equal(readFileSync(osrPath, 'utf8'), beforeOsr)
      assert.equal(readFileSync(jsonPath, 'utf8'), beforeJson)

      // Legacy writeCanvas interleaving still works after full-doc save.
      const reopened = canvasModule.readCanvas(session)
      reopened.title = '工具再改一次'
      canvasModule.writeCanvas(reopened)
      assert.equal(canvasModule.readCanvasByKey(key).title, '工具再改一次')
    } finally {
      rmSync(join(migrationRoot, 'canvas', `${key}.json`), { force: true })
      rmSync(join(migrationRoot, 'canvas', `${key}.osr`), { force: true })
    }
  })

  await check('saveSongScore persists full doc, strips extra tracks and remaps breaks/annotations by surviving note id', async () => {
      const docModule = await import('../core/document.js')
      const scoreDoc = docModule.createScoreDoc({
        name: '整谱编辑曲', tempo: 120, language: 'zh',
        notes: [0, 1, 2, 3, 4].map((i) => ({ id: `keep_n${i}`, start: i * 1000, length: 1000, midi: 60 + i, lyric: `yin${i}` })),
      })
      scoreDoc.tracks[0].notes[2].groupId = 'melisma-keep'
      scoreDoc.tracks.push({ id: 'harmony', kind: 'vocal', name: '和声', notes: [], curves: omniEmptyCurves(omniDefaultCurveStep(1000)) })
      const now = new Date().toISOString()
      const id = 'sq_piano_ws_test'
      library.putSong({
        id, title: '整谱编辑曲', intro: '简介', language: 'zh', score: scoreDoc, breaks: [2],
        annotations: [{ id: 'an_ws0001', line: 2, kind: 'sing', text: '第二行提示' }], meter: [4, 4],
        createdAt: now, updatedAt: now, manual: {}, formatVersion: 8, scorePath: `scores/${id}.osr`,
      })
      try {
        const current = library.getSong(id)
        const nextDoc = structuredClone(current.score)
        // Unsorted input + delete old line-2 anchor n3 (index 2): next surviving in old line is n4.
        nextDoc.tracks[0].notes = [...nextDoc.tracks[0].notes].reverse().filter((n) => n.id !== 'n3')
        nextDoc.tracks[0].notes[0].language = 'en'
        nextDoc.tracks.push({ id: 'audio1', kind: 'audio', name: '伴奏', clips: [] })
        const saved = workspace.saveSongScore(id, {
          score: nextDoc, expectedUpdatedAt: current.updatedAt, title: '整谱编辑曲·改',
        })
        assert.equal(saved.song.noteCount, 4)
        assert.equal(saved.song.title, '整谱编辑曲·改')
        assert.equal(saved.song.score.tracks.length, 1)
        assert.equal(saved.song.score.tracks[0].id, 'vt_main')
        const storedNotes = saved.song.score.tracks[0].notes
        assert.deepEqual(storedNotes.map((n) => n.id), ['n1', 'n2', 'n4', 'n5'], 'notes sorted by start')
        assert.equal(saved.song.breaks.length, 1)
        assert.ok(saved.song.breaks[0] >= 1 && saved.song.breaks[0] < storedNotes.length)
        assert.equal(saved.song.annotations.length, 1)
        assert.equal(saved.song.annotations[0].text, '第二行提示')
        assert.equal(saved.song.annotations[0].line, 2, 'annotation follows surviving line into new line 2')

        assert.throws(
          () => workspace.saveSongScore(id, { score: nextDoc, expectedUpdatedAt: current.updatedAt }),
          (error) => error.code === 'conflict',
        )
      } finally {
        library.removeSong(id)
      }
  })

  await check('normalizeSingleTrackDoc sorts before "-" melisma grouping; save without language keeps non zh/en codes', async () => {
    const unsorted = {
      version: 2, name: 'melisma-order', tempo: 120, ticksPerBeat: 1000,
      tracks: [{
        id: 'vt_main', kind: 'vocal',
        notes: [
          { id: 'tail', start: 500, length: 500, midi: 62, lyric: '-' },
          { id: 'c1', start: 0, length: 500, midi: 60, lyric: 'a' },
          { id: 'c2', start: 1000, length: 500, midi: 64, lyric: 'b' },
        ],
      }],
    }
    const normalized = workspace.normalizeSingleTrackDoc(unsorted, { title: 'melisma-order', language: 'ja' })
    const notes = normalized.tracks[0].notes
    assert.deepEqual(notes.map((n) => n.id), ['c1', 'tail', 'c2'])
    assert.equal(notes[1].groupId, notes[0].groupId, '"-" inherits the group of its carrier after sorting')

    const docModule = await import('../core/document.js')
    const id = 'sq_piano_lang_keep'
    const now = new Date().toISOString()
    const jaScore = docModule.createScoreDoc({
      name: '日本語', tempo: 120, language: 'ja',
      notes: [{ id: 'j1', start: 0, length: 1000, midi: 60, lyric: 'a' }],
    })
    library.putSong({
      id, title: '日本語', intro: '', language: 'ja', score: jaScore, breaks: [], annotations: [],
      createdAt: now, updatedAt: now, manual: {}, formatVersion: 8, scorePath: `scores/${id}.osr`,
    })
    try {
      const current = library.getSong(id)
      const nextDoc = structuredClone(current.score)
      nextDoc.tracks[0].notes[0].midi = 61
      const saved = workspace.saveSongScore(id, { score: nextDoc, expectedUpdatedAt: current.updatedAt, title: '日本語·改' })
      assert.equal(saved.song.language, 'ja', 'omitting patch.language must keep the stored language')
      assert.equal(saved.song.score.tracks[0].language, 'ja')
    } finally {
      library.removeSong(id)
    }
  })

  await check('renderEditorSegment maps syllables/melisma/rests/languages and fits exact PCM length with disk-style cache', async () => {
    const { SvsService } = await import('../core/service.js')
    const local = new SvsService()
    let calls = 0
    let lastRequest = null
    const fake = {
      id: 'dcsynth', label: 'fake',
      capabilities: () => ({ pcm: true }),
      cacheKey: () => 'fake-voice-1',
      synthesize: async (request) => {
        calls += 1
        lastRequest = request
        // Deliberately wrong length (8000 samples) to exercise exact fitting.
        return { bytes: encodeWav(new Float32Array(8000).fill(0.1), 8000), format: 'wav' }
      },
    }
    local.registerSynth(fake)
    const previousProvider = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'dcsynth' })
    const memCache = new Map()
    const cache = { get: (k) => memCache.get(k), set: (k, v) => memCache.set(k, v) }
    try {
      const segment = {
        index: 0, startTick: 1000, endTick: 4000, startSec: 1, endSec: 3, headPadSeconds: 0.1, tailPadSeconds: 0.1,
        notes: [
          { id: 'n1', startTick: 1000, endTick: 1500, startSec: 0, durSec: 0.25, midi: 60, lyric: 'hang', pinyin: '', groupId: 'g1', rest: false },
          { id: 'n2', startTick: 1500, endTick: 2000, startSec: 0.25, durSec: 0.25, midi: 62, lyric: '', pinyin: '', groupId: 'g1', rest: false },
          { id: 'gap', startTick: 2000, endTick: 2500, startSec: 0.5, durSec: 0.25, midi: 62, lyric: '', pinyin: '', groupId: 'gap:2000', rest: true, synthetic: true },
          { id: 'n3', startTick: 2500, endTick: 3000, startSec: 0.75, durSec: 0.25, midi: 64, lyric: 'hello', pinyin: '', groupId: 'g2', rest: false },
          { id: 'ap', startTick: 3000, endTick: 3500, startSec: 1.25, durSec: 0.25, midi: 64, lyric: 'AP', pinyin: '', groupId: 'g3', rest: false },
          { id: 'n4', startTick: 3500, endTick: 4000, startSec: 1.5, durSec: 0.25, midi: 65, lyric: 'tian', pinyin: '', groupId: 'g4', rest: false },
        ],
      }
      const payload = {
        members: [['n1', 'n2'], ['gap'], ['n3'], ['ap'], ['n4']],
        syllables: [
          { lyric: 'hang', pinyin: 'hang', phonemes: ['hang'], language: 'zh', unknown: false },
          { lyric: '', pinyin: '', phonemes: ['SP'], language: 'zh', unknown: false },
          { lyric: 'hello', pinyin: 'hello', phonemes: ['hello'], language: 'zh', unknown: false },
          { lyric: 'AP', pinyin: 'AP', phonemes: ['AP'], language: 'zh', unknown: false },
          { lyric: 'tian', pinyin: 'tian', phonemes: ['tian'], language: 'zh', unknown: false },
        ],
      }
      const config = { bpm: 120, ticksPerBeat: 1000, language: 'zh', noteLanguages: { n3: 'en' } }
      const result = await segmentRender.renderEditorSegment(local, { segment, payload, config }, { retries: 0, cache })
      assert.equal(calls, 1)
      assert.deepEqual(lastRequest.notes.map((n) => n.syllable), ['hang', '-', 'SP', 'hello', 'AP', 'tian'])
      assert.equal(lastRequest.notes[3].language, 'en')
      assert.equal(lastRequest.notes[0].language, 'zh')
      assert.equal(lastRequest.notes[1].language, 'zh', 'melisma tails carry their carrier language')
      const decoded = decodeWavPcm(result.wav)
      assert.equal(decoded.sampleRate, 8000)
      assert.equal(decoded.samples.length, Math.round((segment.endSec - segment.startSec) * 8000))

      await segmentRender.renderEditorSegment(local, { segment, payload, config }, { retries: 0, cache })
      assert.equal(calls, 1, 'identical segment must hit cache without calling synth again')

      // Hanzi syllable refused before provider call.
      const badSeg = structuredClone(segment)
      badSeg.notes = [{ id: 'bad', startTick: 1000, endTick: 2000, startSec: 0, durSec: 0.5, midi: 60, lyric: '行', pinyin: '', groupId: 'g9', rest: false }]
      const badPayload = { members: [['bad']], syllables: [{ lyric: '行', pinyin: '', phonemes: ['SP'], unknown: false }] }
      await assert.rejects(
        segmentRender.renderEditorSegment(local, { segment: badSeg, payload: badPayload, config }, { retries: 0, cache }),
        (error) => error.code === 'invalid',
      )
      assert.equal(calls, 1, 'invalid syllable must not spend a synthesis call')
    } finally {
      library.writeConfig({ synthProvider: previousProvider })
    }
  })

  await check('renderEditorSegment keeps head SP pad (pre-beat consonants), crops tail SP and offsets playback', async () => {
    const { SvsService } = await import('../core/service.js')
    const local = new SvsService()
    // 头边距内 [0,300)=SP 静音、 [300,800)=拍点前声母信号 0.3；段体 [800,4800)=韵母信号 0.5；尾边距 [4800,5600)=0.9 应被裁掉
    const padded = new Float32Array(5600)
    padded.fill(0.3, 300, 800)
    padded.fill(0.5, 800, 4800)
    padded.fill(0.9, 4800, 5600)
    let calls = 0
    const fake = {
      id: 'edge-crop-synth', label: 'edge-crop',
      capabilities: () => ({ pcm: true }),
      cacheKey: () => 'edge-crop-v2',
      synthesize: async () => { calls += 1; return { bytes: encodeWav(padded, 8000), format: 'wav' } },
    }
    local.registerSynth(fake)
    const previousProvider = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'edge-crop-synth' })
    const memCache = new Map()
    const cache = { get: (k) => memCache.get(k), set: (k, v) => memCache.set(k, v) }
    try {
      const segment = {
        index: 0, startTick: 1000, endTick: 1500, startSec: 1, endSec: 1.5, headPadSeconds: 0.1, tailPadSeconds: 0.1,
        notes: [{ id: 'e1', startTick: 1000, endTick: 1500, startSec: 0, durSec: 0.5, midi: 60, lyric: 'da', pinyin: 'da', groupId: 'ge', rest: false }],
      }
      const payload = {
        members: [['e1']],
        syllables: [{ lyric: 'da', pinyin: 'da', phonemes: ['zh/d', 'zh/a'], language: 'zh', unknown: false }],
        effective: [0.1, 0.4],
        headPadSeconds: 0.1,
        tailPadSeconds: 0.1,
      }
      const config = { bpm: 120, ticksPerBeat: 1000, language: 'zh' }
      const assertWindow = (wav) => {
        const decoded = decodeWavPcm(wav)
        assert.equal(decoded.samples.length, 4800, '保留 0.1s 头边距 + 0.5s 段体 = 0.6s @ 8kHz')
        assert.ok(Math.abs(decoded.samples[100]) < 1e-3, '头 SP 静音保留在起点前')
        assert.ok(Math.abs(decoded.samples[500] - 0.3) < 1e-3, '拍点前声母信号未被裁掉')
        assert.ok(Math.abs(decoded.samples[800] - 0.5) < 1e-3, '韵母起点恰在波形 0.1s 处（排程到 startSec - 0.1 后即音符起点）')
        assert.ok(Math.abs(decoded.samples[4799] - 0.5) < 1e-3, '尾边距信号已裁掉')
      }
      const result = await segmentRender.renderEditorSegment(local, { segment, payload, config }, { retries: 0, cache })
      assert.ok(Math.abs(result.offsetSec + 0.1) < 1e-9, 'offsetSec = -headPadSeconds')
      assertWindow(result.wav)
      const cachedResult = await segmentRender.renderEditorSegment(local, { segment, payload, config }, { retries: 0, cache })
      assert.equal(calls, 1, 'identical segment must hit cache without calling synth again')
      assert.ok(Math.abs(cachedResult.offsetSec + 0.1) < 1e-9)
      assertWindow(cachedResult.wav)
    } finally {
      library.writeConfig({ synthProvider: previousProvider })
    }
  })

  await check('piano doc-model keeps Hanzi lyric, pinyin override and explicit phoneme specs; browser backend decodes WAV', async () => {
    const prev = docModel.prepareEditorDoc({
      version: 2, name: 'x', tempo: 100, ticksPerBeat: 1000,
      tracks: [{
        id: 'other_vocal', kind: 'vocal', name: '轨',
        notes: [
          { id: 'a', start: 0, length: 1000, midi: 60, lyric: '行', pinyin: 'hang', groupId: 'ga', syllable: { phonemes: ['zh/x', 'zh/ing'], language: 'zh' } },
          { id: 'b', start: 1000, length: 1000, midi: 62, lyric: 'le', pinyin: '', groupId: 'gb' },
        ],
        curves: { stepTick: 62.5, curves: [] },
      }],
    }, { title: 'x', language: 'zh' })
    assert.equal(prev.tracks[0].id, 'vt_main')
    assert.equal(prev.tracks[0].notes[0].lyric, '行', 'Hanzi display lyric is kept verbatim')
    assert.equal(prev.tracks[0].notes[0].pinyin, 'hang', 'pronunciation override is kept')
    assert.deepEqual(prev.tracks[0].notes[0].syllable, { phonemes: ['zh/x', 'zh/ing'], language: 'zh' })

    const editedPinyin = structuredClone(prev)
    editedPinyin.tracks[0].notes[0].pinyin = 'xing'
    const committed = docModel.transformCommitDoc(prev, editedPinyin)
    assert.equal(committed.tracks[0].notes[0].lyric, '行', 'editing pinyin override must not overwrite the Hanzi lyric')
    assert.equal(committed.tracks[0].notes[0].pinyin, 'xing')
    assert.deepEqual(committed.tracks[0].notes[0].syllable, { phonemes: ['zh/x', 'zh/ing'], language: 'zh' }, 'explicit phoneme spec survives commits')
    const withSpec = docModel.transformCommitDoc(committed, {
      ...committed,
      tracks: [{ ...committed.tracks[0], notes: committed.tracks[0].notes.map((n) => (n.id === 'b' ? { ...n, syllable: { phonemes: ['zh/l', 'zh/e'], language: 'zh' } } : n)) }],
    })
    assert.deepEqual(withSpec.tracks[0].notes[1].syllable, { phonemes: ['zh/l', 'zh/e'], language: 'zh' }, 'new explicit specs are kept')
    const saved = docModel.singleTrackSaveDoc(withSpec, { title: 'x2', language: 'zh' })
    assert.equal(saved.tracks[0].notes[0].lyric, '行')
    assert.equal(saved.tracks[0].notes[0].pinyin, 'xing')
    assert.deepEqual(saved.tracks[0].notes[0].syllable.phonemes, ['zh/x', 'zh/ing'])
    assert.deepEqual(saved.tracks[0].notes[1].syllable.phonemes, ['zh/l', 'zh/e'])

    assert.equal(editorBackendModule.resolveDcliltSyllable('hang', '', 'zh').unknown, false)
    assert.equal(editorBackendModule.resolveDcliltSyllable('行', '', 'zh').unknown, true)
    assert.equal(editorBackendModule.resolveDcliltSyllable('行', 'hang', 'zh').pinyin, 'hang')
    assert.equal(editorBackendModule.resolveDcliltSyllable('-', '', 'zh').unknown, true)
    assert.deepEqual(editorBackendModule.resolveDcliltSyllable('sp', '', 'zh').tokens, ['SP'])

    const wavBytes = encodeWav(new Float32Array(4410).fill(0.25), 44100)
    let renderBody = null
    let renderOptions = null
    const backend = editorBackendModule.createEditorBackend({
      renderSegment: async (body, options) => {
        renderBody = body
        renderOptions = options
        return wavBytes
      },
    })
    assert.equal(backend.prepareVoice, undefined, 'hosts without getLexicon keep the legacy resolver (no prepareVoice)')
    const abort = new AbortController()
    const out = await backend.renderSegment({
      segment: { startSec: 0, endSec: 1, startTick: 0, headPadSeconds: 0.1, tailPadSeconds: 0.1, notes: [{ id: 'n1', startTick: 0, endTick: 1000, startSec: 0, durSec: 1, midi: 60, lyric: '行', pinyin: 'hang', rest: false, groupId: 'g1' }] },
      payload: { members: [['n1']], syllables: [{ lyric: '行', pinyin: 'hang', phonemes: ['hang'], language: 'zh', unknown: false }], effective: [0.5], headPadSeconds: 0.1, tailPadSeconds: 0.1 },
      config: { bpm: 120, ticksPerBeat: 1000, language: 'zh' },
      signal: abort.signal,
    })
    assert.equal(renderBody.signal, undefined, 'render body must stay structured-cloneable (AstrBot bridge postMessage)')
    assert.equal(renderOptions.signal, abort.signal, 'signal travels in the options argument only')
    assert.deepEqual(renderBody.payload.effective, [0.5], 'planned phoneme durations travel to the server')
    assert.equal(renderBody.segment.headPadSeconds, 0.1)
    assert.equal(renderBody.payload.tailPadSeconds, 0.1)
    assert.equal(renderBody.segment.notes[0].durSec, 1, 'note seconds travel for phrase SP layout')
    assert.equal(out.sampleRate, 44100)
    assert.equal(out.samples.length, 4410)
    assert.equal(out.offsetSec, undefined, 'legacy Uint8Array transport defaults to offset 0')

    const paddedBackend = editorBackendModule.createEditorBackend({
      renderSegment: async () => ({ bytes: wavBytes, offsetSec: -0.1 }),
    })
    const paddedOut = await paddedBackend.renderSegment({
      segment: { startSec: 0, endSec: 1, startTick: 0, headPadSeconds: 0.1, tailPadSeconds: 0.1, notes: [] },
      payload: {},
      config: {},
    })
    assert.equal(paddedOut.offsetSec, -0.1, 'transport offsetSec is forwarded to omni-score')
    assert.equal(editorBackendModule.resolveDcliltSyllable.length >= 2, true)

    const baseSegment = { startSec: 0, endSec: 1, startTick: 0, notes: [{ id: 'n1', startTick: 0, endTick: 1000, midi: 60, lyric: '行', pinyin: 'hang', rest: false, groupId: 'g1' }] }
    const basePayload = { members: [['n1']], syllables: [{ lyric: '行', pinyin: 'hang', phonemes: ['hang'], language: 'zh', unknown: false }], effective: [0.5] }
    const baseConfig = { bpm: 120, ticksPerBeat: 1000, language: 'zh', noteLanguages: {} }
    const fp = backend.fingerprint({ segment: baseSegment, payload: basePayload, config: baseConfig })
    const pitchSegment = { ...baseSegment, notes: [{ ...baseSegment.notes[0], midi: 65 }] }
    assert.notEqual(backend.fingerprint({ segment: pitchSegment, payload: basePayload, config: baseConfig }), fp, 'pitch edit must change the segment fingerprint')
    const movedSegment = { ...baseSegment, notes: [{ ...baseSegment.notes[0], startTick: 250, endTick: 1250 }] }
    assert.notEqual(backend.fingerprint({ segment: movedSegment, payload: basePayload, config: baseConfig }), fp, 'timing edit must change the segment fingerprint')
    assert.equal(backend.fingerprint({ segment: baseSegment, payload: basePayload, config: baseConfig }), fp, 'unchanged segment keeps a stable fingerprint')
  })

  await check('lexicon resolver maps Hanzi via pinyin-pro and lexicon table; phoneme drafts normalize tokens', async () => {
    const lexiconModel = await import('../web/editor-src/lexicon.js')
    const table = {
      hang: ['zh/h', 'zh/ang'],
      xing: ['zh/x', 'zh/ing'],
      dong: ['zh/d', 'zh/ong'],
      hi: ['en/hh', 'en/ay'],
    }
    let converted = null
    const resolveZh = lexiconModel.createLexiconResolver(table, (lyric) => { converted = lyric; return 'hang' }, 'zh')
    assert.deepEqual(resolveZh('行', ''), { pinyin: 'hang', tokens: ['zh/h', 'zh/ang'], unknown: false })
    assert.equal(converted, '行')
    assert.deepEqual(resolveZh('行', 'xing'), { pinyin: 'xing', tokens: ['zh/x', 'zh/ing'], unknown: false }, 'pinyin override wins')
    assert.deepEqual(resolveZh('hang', ''), { pinyin: 'hang', tokens: ['zh/h', 'zh/ang'], unknown: false })
    assert.deepEqual(resolveZh('行', 'nope'), { pinyin: 'nope', tokens: [], unknown: true })
    assert.deepEqual(resolveZh('SP', ''), { pinyin: 'SP', tokens: ['SP'], unknown: false })
    assert.deepEqual(resolveZh('AP', ''), { pinyin: 'AP', tokens: ['AP'], unknown: false })
    const resolveEn = lexiconModel.createLexiconResolver(table, null, 'en')
    assert.deepEqual(resolveEn('Hi', ''), { pinyin: 'hi', tokens: ['en/hh', 'en/ay'], unknown: false })
    assert.equal(lexiconModel.normalizePinyin('Lü4'), 'lv')

    const vocab = ['zh/h', 'zh/ang', 'zh/x', 'zh/ing', 'SP']
    assert.deepEqual(lexiconModel.parsePhonemeTokens('h ang', 'zh', vocab), ['zh/h', 'zh/ang'])
    assert.deepEqual(lexiconModel.parsePhonemeTokens('zh/h sp', 'zh', vocab), ['zh/h', 'SP'])
    assert.deepEqual(lexiconModel.parsePhonemeTokens('h ang', 'zh', null), ['zh/h', 'zh/ang'])
    assert.throws(() => lexiconModel.parsePhonemeTokens('', 'zh', vocab), /不能为空/)
    assert.throws(() => lexiconModel.parsePhonemeTokens('zzz', 'zh', vocab), /不在当前 zh 词典/)
    assert.throws(() => lexiconModel.parsePhonemeTokens('zh/', 'zh', vocab), /不合法/)
  })

  await check('browser backend prepareVoice loads the lexicon, resolves real phonemes and degrades safely', async () => {
    const reports = []
    let preparedCount = 0
    const transport = {
      getLexicon: async (language) => {
        assert.equal(language, 'zh')
        return {
          singer: 'bank', language: 'zh', entries: 3,
          table: { hang: ['zh/h', 'zh/ang'], xing: ['zh/x', 'zh/ing'], dong: ['zh/d', 'zh/ong'] },
          tokens: ['zh/ang', 'zh/d', 'zh/h', 'zh/ing', 'zh/ong', 'zh/x'],
        }
      },
    }
    const backend = editorBackendModule.createEditorBackend(transport, {
      getLanguage: () => 'zh',
      onVoicePrepared: () => { preparedCount += 1 },
    })
    assert.equal(typeof backend.prepareVoice, 'function')
    assert.equal(backend.resolveSyllable('行', '').unknown, true, 'before prepareVoice the lexicon is not ready')
    await backend.prepareVoice('active', 'zh', (status) => reports.push(status))
    assert.equal(reports[0].busy, true)
    assert.equal(reports[reports.length - 1].ready, true)
    assert.equal(reports[reports.length - 1].entries, 3)
    assert.equal(preparedCount, 1)
    assert.deepEqual(backend.resolveSyllable('行', ''), { pinyin: 'xing', tokens: ['zh/x', 'zh/ing'], unknown: false })
    assert.deepEqual(backend.resolveSyllable('行', 'hang'), { pinyin: 'hang', tokens: ['zh/h', 'zh/ang'], unknown: false })
    assert.deepEqual(backend.resolveSyllable('东', ''), { pinyin: 'dong', tokens: ['zh/d', 'zh/ong'], unknown: false })
    assert.deepEqual(backend.parsePhonemes('h ang', 'zh'), ['zh/h', 'zh/ang'])
    assert.equal(backend.pinyinCandidates('行').includes('hang'), true)

    const degradedReports = []
    const degrading = editorBackendModule.createEditorBackend({
      getLexicon: async () => { throw new Error('HTTP 502') },
    }, { getLanguage: () => 'zh' })
    await degrading.prepareVoice('active', 'zh', (status) => degradedReports.push(status))
    assert.equal(degradedReports[degradedReports.length - 1].ready, true, 'lexicon failure must not block rendering')
    assert.match(degradedReports[degradedReports.length - 1].text, /已退回音节解析/)
    assert.deepEqual(degrading.resolveSyllable('行', 'hang'), { pinyin: 'hang', tokens: ['hang'], unknown: false })
  })

  await check('DCsynth duration op posts score facts to /v1/{engine} and returns phonemeDurations', async () => {
    const originalFetch = globalThis.fetch
    let seen = null
    try {
      globalThis.fetch = async (url, init) => {
        seen = { url: String(url), auth: init.headers.authorization, accept: init.headers.accept, body: JSON.parse(init.body) }
        return new Response(`${JSON.stringify({ type: 'progress', stage: 'duration' })}\n${JSON.stringify({ type: 'result', task: { state: { phonemeDurations: [0.1, 0.2, 0.3] } } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
      }
      const provider = createDcsynthSynth(() => ({
        dcsynthBaseUrl: 'https://example.test', dcsynthSinger: 'bank', dcsynthToken: 'test', dcsynthSpeaker: 'soft', dcsynthEngine: 'diffsinger',
      }))
      const state = {
        version: 1,
        phonemes: [{ token: 'zh/h', language: 'zh' }, { token: 'zh/ang', language: 'zh' }, { token: 'SP', language: 'zh' }],
        notes: [{ midi: 60, duration: 0.4, rest: false }, { midi: 62, duration: 0.2, rest: true }],
        groups: [{ phonemes: 2, notes: 1 }, { phonemes: 1, notes: 1 }],
        phonemeDurations: [0.25, 0.15, 0.2],
      }
      const durations = await provider.predictDurations({
        notes: [], lyrics: '', bpm: 120, meter: [4, 4], phonemeState: state,
      }, new AbortController().signal)
      assert.deepEqual(durations, [0.1, 0.2, 0.3])
      assert.equal(seen.url, 'https://example.test/v1/diffsinger')
      assert.equal(seen.auth, 'Bearer test')
      assert.match(seen.accept, /ndjson/)
      assert.equal(seen.body.op, 'duration')
      assert.equal(seen.body.singer, 'bank')
      assert.equal(seen.body.speaker, 'soft')
      assert.equal('sampling' in seen.body, false, 'duration op schema rejects sampling')
      assert.equal('phonemeDurations' in seen.body.state, false, 'duration op schema is strict: no phonemeDurations')
      assert.equal('curves' in seen.body.state, false)
      assert.deepEqual(seen.body.state.groups, state.groups)

      globalThis.fetch = async () => Response.json({ type: 'result', task: { state: { phonemeDurations: [0.1, 0.2] } } })
      await assert.rejects(provider.predictDurations({ notes: [], lyrics: '', bpm: 120, meter: [4, 4], phonemeState: state }), /phonemeDurations/)
      globalThis.fetch = async () => new Response(`${JSON.stringify({ type: 'error', problem: { code: 'E_PROJECT_INVALID', message: 'bad state', status: 422 } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
      const failure = await provider.predictDurations({ notes: [], lyrics: '', bpm: 120, meter: [4, 4], phonemeState: state }).then(() => undefined, (error) => error)
      assert.equal(failure.retryable, undefined)
      assert.match(failure.message, /E_PROJECT_INVALID/)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  await check('predictEditorSegmentDurations strips phonemeDurations, validates provider output and refuses legacy tokens', async () => {
    const { SvsService } = await import('../core/service.js')
    const local = new SvsService()
    let lastRequest = null
    let nextDurations = null
    const fake = {
      id: 'predsynth', label: 'fake',
      capabilities: () => ({ pcm: true }),
      validate: (request) => { if (request.voice !== 'singer-a') throw new Error('voice missing') },
      synthesize: async () => ({ bytes: new Uint8Array(1), format: 'wav' }),
      predictDurations: async (request, signal) => {
        lastRequest = { request, signal }
        if (nextDurations instanceof Error) throw nextDurations
        return nextDurations ?? request.phonemeState.phonemes.map(() => 0.1)
      },
    }
    local.registerSynth(fake)
    const previousProvider = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'predsynth' })
    try {
      const segment = {
        index: 0, startTick: 0, endTick: 1000, startSec: 0, endSec: 1,
        notes: [
          { id: 'n1', startTick: 0, endTick: 500, startSec: 0, durSec: 0.5, midi: 60, lyric: '行', pinyin: 'hang', groupId: 'g1', rest: false },
          { id: 'r1', startTick: 500, endTick: 1000, startSec: 0.5, durSec: 0.5, midi: 62, lyric: '', pinyin: '', groupId: 'r1', rest: true },
        ],
      }
      const payload = {
        members: [['n1'], ['r1']],
        syllables: [
          { lyric: '行', pinyin: 'hang', phonemes: ['zh/h', 'zh/ang'], language: 'zh', unknown: false },
          { lyric: '', pinyin: '', phonemes: ['SP'], language: 'zh', unknown: false },
        ],
        effective: [0.1, 0.15, 0.25],
      }
      const config = { bpm: 120, ticksPerBeat: 1000, language: 'zh', meter: [4, 4], voice: 'singer-a' }
      const controller = new AbortController()
      const result = await segmentRender.predictEditorSegmentDurations(local, { segment, payload, config }, { signal: controller.signal })
      assert.deepEqual(result, { durations: [0.1, 0.1, 0.1] })
      assert.equal(lastRequest.signal, controller.signal)
      assert.equal(lastRequest.request.voice, 'singer-a')
      assert.equal(lastRequest.request.phonemeState.phonemeDurations, undefined, 'prediction must start from score facts only')
      // state 携带头边距 SP（末音符本身为休止，尾侧不叠补），预测结果裁回头部 SP 后仍为 3 个音节音素
      assert.deepEqual(lastRequest.request.phonemeState.phonemes.map((p) => p.token), ['SP', 'zh/h', 'zh/ang', 'SP'])
      assert.equal(lastRequest.request.phonemeState.notes[0].rest, true)
      assert.ok(Math.abs(lastRequest.request.phonemeState.notes[0].duration - 0.1) < 1e-9)

      nextDurations = [0.1, 0.2]
      await assert.rejects(segmentRender.predictEditorSegmentDurations(local, { segment, payload, config }), (error) => error.code === 'upstream' && /长度或数值非法/.test(error.message))
      nextDurations = [0.1, Number.NaN, 0.2]
      await assert.rejects(segmentRender.predictEditorSegmentDurations(local, { segment, payload, config }), (error) => error.code === 'upstream')
      nextDurations = new Error('DCsynth 时长预测返回 HTTP 500')
      await assert.rejects(segmentRender.predictEditorSegmentDurations(local, { segment, payload, config }), (error) => error.code === 'upstream' && /HTTP 500/.test(error.message))
      nextDurations = null

      const legacyPayload = structuredClone(payload)
      legacyPayload.syllables[0].phonemes = ['hang']
      await assert.rejects(
        segmentRender.predictEditorSegmentDurations(local, { segment, payload: legacyPayload, config }),
        (error) => error.code === 'invalid' && /可预测的音素序列/.test(error.message),
      )

      const noPredict = {
        id: 'nopredict', label: 'no', capabilities: () => ({ pcm: true }),
        synthesize: async () => ({ bytes: new Uint8Array(1), format: 'wav' }),
      }
      local.registerSynth(noPredict)
      library.writeConfig({ synthProvider: 'nopredict' })
      await assert.rejects(
        segmentRender.predictEditorSegmentDurations(local, { segment, payload, config }),
        (error) => error.code === 'invalid' && /不支持音素时长预测/.test(error.message),
      )
    } finally {
      library.writeConfig({ synthProvider: previousProvider })
    }
  })

  await check('browser backend predictDurations forwards wired segment/payload/config and optional transport support', async () => {
    let predictBody = null
    let predictOptions = null
    const transport = {
      predictDurations: async (body, options) => {
        predictBody = body
        predictOptions = options
        return [0.2, 0.3]
      },
    }
    const backend = editorBackendModule.createEditorBackend(transport)
    assert.equal(typeof backend.predictDurations, 'function')
    assert.equal(backend.renderDisabledReason({}, 'play'), '请先在「设置」配置声库与 Token；未登录只读模式不能发起合成试听')
    assert.match(backend.renderDisabledReason({}, 'predict'), /时长预测/)
    const abort = new AbortController()
    const durations = await backend.predictDurations({
      segment: { startSec: 0, endSec: 1, startTick: 0, notes: [{ id: 'n1', startTick: 0, endTick: 1000, midi: 60, lyric: '行', pinyin: 'hang', rest: false, groupId: 'g1' }] },
      payload: { members: [['n1']], syllables: [{ lyric: '行', pinyin: 'hang', phonemes: ['zh/h', 'zh/ang'], language: 'zh', unknown: false }], effective: [0.4, 0.6] },
      config: { bpm: 120, ticksPerBeat: 1000, language: 'zh', meter: [4, 4], noteLanguages: { n1: 'zh' } },
      signal: abort.signal,
    })
    assert.deepEqual(durations, [0.2, 0.3])
    assert.equal(predictBody.signal, undefined, 'predict body must stay structured-cloneable')
    assert.equal(predictOptions.signal, abort.signal, 'signal travels in the options argument only')
    assert.equal(predictBody.segment.notes.length, 1)
    assert.deepEqual(predictBody.payload.syllables[0].phonemes, ['zh/h', 'zh/ang'])
    assert.equal(predictBody.config.language, 'zh')
    assert.deepEqual(predictBody.config.noteLanguages, { n1: 'zh' })
    assert.equal(predictBody.config.meter[0], 4)
    assert.equal(editorBackendModule.createEditorBackend({}).predictDurations, undefined)
  })

  await check('pendingDurationPredictions tracks the omni-score edit layer across three-layer writes', async () => {
    const {
      applyAutomationDurations, applySyllableUnits, setUserBoundaryOffsets, validAutomationLayer, phonemeUnitSignature,
    } = await import('@yungui/omni-score')
    const doc = {
      version: 2, name: 'predict-layers', tempo: 120, ticksPerBeat: 1000,
      tracks: [{
        id: 'vt_main', kind: 'vocal', language: 'zh',
        notes: [
          { id: 'n1', start: 0, length: 1000, midi: 60, lyric: '行', pinyin: 'hang', groupId: 'g1' },
          { id: 'n2', start: 1000, length: 1000, midi: 62, lyric: '天', pinyin: 'tian', groupId: 'g2' },
        ],
        curves: { stepTick: 62.5, curves: [] },
      }],
    }
    const view = (syllables, groups, unknown = []) => ({
      payload: { members: groups.map((g) => g.ids), syllables, unknown, effective: [] },
      groups,
    })
    const syllables = [
      { lyric: '行', pinyin: 'hang', phonemes: ['zh/h', 'zh/ang'], language: 'zh', unknown: false },
      { lyric: '天', pinyin: 'tian', phonemes: ['zh/t', 'zh/ian'], language: 'zh', unknown: false },
    ]
    const groups = [
      { ids: ['n1'], startSec: 0, endSec: 1, rest: false, unknown: false, synthetic: false },
      { ids: ['n2'], startSec: 1, endSec: 2, rest: false, unknown: false, synthetic: false },
    ]
    const pending = docModel.pendingDurationPredictions(doc, [view(syllables, groups)])
    assert.deepEqual(pending.carrierIds, ['n1', 'n2'])
    assert.ok(pending.key.includes('n1') && pending.key.includes('zh/ang'))

    let next = applySyllableUnits(doc, [
      { noteIds: ['n1'], phonemes: ['zh/h', 'zh/ang'], language: 'zh' },
      { noteIds: ['n2'], phonemes: ['zh/t', 'zh/ian'], language: 'zh' },
    ])
    assert.deepEqual(docModel.pendingDurationPredictions(next, [view(syllables, groups)]).carrierIds, ['n1', 'n2'], 'materialized spec without automation is still pending')
    const sig1 = phonemeUnitSignature(['zh/h', 'zh/ang'], 'zh')
    next = applyAutomationDurations(next, [
      { carrierId: 'n1', durations: [0.2, 0.8] },
      { carrierId: 'n2', durations: [0.3, 0.7] },
    ])
    assert.equal(validAutomationLayer(next.tracks[0].notes[0].syllable.automation, 2, sig1), true)
    assert.equal(docModel.pendingDurationPredictions(next, [view(syllables, groups)]).key, '', 'valid edit layer clears pending')

    next = setUserBoundaryOffsets(next, [{ carrierId: 'n1', key: '0', offsetRatio: 0.1 }])
    const userBefore = structuredClone(next.tracks[0].notes[0].syllable.user)
    next = applyAutomationDurations(next, [{ carrierId: 'n1', durations: [0.4, 0.6] }])
    assert.deepEqual(next.tracks[0].notes[0].syllable.user, userBefore, 're-prediction keeps the user layer')
    assert.deepEqual(next.tracks[0].notes[0].syllable.automation.durations, [0.4, 0.6])

    // The server-side save normalization keeps both persisted layers intact.
    const { normalizeScoreDoc } = await import('../core/document.js')
    const stored = normalizeScoreDoc(next)
    assert.deepEqual(stored.tracks[0].notes[0].syllable.automation.durations, [0.4, 0.6], 'edit layer survives save normalization')
    assert.deepEqual(stored.tracks[0].notes[0].syllable.user, userBefore, 'user layer survives save normalization')

    const changed = applySyllableUnits(next, [{ noteIds: ['n1'], phonemes: ['zh/x', 'zh/ing'], language: 'zh' }])
    const changedPending = docModel.pendingDurationPredictions(changed, [view([
      { ...syllables[0], pinyin: 'xing', phonemes: ['zh/x', 'zh/ing'] },
      syllables[1],
    ], groups)])
    assert.deepEqual(changedPending.carrierIds, ['n1'], 'changing phonemes invalidates the edit layer signature')
    assert.notEqual(changedPending.key, pending.key)

    const legacySyllables = [{ ...syllables[0], phonemes: ['hang'] }, { ...syllables[1], phonemes: ['tian'] }]
    assert.equal(docModel.pendingDurationPredictions(doc, [view(legacySyllables, groups)]).key, '', 'legacy single tokens are not predictable')
    const bareSyllables = [{ ...syllables[0], phonemes: ['h', 'ang'] }, { ...syllables[1], phonemes: ['t', 'ian'] }]
    assert.deepEqual(docModel.pendingDurationPredictions(doc, [view(bareSyllables, groups)]).carrierIds, ['n1', 'n2'], 'bare phoneme tokens are predictable')
    assert.equal(docModel.pendingDurationPredictions(doc, [view(syllables, groups, ['行'])]).key, '', 'segments with unknown syllables are skipped')
    const withRest = [
      { lyric: '行', pinyin: 'hang', phonemes: ['zh/h', 'zh/ang'], language: 'zh', unknown: false },
      { lyric: '', pinyin: '', phonemes: ['SP'], language: 'zh', unknown: false },
    ]
    const restGroups = [groups[0], { ids: ['gap'], startSec: 1, endSec: 2, rest: true, unknown: false, synthetic: true }]
    assert.deepEqual(docModel.pendingDurationPredictions(doc, [view(withRest, restGroups)]).carrierIds, ['n1'])
  })

  await check('reused groupIds from old scores are made unique on load/save; "-" tails and merged members keep their group', async () => {
    const docModule = await import('../core/document.js')
    const collideDoc = {
      version: 2, name: 'collide', tempo: 120, ticksPerBeat: 1000,
      tracks: [{
        id: 'vt_main', kind: 'vocal', language: 'zh',
        notes: [
          { id: 'a1', start: 0, length: 500, midi: 60, lyric: 'da', pinyin: '', groupId: 'g1' },
          { id: 'a2', start: 500, length: 500, midi: 62, lyric: '-', pinyin: '', groupId: 'g1' },
          { id: 'b1', start: 1000, length: 500, midi: 64, lyric: 'dao', pinyin: '', groupId: 'g1' },
          { id: 'b2', start: 1500, length: 500, midi: 65, lyric: '-', pinyin: '', groupId: 'g1' },
          { id: 'c1', start: 2000, length: 500, midi: 67, lyric: 'ji', pinyin: '', groupId: 'g2' },
          { id: 'c2', start: 2500, length: 500, midi: 69, lyric: '', pinyin: '', groupId: 'g2' },
        ],
      }],
    }
    const savedDoc = docModule.normalizeScoreDoc(collideDoc)
    assert.deepEqual(savedDoc.tracks[0].notes.map((n) => n.groupId), ['g1', 'g1', 'b1', 'b1', 'g2', 'g2'])
    const again = docModule.normalizeScoreDoc(savedDoc)
    assert.deepEqual(again.tracks[0].notes.map((n) => n.groupId), ['g1', 'g1', 'b1', 'b1', 'g2', 'g2'], 'group id normalization is idempotent')

    const prepared = docModel.prepareEditorDoc(collideDoc, { title: 'collide', language: 'zh' })
    assert.deepEqual(prepared.tracks[0].notes.map((n) => n.groupId), ['g1', 'g1', 'b1', 'b1', 'g2', 'g2'])

    const gapped = docModel.prepareEditorDoc({
      version: 2, name: 'gapped', tempo: 120, ticksPerBeat: 1000,
      tracks: [{
        id: 'vt_main', kind: 'vocal', language: 'zh',
        notes: [
          { id: 'a', start: 0, length: 600, midi: 60, lyric: 'shuo', pinyin: '', groupId: 'g1' },
          { id: 'b', start: 601, length: 500, midi: 62, lyric: '-', pinyin: '', groupId: 'g1' },
          { id: 'c', start: 1500, length: 500, midi: 64, lyric: 'nin', pinyin: '', groupId: 'g2' },
        ],
      }],
    }, { title: 'gapped', language: 'zh' })
    assert.equal(gapped.tracks[0].notes[0].length, 600, 'manual note length is not rewritten to close group gaps')
    assert.equal(gapped.tracks[0].notes[1].length, 500, 'tail note length is kept verbatim')
    assert.equal(gapped.tracks[0].notes[1].groupId, gapped.tracks[0].notes[0].groupId, 'group membership is preserved without changing length')
    assert.equal(gapped.tracks[0].notes[2].start, 1500, 'gaps between groups are untouched')
  })

  await check('buildSegmentSynthRequest builds DCsynth phonemeState with DS groups, rest SP and exact durations', async () => {
    const segment = {
      index: 0, startTick: 1000, endTick: 3000, startSec: 1, endSec: 3, headPadSeconds: 0.1, tailPadSeconds: 0.1,
      notes: [
        { id: 'n1', startTick: 1000, endTick: 1500, startSec: 0, durSec: 0.25, midi: 60, lyric: '行', pinyin: '', groupId: 'g1', rest: false },
        { id: 'n2', startTick: 1500, endTick: 2000, startSec: 0.25, durSec: 0.25, midi: 62, lyric: '', pinyin: '', groupId: 'g1', rest: false },
        { id: 'gap', startTick: 2000, endTick: 2500, startSec: 0.5, durSec: 0.25, midi: 62, lyric: '', pinyin: '', groupId: 'gap:2000', rest: true, synthetic: true },
        { id: 'n3', startTick: 2500, endTick: 3000, startSec: 0.75, durSec: 0.25, midi: 64, lyric: '天', pinyin: '', groupId: 'g2', rest: false },
      ],
    }
    const payload = {
      members: [['n1', 'n2'], ['gap'], ['n3']],
      syllables: [
        { lyric: '行', pinyin: 'hang', phonemes: ['zh/h', 'zh/ang'], language: 'zh', unknown: false },
        { lyric: '', pinyin: '', phonemes: ['SP'], language: 'zh', unknown: false },
        { lyric: '天', pinyin: 'tian', phonemes: ['zh/t', 'zh/ian'], language: 'zh', unknown: false },
      ],
      effective: [0.1, 0.15, 0.25, 0.1, 0.4],
    }
    const config = { bpm: 120, ticksPerBeat: 1000, language: 'zh', meter: [4, 4] }
    const request = segmentRender.buildSegmentSynthRequest(segment, payload, config)
    assert.equal(request.phonemeState.version, 1)
    assert.deepEqual(request.phonemeState.phonemes, [
      { token: 'SP', language: 'zh' },
      { token: 'zh/h', language: 'zh' }, { token: 'zh/ang', language: 'zh' },
      { token: 'SP', language: 'zh' },
      { token: 'zh/t', language: 'zh' }, { token: 'zh/ian', language: 'zh' },
      { token: 'SP', language: 'zh' },
    ])
    assert.deepEqual(request.phonemeState.notes, [
      { midi: 60, duration: 0.1, rest: true },
      { midi: 60, duration: 0.25, rest: false },
      { midi: 62, duration: 0.25, rest: false },
      { midi: 62, duration: 0.25, rest: true },
      { midi: 64, duration: 0.25, rest: false },
      { midi: 64, duration: 0.1, rest: true },
    ])
    assert.deepEqual(request.phonemeState.groups, [
      { phonemes: 2, notes: 1 }, // [SP, zh/h] 头 SP 词收首声母，预算 = 头边距 0.1s
      { phonemes: 1, notes: 2 }, // [zh/ang] 覆盖拖音两音符
      { phonemes: 2, notes: 1 }, // [SP, zh/t] 内部休止 SP 收下一音节声母
      { phonemes: 1, notes: 1 }, // [zh/ian] 韵母落在 n3 拍点
      { phonemes: 1, notes: 1 }, // 尾边距 SP
    ])
    assert.equal(request.phonemeState.phonemeDurations.length, 7)
    assert.ok(Math.abs(request.phonemeState.phonemeDurations.reduce((sum, value) => sum + value, 0) - 1.2) <= 1e-9)
    // 韵母 zh/ang 起点 = 头组 [SP, zh/h] 时长之和 = 0.1s（声母在拍点前结束，韵母对齐拍点）
    const vowelStart = request.phonemeState.phonemeDurations[0] + request.phonemeState.phonemeDurations[1]
    assert.ok(Math.abs(vowelStart - 0.1) <= 1e-9)
    assert.deepEqual(request.notes.map((n) => n.syllable), ['hang', '-', 'SP', 'tian'])

    // Hanzi display lyric with no pinyin override is accepted in state mode.
    const bare = structuredClone(payload)
    bare.syllables[0].pinyin = ''
    bare.syllables[2].pinyin = ''
    const bareRequest = segmentRender.buildSegmentSynthRequest(segment, bare, config)
    assert.equal(bareRequest.phonemeState.groups.length, 5)

    // Legacy single-syllable tokens fall back to the notes path instead of state.
    const legacy = structuredClone(payload)
    legacy.syllables[0].phonemes = ['hang']
    legacy.syllables[2].phonemes = ['tian']
    const legacyRequest = segmentRender.buildSegmentSynthRequest(segment, legacy, config)
    assert.equal(legacyRequest.phonemeState, undefined)

    // Bare phoneme sequences (voicebanks without lang/ prefixes) build a state
    // render whose wire syllables still carry pinyin; single-token syllables in
    // the same segment remain state-eligible once another unit is multi-token.
    const barePhonemes = structuredClone(payload)
    barePhonemes.syllables[0].phonemes = ['h', 'ang']
    barePhonemes.syllables[2].phonemes = ['t', 'ian']
    const barePhonemeRequest = segmentRender.buildSegmentSynthRequest(segment, barePhonemes, config)
    assert.equal(barePhonemeRequest.phonemeState.version, 1)
    assert.ok(barePhonemeRequest.phonemeState.phonemes.some((p) => p.token === 'h'))
    assert.deepEqual(barePhonemeRequest.notes.map((n) => n.syllable), ['hang', '-', 'SP', 'tian'])

    // Two vowels inside one syllable unit cannot form one DS word.
    const badMulti = structuredClone(payload)
    badMulti.syllables[0].phonemes = ['zh/h', 'zh/a', 'zh/o']
    badMulti.effective = [0.05, 0.05, 0.05, 0.25, 0.2, 0.4]
    assert.throws(() => segmentRender.buildSegmentSynthRequest(segment, badMulti, config), /拆分为独立音节/)

    // Legacy Hanzi syllable without phonemes is still refused.
    const badSegment = {
      ...segment,
      notes: [{ id: 'bad', startTick: 1000, endTick: 2000, startSec: 0, durSec: 0.5, midi: 60, lyric: '行', pinyin: '', groupId: 'g9', rest: false }],
    }
    const badPayload = {
      members: [['bad']],
      syllables: [{ lyric: '行', pinyin: '', phonemes: ['SP'], language: 'zh', unknown: false }],
    }
    assert.throws(
      () => segmentRender.buildSegmentSynthRequest(badSegment, badPayload, config),
      (error) => error.code === 'invalid' && /缺少可唱音节|汉字/.test(error.message),
    )
  })

  await check('renderEditorSegment renders explicit phonemes via phonemeState and busts cache when phonemes change', async () => {
    const { SvsService } = await import('../core/service.js')
    const local = new SvsService()
    const requests = []
    const fake = {
      id: 'dcsynth', label: 'fake',
      capabilities: () => ({ pcm: true }),
      cacheKey: () => 'fake-voice-state',
      synthesize: async (request) => {
        requests.push(request)
        return { bytes: encodeWav(new Float32Array(8000).fill(0.1), 8000), format: 'wav' }
      },
    }
    local.registerSynth(fake)
    const previousProvider = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'dcsynth' })
    const memCache = new Map()
    const cache = { get: (k) => memCache.get(k), set: (k, v) => memCache.set(k, v) }
    try {
      const segment = {
        index: 0, startTick: 0, endTick: 2000, startSec: 0, endSec: 1, headPadSeconds: 0, tailPadSeconds: 0,
        notes: [
          { id: 'n1', startTick: 0, endTick: 1000, startSec: 0, durSec: 0.5, midi: 60, lyric: '行', pinyin: '', groupId: 'g1', rest: false },
          { id: 'n2', startTick: 1000, endTick: 2000, startSec: 0.5, durSec: 0.5, midi: 62, lyric: '天', pinyin: '', groupId: 'g2', rest: false },
        ],
      }
      const payload = {
        members: [['n1'], ['n2']],
        syllables: [
          { lyric: '行', pinyin: 'hang', phonemes: ['zh/h', 'zh/ang'], language: 'zh', unknown: false },
          { lyric: '天', pinyin: 'tian', phonemes: ['zh/t', 'zh/ian'], language: 'zh', unknown: false },
        ],
        effective: [0.2, 0.3, 0.15, 0.35],
      }
      const config = { bpm: 120, ticksPerBeat: 1000, language: 'zh', meter: [4, 4] }
      await segmentRender.renderEditorSegment(local, { segment, payload, config }, { retries: 0, cache })
      assert.equal(requests.length, 1)
      assert.equal(requests[0].phonemeState.phonemes.length, 4)
      // DS words start at vowels: [h ang t] [ian].
      assert.deepEqual(requests[0].phonemeState.groups, [{ phonemes: 3, notes: 1 }, { phonemes: 1, notes: 1 }])
      await segmentRender.renderEditorSegment(local, { segment, payload, config }, { retries: 0, cache })
      assert.equal(requests.length, 1, 'identical phoneme state hits the segment cache')
      const edited = structuredClone(payload)
      edited.syllables[0].phonemes = ['zh/x', 'zh/ing']
      await segmentRender.renderEditorSegment(local, { segment, payload: edited, config }, { retries: 0, cache })
      assert.equal(requests.length, 2, 'changing phonemes must bust the cache')
      assert.deepEqual(requests[1].phonemeState.phonemes.slice(0, 2), [
        { token: 'zh/x', language: 'zh' }, { token: 'zh/ing', language: 'zh' },
      ])
    } finally {
      library.writeConfig({ synthProvider: previousProvider })
    }
  })

  await check('DCsynth state entry validates RenderState and posts state (not notes) to /v1/{engine}/synth', async () => {
    const state = {
      version: 1,
      phonemes: [{ token: 'zh/h', language: 'zh' }, { token: 'zh/ang', language: 'zh' }],
      notes: [{ midi: 60, duration: 1, rest: false }],
      groups: [{ phonemes: 2, notes: 1 }],
      phonemeDurations: [0.3, 0.7],
    }
    const provider = createDcsynthSynth(() => ({
      providers: [{ id: 'dcsynth', builtin: true, name: 'DCsynth', protocol: 'dcsvs', baseUrl: 'https://dcsynth.test', token: 'tok', singer: 'bank', engine: 'diffsinger', speaker: '' }],
      activeProvider: 'dcsynth',
    }))
    provider.validate({ notes: [], phonemeState: state })
    assert.throws(
      () => provider.validate({ notes: [], phonemeState: { ...state, phonemes: [{ token: 'en/ae', language: 'zh' }, state.phonemes[1]] } }),
      /语言前缀/,
    )
    assert.throws(
      () => provider.validate({ notes: [], phonemeState: { ...state, phonemeDurations: [0.3, 0.6] } }),
      /phonemeDurations 总和/,
    )

    const originalFetch = globalThis.fetch
    let posted = null
    globalThis.fetch = async (target, init) => {
      assert.equal(String(target), 'https://dcsynth.test/v1/diffsinger/synth')
      posted = JSON.parse(init.body)
      const wav = encodeWav(new Float32Array(800).fill(0.1), 8000)
      const data = Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength).toString('base64')
      return Response.json({ type: 'result', audio: { sampleRate: 8000, channels: 1, format: 'wav', data } })
    }
    try {
      const request = {
        bpm: 120, meter: [4, 4], language: 'zh',
        notes: [{ midi: 60, start: 0, dur: 1, syllable: '行', role: 'sing' }],
        phonemeState: state,
      }
      const result = await provider.synthesize(request, new AbortController().signal)
      assert.equal(result.format, 'wav')
      assert.equal(posted.version, 1)
      assert.equal(posted.singer, 'bank')
      assert.equal(posted.audioFormat, 'wav')
      assert.equal(posted.language, undefined, 'state entry must not send score-entry language')
      assert.equal(posted.notes, undefined, 'state entry must not send score-entry notes')
      assert.deepEqual(posted.state, state)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  await check('editorLexicon compacts the voicebank table, authenticates and caches on disk', async () => {
    const lexiconModule = await import('../core/lexicon.js')
    const raw = {
      hang: ['zh/h', 'zh/ang'],
      nihao: ['zh/n', 'zh/i', 'zh/h', 'zh/ao'],
      hello: ['en/hh', 'en/ah', 'en/l', 'en/ow'],
      hi: ['en/hh', 'en/ay'],
      junk: 'not-an-array',
      bad: ['zh/h', 'en/ae'],
    }
    const zhTable = lexiconModule.compactLexicon(raw, 'zh')
    assert.deepEqual(Object.keys(zhTable).sort(), ['hang', 'nihao'])
    const enTable = lexiconModule.compactLexicon(raw, 'en')
    assert.deepEqual(Object.keys(enTable), ['hi'], 'only single-vowel en entries stay')
    const bareZh = lexiconModule.compactLexicon({
      chuang: ['ch', 'uang'], wai: ['w', 'uai'], a: ['a'], sp: ['SP'],
      hello: ['en/ae'], mixed: ['ch', 'en/ae'], bad: ['ch uang'], punct: ['ch-u'],
    }, 'zh')
    assert.deepEqual(bareZh, { chuang: ['ch', 'uang'], wai: ['w', 'uai'], a: ['a'], sp: ['SP'] }, 'bare phoneme tokens (no lang/ prefix) are accepted for zh')
    assert.deepEqual(
      lexiconModule.compactLexicon({ hi: ['HH', 'AY1'], no: ['HH', 'AY1', 'OW1'] }, 'en'),
      { hi: ['HH', 'AY1'] },
      'bare uppercase en tokens with stress digits count one vowel',
    )
    assert.deepEqual(
      lexiconModule.lexiconTokens(raw),
      ['en/ae', 'en/ah', 'en/ay', 'en/hh', 'en/l', 'en/ow', 'zh/ang', 'zh/ao', 'zh/h', 'zh/i', 'zh/n'],
    )

    const prev = library.readConfig()
    const originalFetch = globalThis.fetch
    let fetches = 0
    const base = 'https://lexicon.example.test'
    const singer = 'bank_lex'
    const table = { hang: ['zh/h', 'zh/ang'], xing: ['zh/x', 'zh/ing'], hello: ['en/hh', 'en/ah', 'en/l', 'en/ow'] }
    globalThis.fetch = async (target, init) => {
      fetches += 1
      assert.equal(String(target), `${base}/v1/voicebanks/${singer}/lexicon/zh`)
      assert.equal(init.headers.authorization, 'Bearer lex-token')
      return Response.json({ version: 1, singer, language: 'zh', table })
    }
    const cacheFile = lexiconModule.lexiconCachePath(base, singer, 'zh')
    try {
      rmSync(cacheFile, { force: true })
      library.writeConfig({
        providers: [{ ...prev.providers[0], baseUrl: base, token: 'lex-token', singer }],
        activeProvider: 'dcsynth',
      })
      const first = await lexiconModule.editorLexicon({ language: 'zh' })
      assert.equal(fetches, 1)
      assert.equal(first.singer, singer)
      assert.equal(first.language, 'zh')
      assert.deepEqual(first.table, { hang: ['zh/h', 'zh/ang'], xing: ['zh/x', 'zh/ing'] })
      assert.deepEqual(first.tokens, ['en/ah', 'en/hh', 'en/l', 'en/ow', 'zh/ang', 'zh/h', 'zh/ing', 'zh/x'])
      assert.equal(existsSync(cacheFile), true)
      const second = await lexiconModule.editorLexicon({ language: 'zh' })
      assert.equal(fetches, 1, 'second load is served from the disk cache')
      assert.deepEqual(second.table, first.table)
      await lexiconModule.editorLexicon({ language: 'zh', force: true })
      assert.equal(fetches, 2, 'force bypasses the cache')
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prev.providers, activeProvider: prev.activeProvider })
      rmSync(cacheFile, { force: true })
    }
  })

  await check('workbench resolves Hanzi lyrics via pinyin; editorSongView fills sidecar line syllables for playback', async () => {
    const docModule = await import('../core/document.js')
    const syllables = await import('../core/syllables.js')
    const filledResolve = editorBackendModule.resolveDcliltSyllable('行', 'hang', 'zh')
    assert.equal(filledResolve.unknown, false)
    assert.equal(filledResolve.pinyin, 'hang')
    assert.deepEqual(filledResolve.tokens, ['hang'])
    assert.equal(editorBackendModule.resolveDcliltSyllable('行', '行', 'zh').unknown, true)

    const id = 'sq_piano_sidecar'
    const scoreDoc = docModule.studioDocFromNotes([
      { id: 'n1', start: 0, length: 1000, midi: 60, lyric: '东' },
      { id: 'n2', start: 1000, length: 1000, midi: 62, lyric: '-' },
      { id: 'n3', start: 2000, length: 1000, midi: 64, lyric: '街' },
    ], { name: 'sidecar', tempo: 120, ticksPerBeat: 1000, language: 'zh' })
    const now = new Date().toISOString()
    library.putSong({
      id, title: 'sidecar', intro: '', language: 'zh', score: scoreDoc, breaks: [], annotations: [],
      createdAt: now, updatedAt: now, manual: {}, formatVersion: 8, scorePath: `scores/${id}.osr`,
    })
    try {
      const song = library.getSong(id)
      const tokens = ['dong', '-', 'jie']
      syllables.writeSyllableLines(id, undefined, [{
        fingerprint: syllables.lineFingerprint(docModule.beatNotesOfDoc(song.score)),
        syllables: tokens,
        languages: ['zh', 'zh', 'zh'],
      }])
      const view = workspace.editorSongView(song)
      assert.deepEqual(view.score.tracks[0].notes.map((n) => n.pinyin), tokens)
      assert.deepEqual(view.notes.map((n) => n.pinyin), tokens)
      assert.deepEqual(song.score.tracks[0].notes.map((n) => n.pinyin), ['', '', ''], 'stored score stays untouched')

      const editorDoc = docModel.prepareEditorDoc(view.score, { title: 'sidecar', language: 'zh' })
      const track = editorDoc.tracks[0]
      const timeline = omniResolveTimeline(editorDoc, 0, 1 << 26, track.id)
      const segments = omniSplitSegments(timeline, 0.2)
      const resolve = (lyric, pinyin) => editorBackendModule.resolveDcliltSyllable(lyric, pinyin, 'zh')
      const unknown = []
      const sung = []
      for (const segment of segments) {
        const { payload } = omniBuildSegmentPayloadDetailed(segment, resolve, { language: 'zh', trackLanguage: 'zh' })
        unknown.push(...payload.unknown)
        const request = segmentRender.buildSegmentSynthRequest(segment, payload, {
          bpm: editorDoc.tempo, ticksPerBeat: editorDoc.ticksPerBeat, language: 'zh', meter: [4, 4],
        })
        sung.push(...request.notes.filter((n) => n.role === 'sing').map((n) => n.syllable))
      }
      assert.deepEqual(unknown, [])
      assert.deepEqual(sung, tokens)
    } finally {
      rmSync(syllables.syllableCachePath(id, undefined), { force: true })
      library.removeSong(id)
    }
  })

  await check('withStudioNotes invalidates syllable specs only when pronunciation fields change', async () => {
    const docModule = await import('../core/document.js')
    const spec = {
      phonemes: ['zh/n', 'zh/i'],
      language: 'zh',
      automation: { durations: [0.1, 0.4], signature: 'sig-a' },
      user: { offsets: { '0': 0.05 }, signature: 'sig-a' },
    }
    const baseDoc = docModule.studioDocFromNotes([
      { id: 'n1', start: 0, length: 1000, midi: 60, lyric: '你', pinyin: 'ni', language: 'zh' },
      { id: 'n2', start: 1000, length: 1000, midi: 62, lyric: '好', pinyin: 'hao', language: 'zh' },
      { id: 'n3', start: 2000, length: 1000, midi: 64, lyric: '吗', pinyin: 'ma', language: 'zh' },
      { id: 'n4', start: 3000, length: 1000, midi: 65, lyric: '呀', pinyin: 'ya', language: 'zh' },
      { id: 'n5', start: 4000, length: 1000, midi: 67, lyric: '呢', pinyin: 'ne', language: 'zh' },
    ].map((note) => ({ ...note, syllable: structuredClone(spec) })), { name: 'specs', tempo: 120, ticksPerBeat: 1000, language: 'zh' })
    const nextNotes = docModule.docNotes(baseDoc).map((note) => {
      if (note.id === 'n1') return { ...note, lyric: '换' }
      if (note.id === 'n2') return { ...note, pinyin: 'huan' }
      if (note.id === 'n3') return { ...note, language: 'en' }
      if (note.id === 'n4') return { ...note, length: 1500 }
      if (note.id === 'n5') { const { language: _drop, ...rest } = note; return rest }
      return note
    })
    const next = docModule.withStudioNotes(baseDoc, nextNotes)
    const notes = vocalNotesOf(next)
    assert.equal(notes[0].syllable, undefined, 'lyric change drops stale syllable spec')
    assert.equal(notes[1].syllable, undefined, 'pinyin change drops stale syllable spec')
    assert.equal(notes[2].syllable, undefined, 'language override change drops stale syllable spec')
    assert.deepEqual(notes[3].syllable, spec, 'pure duration change keeps syllable spec intact')
    assert.equal(notes[4].syllable, undefined, 'clearing language override drops stale syllable spec')
  })

  await check('line lyric/language edits and canvas beat-note edits do not leave stale syllable specs', async () => {
    const docModule = await import('../core/document.js')
    const ingestModule = await import('../core/ingest.js')
    const spec = { phonemes: ['zh/h', 'zh/ong'], language: 'zh' }
    const baseDoc = docModule.studioDocFromNotes([
      { id: 'a1', start: 0, length: 1000, midi: 60, lyric: '行', language: 'zh' },
      { id: 'a2', start: 1000, length: 1000, midi: 62, lyric: '街', language: 'zh' },
    ].map((note) => ({ ...note, syllable: { ...spec } })), { name: 'ingest-specs', tempo: 120, ticksPerBeat: 1000, language: 'zh' })

    const lyricSong = { score: baseDoc, breaks: [], lines: [{ first: 0, last: 1 }], language: 'zh', manual: {} }
    ingestModule.applySyllableEdits(lyricSong, [{ index: 0, syllable: '星' }])
    let notes = vocalNotesOf(lyricSong.score)
    assert.equal(notes[0].syllable, undefined)
    assert.deepEqual(notes[1].syllable, spec)

    const langSong = { score: baseDoc, breaks: [], lines: [{ first: 0, last: 1 }], language: 'zh', manual: {} }
    ingestModule.applyLanguageEdits(langSong, [{ index: 0, language: 'en' }])
    notes = vocalNotesOf(langSong.score)
    assert.equal(notes[0].syllable, undefined, 'language edit invalidates stored syllable spec')
    assert.deepEqual(notes[1].syllable, spec)

    const cstate = canvasModule.createCanvas({ session: 'unit-test-canvas-spec', title: '画布音素', bpm: 90, language: 'zh' })
    cstate.notes = [
      { midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: '风', pinyin: 'feng', groupId: 'g1' },
      { midi: 62, pitch: 'D4', start: 1, dur: 1, syllable: '雨', pinyin: 'yu', groupId: 'g2' },
    ]
    const withSpecs = structuredClone(cstate.score)
    vocalNotesOf(withSpecs)[0].syllable = { phonemes: ['zh/f', 'zh/eng'], language: 'zh' }
    vocalNotesOf(withSpecs)[1].syllable = { phonemes: ['zh/y', 'zh/v'], language: 'zh' }
    cstate.score = withSpecs
    const edited = cstate.notes.map((note) => ({ ...note }))
    edited[0].pinyin = 'fong'
    edited[1].dur = 1.5
    cstate.notes = edited
    const cnotes = vocalNotesOf(cstate.score)
    assert.equal(cnotes[0].syllable, undefined, 'canvas pinyin change drops preserved syllable spec')
    assert.deepEqual(cnotes[1].syllable, { phonemes: ['zh/y', 'zh/v'], language: 'zh' }, 'canvas timing-only change keeps syllable spec')
  })

  await check('DSPX export judges rests by lyric without reading syllable specs and emits empty phoneme slots', async () => {
    const docModule = await import('../core/document.js')
    const { dspxAdapter, writeDspx, parseDspx } = await import('../core/dspx/index.js')
    const { dspxImporter } = await import('../core/import/dspx-importer.js')
    const doc = docModule.studioDocFromNotes([
      { id: 'c1', start: 0, length: 480, midi: 60, lyric: '你', groupId: 'g1', syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' } },
      { id: 't1', start: 480, length: 480, midi: 62, lyric: '', groupId: 'g1' },
      { id: 'e1', start: 960, length: 480, midi: 64, lyric: '', groupId: 'gEmpty', syllable: { phonemes: ['zh/h'], language: 'zh' } },
      { id: 'e2', start: 1440, length: 480, midi: 65, lyric: '', groupId: 'gEmpty' },
    ], { name: 'dspx-lyric-only', tempo: 120, ticksPerBeat: 480, language: 'zh' })

    const fromDocBytes = dspxAdapter.fromDoc(doc, { compress: false })
    const writeBytes = writeDspx(doc, { compress: false })
    assert.deepEqual(fromDocBytes, writeBytes)
    const root = JSON.parse(new TextDecoder().decode(fromDocBytes))
    const exported = root.content.tracks[0].clips[0].notes
    assert.equal(exported.length, 2, 'lyric-less group is skipped even if it carries an explicit syllable spec')
    assert.deepEqual(exported.map((n) => n.lyric), ['你', '-'])
    for (const note of exported) {
      assert.deepEqual(note.phonemes, { edited: [], original: [] })
      assert.deepEqual(note.pronunciation, { edited: '', original: '' })
    }

    const parsed = parseDspx(fromDocBytes)
    assert.ok(parsed.entries[0].notes.every((n) => !('syllable' in n)))
    const importedDspx = dspxImporter.import(fromDocBytes, { name: 'export.dspx' })
    const mat = importedDspx.materialize(importedDspx.candidates[0].id)
    assert.deepEqual(mat.notes.map((n) => n.syllable), ['你', '-'])
    assert.ok(mat.notes.every((n) => !('phonemes' in n) && typeof n.syllable === 'string'))
  })

  await check('editorSongView skips sidecar pinyin backfill on notes with explicit phoneme specs', async () => {
    const docModule = await import('../core/document.js')
    const syllables = await import('../core/syllables.js')
    const id = 'sq_piano_sidecar_explicit'
    const scoreDoc = docModule.studioDocFromNotes([
      { id: 'e1', start: 0, length: 1000, midi: 60, lyric: '行', pinyin: '', syllable: { phonemes: ['zh/h', 'zh/ang'], language: 'zh' } },
      { id: 'e2', start: 1000, length: 1000, midi: 62, lyric: '风', pinyin: '' },
    ], { name: 'sidecar-explicit', tempo: 120, ticksPerBeat: 1000, language: 'zh' })
    const now = new Date().toISOString()
    library.putSong({
      id, title: 'sidecar-explicit', intro: '', language: 'zh', score: scoreDoc, breaks: [], annotations: [],
      createdAt: now, updatedAt: now, manual: {}, formatVersion: 8, scorePath: `scores/${id}.osr`,
    })
    try {
      const song = library.getSong(id)
      const tokens = ['hang', 'feng']
      syllables.writeSyllableLines(id, undefined, [{
        fingerprint: syllables.lineFingerprint(docModule.beatNotesOfDoc(song.score)),
        syllables: tokens,
        languages: ['zh', 'zh'],
      }])
      const view = workspace.editorSongView(song)
      assert.deepEqual(view.score.tracks[0].notes.map((n) => n.pinyin), ['', 'feng'])
      assert.deepEqual(song.score.tracks[0].notes.map((n) => n.pinyin), ['', ''], 'stored score stays untouched')
    } finally {
      rmSync(syllables.syllableCachePath(id, undefined), { force: true })
      library.removeSong(id)
    }
  })

  await check('svs-api.mjs bridges canvases, score.save and optimistic conflicts', async () => {
    const bridgeDir = join(tempHome, 'api-bridge-test')
    const run = (op) => {
      const proc = spawnSync(process.execPath, [join(root, 'bin', 'svs-api.mjs'), '--data-dir', bridgeDir], {
        input: JSON.stringify(op), encoding: 'utf8', timeout: 30_000,
      })
      assert.equal(proc.status, 0, proc.stderr)
      return JSON.parse(proc.stdout)
    }
    try {
      const caps = run({ op: 'capabilities' })
      assert.equal(caps.ok, true)
      assert.equal(caps.value.songEditor.scoreEditor, true)
      const list = run({ op: 'songs' })
      const firstId = list.value.songs[0].id
      const got = run({ op: 'song', id: firstId }).value.song
      const score = structuredClone(got.score)
      score.tracks[0].notes[0].midi = 70
      const saved = run({ op: 'score.save', id: firstId, patch: { score, expectedUpdatedAt: got.updatedAt, title: `${got.title}-桥` } })
      assert.equal(saved.ok, true, JSON.stringify(saved))
      assert.equal(saved.value.song.score.tracks[0].notes[0].midi, 70)
      const stale = run({ op: 'score.save', id: firstId, patch: { score, expectedUpdatedAt: got.updatedAt } })
      assert.equal(stale.ok, false)
      assert.equal(stale.error.code, 'conflict')
      assert.equal(run({ op: 'canvases' }).value.canvases.length >= 0, true)
      assert.equal(run({ op: 'canvas.save', key: 'nope_key', patch: {} }).error.code, 'invalid')
      assert.equal(run({ op: 'canvas.get', key: 'missing_key_1' }).error.code, 'not-found')
      const predict = run({ op: 'segment.predict', body: {} })
      assert.equal(predict.ok, false)
      assert.equal(predict.error.code, 'invalid')
    } finally {
      rmSync(bridgeDir, { recursive: true, force: true })
    }
  })

  console.log('\ncommand parsing')
  console.log('\nannotations')
  await check('normalizeAnnotations validates line, kind, text and ids', () => {
    const list = annotations.normalizeAnnotations([
      { line: 1, kind: 'sing', text: ' 轻声 ' },
      { id: 'an_abcd1234', line: 2, kind: 'section', text: '副歌' },
    ], 2)
    assert.match(list[0].id, /^an_[0-9a-z]{4,32}$/)
    assert.deepEqual(list[0], { id: list[0].id, line: 1, kind: 'sing', text: '轻声' })
    assert.equal(list[1].id, 'an_abcd1234')
    assert.throws(() => annotations.normalizeAnnotations([{ line: 3, text: 'x' }], 2), /choose 1\.\.2/)
    assert.throws(() => annotations.normalizeAnnotations([{ line: 1, text: 'x', kind: 'loud' }], 2), /kind/)
    assert.throws(() => annotations.normalizeAnnotations([{ line: 1, text: ' ' }], 2), /non-empty/)
    assert.throws(() => annotations.normalizeAnnotations([{ line: 1, text: 'a\nb' }], 2), /one line/)
    assert.throws(() => annotations.normalizeAnnotations([{ line: 1, text: 'x', id: 'bad' }], 2), /ids are generated/)
    assert.throws(
      () => annotations.normalizeAnnotations([{ line: 1, text: 'x', id: 'an_abcd1234' }, { line: 2, text: 'y', id: 'an_abcd1234' }], 2),
      /repeats id/,
    )
    assert.throws(() => annotations.normalizeAnnotations('x', 2), /array/)
  })
  await check('remapAnnotations follows the first note of its old line', () => {
    const oldLines = score.buildLines(song.notes, [8])
    const newLines = score.buildLines(song.notes, [2, 4, 8])
    const input = [{ id: 'an_abcd1234', line: 2, kind: 'section', text: '副歌' }]
    // Old line 2 starts at note 8, which is line 4 of the new split.
    assert.equal(annotations.remapAnnotations(input, oldLines, newLines)[0].line, 4)
    const first = annotations.remapAnnotations(input.map((entry) => ({ ...entry, line: 1 })), oldLines, newLines)
    assert.equal(first[0].line, 1)
  })

  const { tokenize, parseTokens, parseLyricBlocks } = await import('../core/cli.js')
  await check('tokenize keeps quoted arguments together', () => {
    assert.deepEqual(tokenize('song rename sq_1 "晚风 轻"'), ['song', 'rename', 'sq_1', '晚风 轻'])
  })
  await check('tokenize keeps backslashes in Windows paths', () => {
    assert.deepEqual(tokenize('import analyze "E:\\scores\\my song.mid"'), ['import', 'analyze', 'E:\\scores\\my song.mid'])
    assert.deepEqual(tokenize('import analyze E:\\scores\\song.mid'), ['import', 'analyze', 'E:\\scores\\song.mid'])
    assert.deepEqual(tokenize('song rename sq_1 "a \\"b\\" c"'), ['song', 'rename', 'sq_1', 'a "b" c'])
  })
  await check('tokenize reports an unterminated quote', () => {
    assert.throws(() => tokenize('song show "abc'), /not closed/)
  })
  await check('parseTokens splits flags from positionals', () => {
    const { positional, flags } = parseTokens(tokenize('lyrics show sq_1 --lines 1,3 --json'))
    assert.deepEqual(positional, ['lyrics', 'show', 'sq_1'])
    assert.equal(flags.get('lines'), '1,3')
    assert.equal(flags.get('json'), true)
  })
  await check('parseLyricBlocks reads several blocks and ignores outside text', () => {
    const blocks = parseLyricBlocks('junk\n# START_UPDATE 1\n啊啊\n# END_UPDATE\n# START_UPDATE 3\n哦\n# END_UPDATE\ntail')
    assert.deepEqual(blocks, [{ line: 1, text: '啊啊' }, { line: 3, text: '哦' }])
  })
  await check('parseLyricBlocks accepts the number on the first content line', () => {
    assert.deepEqual(parseLyricBlocks('# START_UPDATE\n2:\n啊啊\n# END_UPDATE'), [{ line: 2, text: '啊啊' }])
  })
  await check('parseLyricBlocks rejects an unclosed block', () => {
    assert.throws(() => parseLyricBlocks('# START_UPDATE 1\n啊啊'), /never closed/)
  })
  await check('parseLyricBlocks carries an optional language after the line number', () => {
    assert.deepEqual(parseLyricBlocks('# START_UPDATE 2 en\nla la la\n# END_UPDATE'), [{ line: 2, text: 'la la la', language: 'en' }])
    assert.deepEqual(parseLyricBlocks('# START_UPDATE\n3 zh\n啊啊\n# END_UPDATE'), [{ line: 3, text: '啊啊', language: 'zh' }])
  })
  await check('parseLines expands ranges and rejects out-of-range lines', () => {
    assert.deepEqual(score.parseLines('1,3-5', 5), [1, 3, 4, 5])
    assert.throws(() => score.parseLines('6', 5), /outside this song \(1\.\.5\)/)
  })

  console.log('\nhost wiring')
  const { apply } = await import('../index.js')
  /** @type {any[]} */ const tools = []
  /** @type {any[]} */ const routes = []
  /** @type {Map<string, any>} */ const provided = new Map()
  const ctx = {
    tools: { register: (tool) => { tools.push(tool); return () => {} } },
    provide: (key, value) => { provided.set(key, value) },
    get: (key) => (key === 'webServer' ? ctx.webServer : provided.get(key)),
    inject: (_names, callback) => callback(ctx),
    effect: (fn) => fn(),
    webServer: { host: '127.0.0.1', port: 3080, register: (route) => { routes.push(route); return () => {} } },
  }
  apply(ctx)
  const published = provided.get('svs')
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  await check('provides ctx.svs and registers six tools', () => {
    assert.ok(published instanceof SvsService)
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ['svs', 'svs_canvas', 'svs_canvas_edit', 'svs_canvas_read', 'svs_melody', 'svs_sing'])
  })
  await check('registers the /svs route', () => {
    assert.equal(routes.length, 1)
    assert.equal(routes[0].path, '/svs')
  })
  await check('declares required host authentication on the /svs route', () => {
    assert.equal(routes[0].auth, 'required')
  })

  const { runCli } = await import('../core/cli.js')
  const run = async (command, input) => {
    // Core CLI behaviour tests run legacy write commands directly on runCli;
    // the model-facing `svs` tool itself blocks them (asserted separately below).
    const tokens = String(command).trim().split(/\s+/).filter(Boolean)
    if (tokens[0] === 'edit' || tokens[0] === 'compose' || (tokens[0] === 'lyrics' && tokens[1] === 'update')) {
      return (await runCli(command, input, { service: published })).output
    }
    const args = input === undefined ? { command } : { command, input }
    return (await byName.svs.execute(args, {})).output
  }
  let copyId = ''

  await check('svs help prints the grammar', async () => {
    const output = await run('help')
    assert.match(output, /svs song list/)
    assert.match(output, /song breaks/)
    assert.match(output, /annotations add/)
    assert.match(output, /START_UPDATE/)
    assert.match(output, /song language/)
    assert.match(output, /1-based/)
  })
  await check('svs ignores a leading echoed "svs" prefix instead of failing', async () => {
    assert.match((await byName.svs.execute({ command: 'svs help' }, {})).output, /svs song list/)
    assert.match(await run('svs song list'), /Test Song/)
    // The prefix must not slip past the model-tool guard for canvas-only verbs.
    await assert.rejects(() => byName.svs.execute({ command: 'svs compose --json' }, {}), /画布/)
    await assert.rejects(() => byName.svs.execute({ command: 'svs edit sq_x --name a' }, {}), /画布/)
    await assert.rejects(() => byName.svs.execute({ command: 'svs lyrics update sq_x' }, {}), /画布/)
  })
  await check('svs caps lists the registered surfaces', async () => {
    const output = await run('caps')
    assert.match(output, /version: \d+\.\d+\.\d+/)
    assert.match(output, /importers: midi/)
    assert.match(output, /operations: transpose/)
  })
  await check('svs version reports the running package version', async () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    assert.equal(await run('version'), `DClilt ${pkg.version}`)
    assert.equal(await run('--version'), `DClilt ${pkg.version}`)
    assert.deepEqual(JSON.parse(await run('version --json')), { version: pkg.version })
    assert.deepEqual(JSON.parse(await run('--version --json')), { version: pkg.version })
    assert.match(await run('help'), /version \[--json\]/)
  })
  await check('svs song list shows title and intro', async () => {
    await run(`song intro ${song.id} 一首测试曲`)
    const output = await run('song list')
    assert.match(output, /Test Song/)
    assert.match(output, /一首测试曲/)
  })
  await check('svs song list --json is machine readable', async () => {
    const parsed = JSON.parse(await run('song list --json'))
    assert.equal(parsed.songs[0].id, song.id)
    assert.equal(parsed.songs[0].intro, '一首测试曲')
  })
  await check('svs song brief is the one screen a singer needs', async () => {
    const output = await run(`song brief ${song.id}`)
    assert.match(output, /· 2 lines · 12 notes · /)
    assert.match(output, /· lang zh ·/)
    assert.match(output, /^1│ 晚风穿过旧站台啊 {2}\(8 notes · 1–8\) · rest@8 1s$/m)
    assert.match(output, /^2│ .*\(4 notes · 9–12\)/m)
    assert.match(output, /^sing: range "p1\.\.p2" · 2 entries · syllables 8\/4 · breathe 8$/m)
  })
  await check('svs resolves a song by title and refuses an ambiguous one', async () => {
    const first = library.copySong(song.id, { title: '夜航' })
    const second = library.copySong(song.id, { title: '夜航灯' })
    try {
      assert.match(await run('song brief 夜航'), new RegExp(first.id))
      assert.match(await run('song brief 夜航灯'), new RegExp(second.id))
      assert.match(await run(`song brief ${second.id}`), new RegExp(second.id))
      await assert.rejects(() => run('song brief 夜'), /2 songs start with "夜"/)
      await assert.rejects(() => run('song brief 不存在的歌'), /no song is "不存在的歌"; known songs: /)
    } finally {
      library.removeSong(first.id)
      library.removeSong(second.id)
    }
  })
  await check('svs song rename changes the title', async () => {
    const output = await run(`song rename ${song.id} 新标题`)
    assert.match(output, /Renamed/)
    assert.equal(library.getSong(song.id).title, '新标题')
  })
  await check('svs song intro sets and clears the intro', async () => {
    await run(`song intro ${song.id} 普通简介`)
    assert.equal(library.getSong(song.id).intro, '普通简介')
    await run(`song intro ${song.id}`)
    assert.equal(library.getSong(song.id).intro, '')
  })
  await check('svs song language reads and sets the default language', async () => {
    const copy = library.copySong(song.id, { title: 'Lang Song' })
    try {
      assert.match(await run(`song language ${copy.id}`), /sings in zh/)
      assert.match(await run(`song language ${copy.id} EN`), /language to en/)
      assert.equal(library.getSong(copy.id).language, 'en')
      assert.equal(JSON.parse(await run(`song language ${copy.id} --json`)).language, 'en')
      assert.match(await run(`song show ${copy.id}`), /language: en/)
      await assert.rejects(() => run(`song language ${copy.id} 123`), /not a language code/)
      assert.equal(library.getSong(copy.id).language, 'en')
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('svs song copy makes an independent song', async () => {
    const output = await run(`song copy ${song.id} --title 副本`)
    copyId = /to (sq_[0-9a-f]+)/.exec(output)[1]
    const copy = library.getSong(copyId)
    assert.equal(copy.title, '副本')
    assert.equal(copy.copiedFrom.songId, song.id)
    assert.equal(copy.notes.length, song.notes.length)
    await run(`song rename ${copyId} 副本二`)
    assert.equal(library.getSong(song.id).title, '新标题')
    assert.equal(library.getSong(copyId).title, '副本二')
  })
  await check('svs lyrics show numbers lines from 1 and marks the silence', async () => {
    const output = await run(`lyrics show ${song.id}`)
    assert.match(output, /1│ 晚风穿过旧站台啊 {2}\(8 notes · 1–8\) · rest after 8: 1 s/)
    assert.match(output, /2│ .*\(4 notes · 9–12\)/)
  })
  await check('svs lyrics show --lines selects a subset', async () => {
    const parsed = JSON.parse(await run(`lyrics show ${song.id} --lines 2 --json`))
    assert.deepEqual(parsed.lines.map((entry) => entry.line), [2])
  })
  await check('svs notes show returns pitch rows for a line', async () => {
    const parsed = JSON.parse(await run(`notes show ${song.id} --lines 2 --json`))
    assert.equal(parsed.lines[0].line, 2)
    assert.equal(parsed.lines[0].notes.length, 4)
    assert.equal(parsed.lines[0].notes[0].pitch, 'C4')
    assert.equal(parsed.lines[0].notes[0].midi, undefined)
    const full = JSON.parse(await run(`notes show ${song.id} --lines 2 --full --json`))
    assert.equal(full.lines[0].notes[0].midi, 60)
    assert.equal(typeof full.lines[0].notes[0].start, 'number')
  })
  await check('svs lyrics show reports the silence in JSON too', async () => {
    const parsed = JSON.parse(await run(`lyrics show ${song.id} --json`))
    assert.deepEqual(parsed.lines[0].rests, [{ after: 8, beats: 2, seconds: 1 }])
    assert.equal(parsed.lines[0].first, 1)
    assert.equal(parsed.lines[0].last, 8)
    assert.equal(parsed.lines[1].rests.length, 0)
  })
  await check('svs annotations add, show, update and remove round-trip', async () => {
    const copy = library.copySong(song.id, { title: 'Annotated' })
    try {
      const added = await run(`annotations add ${copy.id} --line 1 --kind sing "轻声，句尾渐弱"`)
      assert.match(added, /Added an_[0-9a-z]{4,32} to line 1 \[演唱\] 轻声，句尾渐弱/)
      const shown = JSON.parse(await run(`annotations show ${copy.id} --json`))
      assert.equal(shown.total, 1)
      assert.equal(shown.lines[0].line, 1)
      assert.equal(shown.lines[0].annotations[0].kind, 'sing')
      assert.equal(shown.lines[0].annotations[0].text, '轻声，句尾渐弱')
      const annotationId = shown.lines[0].annotations[0].id
      assert.match(await run(`annotations show ${copy.id}`), new RegExp(annotationId))
      const listed = await run('song list')
      assert.match(listed, /ANN/)
      assert.match(listed, new RegExp(`${copy.id}.*\\b1\\b`))

      const lyrics = await run(`lyrics show ${copy.id}`)
      assert.match(lyrics, /↳ \[演唱\] 轻声，句尾渐弱/)
      const lyricsJson = JSON.parse(await run(`lyrics show ${copy.id} --json`))
      assert.equal(lyricsJson.lines[0].annotations[0].id, annotationId)
      const songShow = await run(`song show ${copy.id}`)
      assert.match(songShow, /annotations: 1/)
      assert.match(songShow, /line 1 \[演唱\] 轻声，句尾渐弱/)
      assert.equal(JSON.parse(await run(`song show ${copy.id} --json`)).annotations[0].id, annotationId)

      const updated = await run(`annotations update ${copy.id} ${annotationId} --line 2 --kind section "副歌从这里开始"`)
      assert.match(updated, /Updated/)
      const after = JSON.parse(await run(`annotations show ${copy.id} --json`))
      assert.equal(after.lines[0].line, 2)
      assert.equal(after.lines[0].annotations[0].kind, 'section')
      assert.equal(after.lines[0].annotations[0].text, '副歌从这里开始')

      await run(`annotations remove ${copy.id} ${annotationId}`)
      assert.equal(JSON.parse(await run(`annotations show ${copy.id} --json`)).total, 0)
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('svs annotations clear needs --yes and can target one line', async () => {
    const copy = library.copySong(song.id, { title: 'Clear Annotations' })
    try {
      await run(`annotations add ${copy.id} --line 1 第一行提示`)
      await run(`annotations add ${copy.id} --line 2 第二行提示`)
      await assert.rejects(() => run(`annotations clear ${copy.id}`), /without --yes/)
      const one = JSON.parse(await run(`annotations clear ${copy.id} --line 1 --yes --json`))
      assert.equal(one.removed, 1)
      assert.equal(JSON.parse(await run(`annotations show ${copy.id} --json`)).total, 1)
      const all = JSON.parse(await run(`annotations clear ${copy.id} --yes --json`))
      assert.equal(all.removed, 1)
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('svs annotations reject unknown lines, kinds, text and ids', async () => {
    await assert.rejects(() => run(`annotations add ${song.id} --line 99 x`), /outside this song/)
    await assert.rejects(() => run(`annotations add ${song.id} --line 1 --kind loud x`), /not one of/)
    await assert.rejects(() => run(`annotations add ${song.id} --line 1`), /needs text/)
    await assert.rejects(() => run(`annotations update ${song.id} an_abcd1234 x`), /no annotation/)
  })
  await check('svs notes show prints the pitch, and --full the timing', async () => {
    const output = await run(`notes show ${song.id} --lines 1`)
    assert.match(output, /^line 1 \(8 note\(s\) · 1–8\)$/m)
    assert.match(output, /^\s+1\s+C4\s+晚/m)
    assert.doesNotMatch(output, /start/)
    assert.match(output, /rest 1 s/)
    const full = await run(`notes show ${song.id} --lines 1 --full`)
    assert.match(full, /^\s+1\s+C4\s+start\s+0\s+dur\s+1/m)
    const parsed = JSON.parse(await run(`notes show ${song.id} --lines 1 --json`))
    assert.equal(parsed.lines[0].notes[0].number, 1)
    assert.equal(parsed.lines[0].notes[7].rest, 1)
    assert.equal(parsed.lines[0].notes[0].rest, undefined)
  })
  await check('svs lyrics show and notes show can read a variant', async () => {
    const lyrics = JSON.parse(await run(`lyrics show ${song.id} --variant v1 --json`))
    assert.equal(lyrics.variant, 'v1')
    assert.equal(lyrics.lines.length, 2)
    const brief = await run(`song brief ${song.id} --variant v1`)
    assert.match(brief, /· v1\)/)
    assert.match(brief, /^sing: range "p1\.\.p\d+"/m)
    assert.doesNotMatch(brief, /↳/)
    const notes = JSON.parse(await run(`notes show ${song.id} --variant v1 --lines 1 --full --json`))
    assert.equal(notes.lines[0].notes[0].number, 1)
    assert.equal(notes.lines[0].notes[0].midi, 58)
    await assert.rejects(() => run(`lyrics show ${song.id} --variant v99 --json`), /has no variant "v99"/)
  })
  await check('svs lyrics update rewrites one line from a block', async () => {
    await run(`lyrics update ${song.id}`, '# START_UPDATE 1\n新词八个字啊啊啊\n# END_UPDATE')
    assert.equal(library.getSong(song.id).lines[0].lyric, '新词八个字啊啊啊')
  })
  await check('svs lyrics update ignores text outside the markers', async () => {
    await run(`lyrics update ${song.id}`, `随便什么旧内容\n# START_UPDATE 2\n新二行啊\n# END_UPDATE\n尾巴`)
    assert.equal(library.getSong(song.id).lines[1].lyric, '新二行啊')
  })
  await check('svs lyrics update refuses a syllable mismatch', async () => {
    await assert.rejects(() => run(`lyrics update ${song.id}`, '# START_UPDATE 1\n太短\n# END_UPDATE'), /line 1 has 8 note\(s\).*2 syllable/)
  })
  await check('svs lyrics update is atomic across blocks', async () => {
    const before = library.getSong(song.id).lines.map((phrase) => phrase.lyric)
    await assert.rejects(
      () => run(`lyrics update ${song.id}`, '# START_UPDATE 1\n八个音节的新词啊\n# END_UPDATE\n# START_UPDATE 2\n短\n# END_UPDATE'),
      /line 2 has 4 note\(s\)/,
    )
    assert.deepEqual(library.getSong(song.id).lines.map((phrase) => phrase.lyric), before)
  })
  await check('svs lyrics update changes a line language and splits by it', async () => {
    await run(`lyrics update ${song.id}`, '# START_UPDATE 2 en\nla li lu le\n# END_UPDATE')
    let stored = library.getSong(song.id)
    assert.equal(stored.lines[1].lyric, 'la li lu le')
    assert.equal(stored.notes[8].language, 'en')
    assert.equal(stored.notes[11].language, 'en')
    assert.match(await run(`lyrics show ${song.id}`), /2│ la li lu le\s+\(4 notes · 9–12 · lang en\)/)
    assert.match(await run(`song brief ${song.id}`), /^2│ .*\(4 notes · 9–12\) · lang en/m)
    const shown = JSON.parse(await run(`lyrics show ${song.id} --json`))
    assert.equal(shown.language, 'zh')
    assert.equal(shown.lines[1].language, 'en')
    // A block without a language keeps the stored line language for splitting.
    await run(`lyrics update ${song.id}`, '# START_UPDATE 2\nla la la la\n# END_UPDATE')
    stored = library.getSong(song.id)
    assert.equal(stored.notes[8].language, 'en')
    // Marking the line zh (the song default) clears its override.
    await run(`lyrics update ${song.id}`, '# START_UPDATE 2 zh\n新 二 行 啊\n# END_UPDATE')
    stored = library.getSong(song.id)
    assert.equal(stored.notes[8].language, undefined)
    assert.equal(stored.notes[11].language, undefined)
    assert.equal(stored.lines[1].lyric, '新二行啊')
    await assert.rejects(() => run(`lyrics update ${song.id}`, '# START_UPDATE 2 123\nabc\n# END_UPDATE'), /line 2 language/)
  })
  await check('svs edit stores a variant', async () => {
    const value = JSON.parse(await run(`edit ${song.id} --name high --json`, JSON.stringify([{ kind: 'transpose', range: 'p2', semitones: 2 }])))
    assert.equal(value.variantId, 'v2')
    assert.equal(library.getSong(song.id).variants.length, 2)
  })
  const fetchAudio = async (jobId, mode) => {
    const modeFlag = mode === undefined ? '' : ` --mode ${mode}`
    return JSON.parse(await run(`audio ${jobId}${modeFlag} --json`))
  }
  const settleAudio = async (submitted) => {
    if (submitted.status === 'ready' || submitted.status === 'failed') return submitted
    assert.equal(submitted.status, 'pending')
    assert.match(submitted.jobId, /^j_[a-z0-9]+_[0-9a-f]{8}$/)
    for (let i = 0; i < 100; i++) {
      const value = await fetchAudio(submitted.jobId)
      if (value.status !== 'pending') return value
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`render job ${submitted.jobId} did not settle in time`)
  }
  const singAndCollect = async (args, exec = { signal: new AbortController().signal }) =>
    settleAudio(await byName.svs_sing.execute(args, exec))

  await check('svs_sing submits asynchronously and caches audio under jobId', async () => {
    library.writeConfig({ synthProvider: 'mock' })
    published.registerSynth(createMockSynth())
    const submitted = await byName.svs_sing.execute({ songId: song.id, range: 'p1', syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }], language: 'zh' }, { signal: new AbortController().signal })
    assert.equal(submitted.status, 'pending')
    assert.match(submitted.jobId, /^j_[a-z0-9]+_[0-9a-f]{8}$/)
    const value = await settleAudio(submitted)
    assert.equal(value.status, 'ready')
    assert.equal(value.jobId, submitted.jobId)
    assert.equal(value.provider, 'mock')
    assert.equal(value.url, `http://127.0.0.1:3080/svs/media/${submitted.jobId}.wav`)
    assert.equal(value.notes, 8)
    assert.equal(value.rests, undefined)
  })
  await check('svs_sing defaults to the song language and accepts per-line overrides', async () => {
    const defaults = await singAndCollect({
      songId: song.id,
      range: 'p1',
      syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }],
    })
    assert.equal(defaults.status, 'ready')
    assert.equal(defaults.notes, 8)
    const mixed = await singAndCollect({
      songId: song.id,
      syllableLines: [
        { line: 1, syllables: syllablesOf(song.lines[0].notes), language: 'zh' },
        { line: 2, syllables: 'la 行 la la', language: 'en' },
      ],
    })
    assert.equal(mixed.status, 'ready')
    assert.equal(mixed.notes, 12)
    await assert.rejects(
      () => byName.svs_sing.execute({ songId: song.id, syllableLines: lineEntries(), language: 'bad code' }, { signal: new AbortController().signal }),
      /not a language code/,
    )
  })
  await check('svs_sing keeps the silence of the whole song and reports the rests', async () => {
    const value = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'zh' })
    assert.equal(value.status, 'ready')
    assert.equal(value.notes, 12)
    assert.equal(value.rests, 1)
    // 14 beats at 120 BPM, plus the 0.3 s lead and 0.3 s tail of the timeline.
    assert.equal(value.seconds, 7.6)
    assert.equal(value.warning, undefined)
  })
  await check('svs_sing takes the lyrics line by line and a breath', async () => {
    const value = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), breatheAfter: [8], language: 'zh' })
    assert.equal(value.status, 'ready')
    assert.equal(value.notes, 12)
    assert.equal(value.rests, 2)
    assert.equal(value.breaths, 1)
    assert.equal(value.seconds, 7.6)
  })
  await check('svs_sing only narrows the range when range is explicit', async () => {
    const named = library.copySong(song.id, { title: '标题测试曲' })
    try {
      // No range: naming one line must not shrink the song to that line, so the
      // other line is still reported as missing its confirmed syllables.
      await assert.rejects(
        () => byName.svs_sing.execute({ songId: '标题测试曲', syllableLines: [{ line: 2, syllables: syllablesOf(4) }], language: 'zh' }, { signal: new AbortController().signal }),
        /缺少已确认的演唱音节.*第 1 行/,
      )
      const value = await singAndCollect({ songId: '标题测试曲', range: 'p2', syllableLines: [{ line: 2, syllables: syllablesOf(4) }], language: 'zh' })
      assert.equal(value.status, 'ready')
      assert.equal(value.notes, 4)
      assert.equal(value.title, '标题测试曲')
    } finally {
      library.removeSong(named.id)
    }
  })
  await check('svs_sing passes on a note the compiler had to shorten', async () => {
    const variantId = `v${library.getSong(song.id).variants.length + 1}`
    const variant = JSON.parse(await run(`edit ${song.id} --name early --json`, JSON.stringify([{ kind: 'shift', range: 'p2', beats: -2.5 }])))
    assert.equal(variant.variantId, variantId)
    const value = await singAndCollect({ songId: song.id, variantId, syllableLines: [{ line: 1, syllables: syllablesOf(song.notes.length) }], language: 'zh' })
    assert.match(value.warning, /note 8 was shortened by 0\.5 beat\(s\) because note 9 starts before it ends/)
  })
  await check('svs_sing treats an empty variantId as the original score', async () => {
    const value = await singAndCollect({
      songId: song.id,
      variantId: '',
      range: 'p1',
      syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }],
      language: 'zh',
    })
    assert.equal(value.status, 'ready')
    assert.equal(value.notes, 8)
  })
  await check('an unknown variantId names the variants a song has', async () => {
    await assert.rejects(
      () => byName.svs_sing.execute({
        songId: song.id,
        variantId: 'v99',
        range: 'p1',
        syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }],
        language: 'zh',
      }, { signal: new AbortController().signal }),
      /available variants: v\d+/,
    )
    const bare = library.copySong(song.id, { title: '无变体检查曲' })
    library.updateSong(bare.id, (record) => { record.variants = [] })
    try {
      await assert.rejects(
        () => byName.svs_sing.execute({
          songId: bare.id,
          variantId: 'v1',
          range: 'p1',
          syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }],
          language: 'zh',
        }, { signal: new AbortController().signal }),
        /has no variants; omit variantId/,
      )
      assert.match(await run(`song show ${bare.id}`), /variants: \(none\)/)
      assert.match(await run(`song brief ${bare.id}`), /variants \(none\)/)
      await assert.rejects(() => run(`song brief ${bare.id} --variant v1`), /has no variants; omit --variant/)
    } finally {
      library.removeSong(bare.id)
    }
  })
  await check('svs_sing validates provider rules synchronously before submitting', async () => {
    const prev = library.readConfig()
    library.writeConfig({
      synthProvider: 'dcsynth',
      synthKeyEnv: 'SVS_EMPTY_TEST_ENV',
      providers: [{ ...prev.providers[0], baseUrl: 'https://dcsynth.example', singer: 'demo', token: '' }],
    })
    try {
      await assert.rejects(
        () => byName.svs_sing.execute({
          songId: song.id,
          range: 'p1',
          syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }],
          language: 'zh',
        }, { signal: new AbortController().signal }),
        /API Token/,
      )
    } finally {
      library.writeConfig({ synthProvider: prev.synthProvider, synthKeyEnv: prev.synthKeyEnv, providers: prev.providers })
    }
  })
  await check('svs_melody validates intent locally before calling DCsynth', async () => {
    const originalFetch = globalThis.fetch
    let calls = 0
    globalThis.fetch = async () => { calls += 1; throw new Error('must not call network') }
    try {
      // Real defineTool rejects undeclared intent fields at the schema gate; the core check is the fallback.
      await assert.rejects(() => byName.svs_melody.execute(validMelodyArgs({ intent: { meter: '3/4' } })), /intent\.meter|不支持的字段/)
      await assert.rejects(() => byName.svs_melody.execute(validMelodyArgs({ intent: { key: 7 } })), /intent.key/)
      await assert.rejects(() => byName.svs_melody.execute(validMelodyArgs({ intent: { vocalRange: [75, 60] } })), /vocalRange/)
      await assert.rejects(() => byName.svs_melody.execute(validMelodyArgs({ intent: { creativity: 1.5 } })), /creativity/)
      await assert.rejects(() => byName.svs_melody.execute(validMelodyArgs({ seed: -1 })), /seed/)
      await assert.rejects(() => byName.svs_melody.execute(validMelodyArgs({ lines: Array.from({ length: 65 }, () => '晚'), syllables: Array.from({ length: 65 }, () => 'wan') })), /64/)
      assert.equal(calls, 0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('melody seed defaults to random non-zero; repetition hint fires only for 3+ identical lines', async () => {
    const { prepareMelodyInput } = await import('../core/melody.js')
    const omitted = prepareMelodyInput({ title: 'T', lines: ['晚风'], syllables: ['wan feng'] }).request.seed
    assert.ok(Number.isInteger(omitted) && omitted >= 1 && omitted <= 0xffffffff, `expected random non-zero seed, got ${omitted}`)
    assert.equal(prepareMelodyInput({ title: 'T', lines: ['晚风'], syllables: ['wan feng'], seed: 42 }).request.seed, 42)
    assert.equal(prepareMelodyInput({ title: 'T', lines: ['晚风'], syllables: ['wan feng'], seed: 0 }).request.seed, 0)

    const canvasMod = await import('../core/canvas.js')
    const mkLine = (startBeat, pitches) => pitches.map((midi, i) => ({
      midi, pitch: ['C4', 'D4', 'E4', 'F4'][i] ?? 'G4', start: startBeat + i, dur: 1, syllable: '风', pinyin: 'feng',
    }))
    const state = {
      title: 'Rep', bpm: 90, meter: [4, 4], language: 'zh', savedSongId: '',
      notes: [...mkLine(0, [60, 62, 64, 65]), ...mkLine(4, [60, 62, 64, 65]), ...mkLine(8, [60, 62, 64, 65]), ...mkLine(12, [67, 67, 67, 67])],
      breaks: [4, 8, 12], tags: ['主歌', '主歌', '主歌', '主歌'], snapshots: [],
    }
    const before = canvasMod.renderCanvasView(state, {}).text
    assert.match(before, /提示：第 1–3 行旋律完全相同/)
    assert.match(before, /可安全忽略/)
    // Editing one of the three lines leaves only a 2-line motif: no hint afterwards.
    const changed = canvasMod.applyCanvasTextEdits(state, {
      edits: [{ oldString: '@4 [主歌] | 音: C4:1 D4:1 E4:1 F4:1', newString: '@4 [主歌] | 音: C4:1 D4:1 E4:1 G4:1' }],
    })
    assert.deepEqual(changed.changedLines, [2])
    const after = canvasMod.renderCanvasView(state, {}).text
    assert.doesNotMatch(after, /旋律完全相同/, '2-line repetition is a deliberate motif and stays unflagged')
  })
  await check('canvas view restores beat/gap and tag-range summaries and edit echoes up to 64 lines', async () => {
    const canvasMod = await import('../core/canvas.js')
    const { pitchName } = await import('../core/midi.js')
    const sessionId = 'canvas-summary-lcs-test'
    const state = canvasMod.createCanvas({ session: sessionId, title: '体检测试', bpm: 80, language: 'zh' })
    const lyrics = [['雪', '-', '线', '上'], ['云', '-', '在', '醒']]
    const pinyin = [['xue', '-', 'xian', 'shang'], ['yun', '-', 'zai', 'xing']]
    const notes = []
    const tags = []
    for (let i = 0; i < 12; i++) {
      const rowL = lyrics[i % 2]
      const rowP = pinyin[i % 2]
      for (let j = 0; j < 4; j++) {
        const midi = [60, 62, 64, 65][j] + (i >= 8 ? 12 : 0)
        notes.push({ midi, pitch: pitchName(midi), start: i * 4 + j, dur: 1, syllable: rowL[j], pinyin: rowP[j], groupId: `g${i}_${j}` })
      }
      tags.push(i >= 8 ? '副歌' : '主歌')
    }
    state.notes = notes
    state.breaks = notes.map((_n, i) => i).filter((i) => i > 0 && i % 4 === 0)
    state.tags = tags
    canvasMod.writeCanvas(state)

    const view = canvasMod.renderCanvasView(state, {})
    assert.match(view.text, /小节分界\(4\/4，每4拍一条\): 0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48/)
    assert.match(view.text, /行拍区间\(起拍–末音尾\/后静音拍[^\n]*p1 0–4\/0\(小节线\)/)
    assert.match(view.text, /音起始拍\(逐音绝对拍，对照小节分界\): p1: 0 1 2 3  p2: 4 5 6 7/)
    assert.match(view.text, /音域分布\(按标签统计全画布\): 总 /)
    assert.match(view.text, /副歌\[p9–p12\] /)
    const offGridText = canvasMod.renderCanvasView({
      ...state,
      notes: state.notes.map((n, i) => (i >= 4 && i < 8 ? { ...n, start: n.start + 0.5, dur: 0.5 } : n)),
    }, { range: 'p1..p3' }).text
    assert.match(offGridText, /p2 4\.5–8\/0\(偏离小节线\+0\.5拍\)/)
    assert.match(offGridText, /p2: 4\.5 5\.5 6\.5 7\.5/)

    // Deleting a melisma '-' note must not shift later syllables' cached pinyin.
    await byName.svs_canvas_edit.execute({
      oldString: '@4 [主歌] | 音: C4:1 D4:1 E4:1 F4:1 | 词: 云 - 在 醒',
      newString: '@4 [主歌] | 音: D4:0.5 E4:0.5 F4:1 | 词: 云 在 醒',
    }, { signal: new AbortController().signal, agent: { id: sessionId } })
    const afterMelisma = canvasMod.readCanvas(sessionId)
    assert.deepEqual(afterMelisma.notes.slice(4, 7).map((n) => n.pinyin), ['yun', 'zai', 'xing'], 'LCS matching preserves pinyin after removing a continuation note')

    // One batch touching all 12 lines echoes every changed line (not just the first 8).
    const currentLines = canvasMod.canvasSourceLines(canvasMod.readCanvas(sessionId))
    const batch = await byName.svs_canvas_edit.execute({
      edits: currentLines.map((src) => ({ oldString: src, newString: src.replace(/:1/g, ':0.5') })),
    }, { signal: new AbortController().signal, agent: { id: sessionId } })
    assert.match(batch.view, /12→ /, 'all 12 changed lines are echoed')
    assert.doesNotMatch(batch.view, /个改动行未显示/)
  })

  await check('svs_melody returns summary receipt without raw source text and actionable range error', async () => {
    const sessionId = 'melody-view-range-test'
    const ctx = { signal: new AbortController().signal, agent: { id: sessionId } }
    const prev = library.readConfig()
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls += 1
      return Response.json({
        type: 'result',
        melody: {
          score: {
            ppq: 480, meter: '4/4', tempo: 90, key: 'D', sentences: ['雪山啊你听我说', '风从你肩头过'],
            notes: [
              { pitch: 69, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
              { pitch: 71, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
              { pitch: 74, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 2 },
              { pitch: 69, startTick: 1440, durationTicks: 480, sentenceIndex: 0, syllableIndex: 3 },
              { pitch: 67, startTick: 1920, durationTicks: 720, sentenceIndex: 0, syllableIndex: 4 },
              { pitch: 69, startTick: 2640, durationTicks: 480, sentenceIndex: 0, syllableIndex: 5 },
              { pitch: 71, startTick: 3360, durationTicks: 480, sentenceIndex: 0, syllableIndex: 6 },
              { pitch: 66, startTick: 3840, durationTicks: 960, sentenceIndex: 1, syllableIndex: 0 },
              { pitch: 67, startTick: 4800, durationTicks: 480, sentenceIndex: 1, syllableIndex: 1 },
              { pitch: 69, startTick: 5280, durationTicks: 480, sentenceIndex: 1, syllableIndex: 2 },
              { pitch: 71, startTick: 5760, durationTicks: 480, sentenceIndex: 1, syllableIndex: 3 },
              { pitch: 69, startTick: 6240, durationTicks: 480, sentenceIndex: 1, syllableIndex: 4 },
              { pitch: 66, startTick: 6720, durationTicks: 480, sentenceIndex: 1, syllableIndex: 5 },
            ],
          },
          seed: 21, meta: { key: 'D', sections: [{ lineFrom: 0, lineTo: 1, type: 'Chorus' }] }, warnings: [],
        },
      })
    }
    library.writeConfig({ providers: prev.providers.map((p) => p.id === 'dcsynth' ? { ...p, baseUrl: 'https://melody.example.test', token: 'tok', singer: '' } : p) })
    try {
      const created = await byName.svs_melody.execute({ title: '雪山测试', lines: ['雪山啊你听我说', '风从你肩头过'], syllables: ['xue shan a ni ting wo shuo', 'feng cong ni jian tou guo'], intent: { section: 'chorus', tempo: 84 } }, ctx)
      assert.equal(created.writtenRange, 'p1..p2')
      assert.equal(created.view, undefined, 'summary receipt must not carry raw source view')
      assert.equal(created.notes, undefined)
      assert.equal(created.writtenNoteCount, 13)
      assert.match(created.pitchRange, /66–74/)
      const rendered = byName.svs_melody.output.render({}, created)[0].text
      assert.match(rendered, /p1\.\.p2/)
      assert.match(rendered, /片段 fr_/)
      assert.doesNotMatch(rendered, /1→ @0|词:/)
      const readBack = await byName.svs_canvas_read.execute({ range: 'p1..p2' }, ctx)
      assert.match(readBack.view, /1→ @0 \[副歌\]/)
      assert.match(readBack.view, /行拍区间/)

      const before = fetchCalls
      await assert.rejects(
        () => byName.svs_melody.execute({ title: '雪山测试', lines: ['追加一句歌词'], syllables: ['zhui jia yi ju ge ci'], range: 'p5..p8' }, ctx),
        /追加新乐段请省略 range/,
      )
      assert.equal(fetchCalls, before, 'out-of-range replacement fails locally before spending a melody call')

    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prev.providers, synthProvider: prev.synthProvider })
    }
  })

  await check('svs_melody rejects non-hanzi lyrics and lyricProxy syllable mismatches locally; reports pitch range and E_OOV advice', async () => {
    const melodyMod = await import('../core/melody.js')
    assert.throws(
      () => melodyMod.prepareMelodyInput({ title: '歼十五T', lines: ['歼十五T 朝着天边飞'], syllables: ['jian shi wu ti chao zhe tian bian fei'] }),
      (error) => {
        assert.match(error.message, /第 1 行含旋律服务不支持的字符「T」/)
        assert.match(error.message, /只收汉字/)
        assert.match(error.message, /同音汉字/)
        assert.match(error.message, /syllableCounts \+ syllables/)
        assert.match(error.message, /本次未调用旋律服务/)
        return true
      },
    )
    assert.throws(() => melodyMod.prepareMelodyInput({ title: 'T', lines: ['2026 年我们'] }), /不支持的字符「2、0、6」/)
    assert.doesNotThrow(() => melodyMod.prepareMelodyInput({ title: '标点', lines: ['晚风，轻轻吹！'], syllables: ['wan feng qing qing chui'] }), '标点与空白留给服务端清洗')
    assert.throws(
      () => melodyMod.prepareMelodyInput({ title: 'T', syllableCounts: [9], syllables: ['jian shi wu ti'] }),
      /syllables 第 1 行有 4 个音节，但 syllableCounts 第 1 项为 9.*本次未调用旋律服务/,
    )
    assert.doesNotThrow(() => melodyMod.prepareMelodyInput({ title: 'T', syllableCounts: [3], syllables: ['beau ti ful'] }))

    assert.equal(melodyMod.describePitchRange([{ midi: 67 }, { midi: 76 }, { midi: 69 }]), 'G4–E5(67–76)')
    const lowNotice = melodyMod.vocalRangeNotice([67, 79], [{ midi: 62 }, { midi: 71 }])
    assert.match(lowNotice, /实际音域 D4–B4\(62–71\) 与请求的 vocalRange \[67, 79\] 偏差较大（整段偏低/)
    assert.match(lowNotice, /target:"fragment"/)
    assert.equal(melodyMod.vocalRangeNotice([67, 79], [{ midi: 69 }, { midi: 76 }]), undefined, '音区落在请求区间内不提示')

    const prev = library.readConfig()
    const originalFetch = globalThis.fetch
    const melody = {
      score: {
        ppq: 480, meter: '4/4', tempo: 96, key: 'G', sentences: ['歼十五改 朝着天边飞'],
        notes: [
          { pitch: 62, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 64, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 67, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 2 },
          { pitch: 69, startTick: 1440, durationTicks: 480, sentenceIndex: 0, syllableIndex: 3 },
          { pitch: 71, startTick: 1920, durationTicks: 480, sentenceIndex: 0, syllableIndex: 4 },
          { pitch: 69, startTick: 2400, durationTicks: 480, sentenceIndex: 0, syllableIndex: 5 },
          { pitch: 67, startTick: 2880, durationTicks: 480, sentenceIndex: 0, syllableIndex: 6 },
          { pitch: 64, startTick: 3360, durationTicks: 480, sentenceIndex: 0, syllableIndex: 7 },
          { pitch: 62, startTick: 3840, durationTicks: 960, sentenceIndex: 0, syllableIndex: 8 },
        ],
      },
      seed: 77, meta: { key: 'G', sections: [{ lineFrom: 0, lineTo: 0, type: 'Chorus' }] }, warnings: [],
    }
    library.writeConfig({ providers: prev.providers.map((p) => p.id === 'dcsynth' ? { ...p, baseUrl: 'https://melody.example.test', token: 'tok', singer: '' } : p) })
    try {
      globalThis.fetch = async () => Response.json({ type: 'result', melody })
      const frag = await byName.svs_melody.execute({
        title: '歼十五T副歌A', target: 'fragment', lines: ['歼十五改 朝着天边飞'],
        syllables: ['jian shi wu gai chao zhe tian bian fei'],
        intent: { section: 'chorus', vocalRange: [67, 79], creativity: 0.85 }, seed: 77,
      }, { signal: new AbortController().signal, agent: { id: 'melody-range-notice-test' } })
      assert.equal(frag.pitchRange, 'D4–B4(62–71)')
      assert.match(frag.warning, /实际音域 D4–B4\(62–71\) 与请求的 vocalRange \[67, 79\] 偏差较大/)

      // 服务端仍回 E_OOV_CHAR（如本地预校验没拦住的符号）时，报错带上可执行的替代方案。
      globalThis.fetch = async () => Response.json({
        type: 'error', problem: { code: 'E_PROJECT_INVALID', message: "E_OOV_CHAR: unsupported character 'T' in line 0", status: 422 },
      })
      await assert.rejects(
        () => byName.svs_melody.execute({ title: '歼十五T', target: 'fragment', lines: ['歼十五改'], syllables: ['jian shi wu gai'] }, { signal: new AbortController().signal, agent: { id: 'melody-oov-test' } }),
        (error) => {
          assert.match(error.message, /E_OOV_CHAR: unsupported character 'T' in line 0/)
          assert.match(error.message, /第 1 行含旋律服务不支持的字符 "T"/)
          assert.match(error.message, /svs_canvas_edit 改展示歌词/)
          return true
        },
      )
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prev.providers, synthProvider: prev.synthProvider })
    }
  })

  await check('melody tempo: an explicit intent.tempo wins over the service score tempo', async () => {
    const { buildMelodySong } = await import('../core/melody.js')
    const score = {
      ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['晚风'],
      notes: [{ pitch: 60, startTick: 0, durationTicks: 480, bar: 0, beat: 0, sentenceIndex: 0, syllableIndex: 0 }],
    }
    const requested = buildMelodySong({ title: 'T', request: { lines: ['晚风'], intent: { tempo: 76 } }, result: { score, seed: 1 } })
    assert.equal(requested.record.score.tempo, 76, 'requested BPM must not be overwritten by the service default')
    const omitted = buildMelodySong({ title: 'T', request: { lines: ['晚风'] }, result: { score, seed: 1 } })
    assert.equal(omitted.record.score.tempo, 90, 'without intent.tempo the service score tempo is used')
    const missing = buildMelodySong({
      title: 'T', request: { lines: ['晚风'] }, result: { score: { ...score, tempo: 0 }, seed: 1 },
    })
    assert.equal(missing.record.score.tempo, 90, 'invalid score tempo falls back to 90')
  })
  await check('clear -> melody adopts the new section tempo on the empty canvas', async () => {
    const canvasMod = await import('../core/canvas.js')
    const sessionId = 'canvas-clear-tempo'
    const sClear = { signal: new AbortController().signal, agent: { id: sessionId } }
    const prev = library.readConfig()
    const originalFetch = globalThis.fetch
    try {
      await byName.svs_canvas.execute({ action: 'clear', title: '新歌' }, sClear)
      assert.equal(canvasMod.readCanvas(sessionId).bpm, 90, 'clear leaves the default 90 BPM empty canvas')
      library.writeConfig({ providers: [{ ...prev.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: '' }] })
      const firstNotes = [
        { pitch: 60, startTick: 0, durationTicks: 480, bar: 0, beat: 0, sentenceIndex: 0, syllableIndex: 0 },
        { pitch: 62, startTick: 480, durationTicks: 480, bar: 0, beat: 1, sentenceIndex: 0, syllableIndex: 1 },
      ]
      const generateMelody = {
        score: { ppq: 480, meter: '4/4', tempo: 90, key: 'Am', sentences: ['站台的风有点凉'], notes: firstNotes },
        seed: 7,
        meta: { key: 'Am', tempo: 90, mood: 'negative', sections: [{ lineFrom: 0, lineTo: 0, type: 'Verse' }] },
        warnings: [],
      }
      const secondMelody = {
        score: {
          ppq: 480, meter: '4/4', tempo: 100, key: 'Am', sentences: ['晚风'],
          notes: [
            { pitch: 64, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
            { pitch: 67, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
          ],
        },
        seed: 8,
        meta: { key: 'Am', tempo: 100, mood: 'negative', sections: [{ lineFrom: 0, lineTo: 0, type: 'Chorus' }] },
        warnings: [],
      }
      const seenPolls = []
      globalThis.fetch = async (url, init) => {
        const endpoint = String(url)
        seenPolls.push(endpoint)
        const body = init?.body ? JSON.parse(init.body) : {}
        return Response.json({ type: 'result', melody: body?.seed === 8 ? secondMelody : generateMelody })
      }
      const created = await byName.svs_melody.execute({
        title: '新歌', lines: ['站台的风有点凉'], syllables: ['zhan tai'],
        intent: { key: 'Am', tempo: 76, section: 'verse' }, seed: 7,
      }, sClear)
      assert.equal(created.bpm, 76, 'intent.tempo must survive the empty canvas left by clear')
      assert.equal(created.lineCount, 1)
      assert.equal(created.noteCount, 2)
      assert.equal(created.writtenRange, 'p1')
      assert.match(created.fragmentId, /^fr_/)
      assert.equal(seenPolls.at(-1), 'https://melody.example.test/v1/melody/generate')
      // A later section keeps the song tempo even when its intent asks for another BPM;
      // it is generated independently and appended after the existing line.
      const prefixBefore = canvasMod.readCanvas(sessionId).notes.map((note) => ({ ...note }))
      const appended = await byName.svs_melody.execute({
        title: '新歌', lines: ['晚风'], syllables: ['wan feng'],
        intent: { key: 'Am', tempo: 100, section: 'chorus' }, seed: 8,
      }, sClear)
      assert.equal(appended.bpm, 76, 'appending to a non-empty canvas keeps the established song tempo')
      assert.equal(appended.lineCount, 2)
      assert.equal(appended.noteCount, 4)
      assert.equal(appended.writtenRange, 'p2')
      assert.equal(seenPolls.at(-1), 'https://melody.example.test/v1/melody/generate')
      assert.equal(seenPolls.every((url) => url.endsWith('/v1/melody/generate')), true, 'every melody call stays on /v1/melody/generate')
      assert.deepEqual(
        canvasMod.readCanvas(sessionId).notes.slice(0, prefixBefore.length).map((note) => [note.midi, note.start, note.dur, note.syllable]),
        prefixBefore.map((note) => [note.midi, note.start, note.dur, note.syllable]),
        'independent append leaves existing canvas lines untouched',
      )
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prev.providers, synthProvider: prev.synthProvider })
    }
  })

  await check('canvas workflow: melody to canvas, session isolation, patchNotes/setText, undo, pinyin cache and save', async () => {
    const prev = library.readConfig()
    const originalFetch = globalThis.fetch
    let captured
    const melodyResult = {
      score: {
        ppq: 480, meter: '4/4', tempo: 96, key: 'Am', sentences: ['云开风初起', '山水一程歌'],
        notes: [
          { pitch: 60, startTick: 0, durationTicks: 480, bar: 0, beat: 0, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 62, startTick: 480, durationTicks: 240, bar: 0, beat: 1, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 64, startTick: 720, durationTicks: 240, bar: 0, beat: 1, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 65, startTick: 960, durationTicks: 480, bar: 0, beat: 2, sentenceIndex: 0, syllableIndex: 2 },
          { pitch: 67, startTick: 1440, durationTicks: 480, bar: 0, beat: 3, sentenceIndex: 0, syllableIndex: 3 },
          { pitch: 69, startTick: 1920, durationTicks: 480, bar: 1, beat: 0, sentenceIndex: 0, syllableIndex: 4 },
          { pitch: 64, startTick: 2880, durationTicks: 480, bar: 1, beat: 2, sentenceIndex: 1, syllableIndex: 0 },
          { pitch: 62, startTick: 3360, durationTicks: 480, bar: 1, beat: 3, sentenceIndex: 1, syllableIndex: 1 },
          { pitch: 60, startTick: 3840, durationTicks: 480, bar: 2, beat: 0, sentenceIndex: 1, syllableIndex: 2 },
          { pitch: 62, startTick: 4320, durationTicks: 480, bar: 2, beat: 1, sentenceIndex: 1, syllableIndex: 3 },
          { pitch: 60, startTick: 4800, durationTicks: 960, bar: 2, beat: 2, sentenceIndex: 1, syllableIndex: 4 },
        ],
      },
      seed: 7,
      meta: { key: 'Am', tempo: 96, mood: 'positive', sections: [{ lineFrom: 0, lineTo: 1, type: 'Chorus' }] },
      warnings: [{ code: 'punctuation_removed', line: 0, count: 1 }, { code: 'attributes_approximated' }],
    }
    library.writeConfig({ providers: [{ ...prev.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: '' }] })
    globalThis.fetch = async (url, init) => {
      captured = { url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) }
      return Response.json({ type: 'result', melody: melodyResult })
    }
    const signal = new AbortController().signal
    // DSH-wrapped tools map exec.agent.id into the host session abstraction.
    const s1 = { signal, agent: { id: 'canvas-session-1' } }
    const s2 = { signal, agent: { id: 'canvas-session-2' } }
    const canvasMod = await import('../core/canvas.js')
    let savedSongId = ''
    try {
      const beforeCount = library.readLibrary().songs.length
      const created = await byName.svs_melody.execute({
        title: 'Melody Canvas Song', lines: ['云开风初起', '山水一程歌'],
        syllables: ['yun kai feng chu qi', 'shan shui yi cheng ge'],
        intent: { key: 'Am', tempo: 96, mood: 'positive', section: 'chorus', vocalRange: [57, 74], creativity: 0.4 }, seed: 7,
      }, s1)
      assert.equal(created.writtenRange, 'p1..p2')
      assert.equal(created.lineCount, 2)
      assert.equal(created.noteCount, 11)
      assert.equal(created.key, 'Am')
      assert.equal(created.bpm, 96)
      assert.match(created.fragmentId, /^fr_/)
      assert.match(created.warning, /标点/)
      assert.equal(library.readLibrary().songs.length, beforeCount, 'svs_melody must not write into the library')
      assert.equal(captured.url, 'https://melody.example.test/v1/melody/generate')
      assert.match(byName.svs_melody.output.render({}, created)[0].text, /p1\.\.p2/)
      const createdView = await byName.svs_canvas_read.execute({}, s1)
      assert.match(createdView.view, /1→ @0 \[副歌\] \| 音: C4:1 D4:0\.5 E4:0\.5 F4:1 G4:1 A4:1 \| 词: 云 - 开 风 初 起/)
      assert.match(createdView.view, /2→ @6 \[副歌\] \| 音: E4:1 D4:1 C4:1 D4:1 C4:2 \| 词: 山 水 一 程 歌/)
      assert.match(createdView.view, /\[副歌\]/)

      // Appending a second section generates independently and puts new lines after line 2.
      const prefixBefore = canvasMod.readCanvas('canvas-session-1').notes.map((note) => ({ ...note }))
      const appended = await byName.svs_melody.execute({ title: 'Melody Canvas Song', lines: ['云开风初起', '山水一程歌'], syllables: ['yun kai feng chu qi', 'shan shui yi cheng ge'], seed: 8 }, s1)
      assert.equal(appended.writtenRange, 'p3..p4')
      assert.equal(appended.lineCount, 4)
      assert.equal(appended.noteCount, 22)
      assert.equal(captured.url, 'https://melody.example.test/v1/melody/generate')
      const afterAppend = canvasMod.readCanvas('canvas-session-1')
      assert.deepEqual(
        afterAppend.notes.slice(0, prefixBefore.length).map((note) => [note.midi, note.start, note.dur, note.syllable]),
        prefixBefore.map((note) => [note.midi, note.start, note.dur, note.syllable]),
        'existing canvas lines must stay untouched by independent appends',
      )
      // Lines 1/3 and 2/4 are identical pairs (a motif): no repetition hint.
      const appendedView = await byName.svs_canvas_read.execute({}, s1)
      assert.doesNotMatch(appendedView.view, /旋律完全相同/)

      // Another session sees an empty canvas; svs_canvas_read accepts plain-number and p-prefixed ranges.
      const otherRead = await byName.svs_canvas_read.execute({}, s2)
      assert.equal(otherRead.lines, 0)
      assert.match(otherRead.view, /画布当前为空/)
      const fullRead = await byName.svs_canvas_read.execute({}, s1)
      assert.equal(fullRead.lines, 4)
      assert.match(fullRead.view, /3→ @16 \[副歌\] \| 音: C4:1 D4:0\.5 E4:0\.5 F4:1 G4:1 A4:1 \| 词: 云 - 开 风 初 起/)
      const rangeRead = await byName.svs_canvas_read.execute({ range: '2' }, s1)
      assert.equal(rangeRead.lines, 4)
      assert.match(rangeRead.view, /2→ @6 \[副歌\]/)
      assert.doesNotMatch(rangeRead.view, /1→ @0/)
      assert.equal(rangeRead.range, '2')
      const pRangeRead = await byName.svs_canvas_read.execute({ range: 'p3..p4' }, s1)
      assert.match(pRangeRead.view, /4→ @22 \[副歌\]/)
      assert.doesNotMatch(pRangeRead.view, /1→ @0/)

      // Legacy edit/compose/lyrics-update verbs are refused on the model svs tool.
      assert.equal(byName.svs.parameters.properties.input, undefined, 'svs.input is dead: no allowed command reads stdin')
      assert.equal(byName.svs_melody.parameters.properties.melody, undefined, 'svs_melody.melody is undiscoverable; DCsynth always uses its platform default')
      await assert.rejects(() => byName.svs.execute({ command: 'edit sq_x --name a' }, {}), /画布/)
      await assert.rejects(() => byName.svs.execute({ command: 'compose --json' }, {}), /画布/)
      await assert.rejects(() => byName.svs.execute({ command: 'lyrics update sq_x' }, {}), /画布/)
      // Quoted verbs and leading flag values must not slip past the guard.
      await assert.rejects(() => byName.svs.execute({ command: '"lyrics" update sq_x' }, {}), /画布/)
      await assert.rejects(() => byName.svs.execute({ command: '--ops [{"kind":"transpose","semitones":3}] edit sq_x' }, {}), /画布/)

      // String replacement: a line-number gutter in oldString is stripped, pitch
      // changes leave durations alone, and a full lyric row edit keeps '-' slots.
      const edited = await byName.svs_canvas_edit.execute({
        oldString: '1→ @0 [副歌] | 音: C4:1 D4:0.5 E4:0.5 F4:1 G4:1 A4:1 | 词: 云 - 开 风 初 起',
        newString: '@0 [副歌] | 音: C4:1 D4:0.5 E4:0.5 E4:1 G4:1 A4:1 | 词: 明 - 月 照 大 江',
      }, s1)
      assert.match(edited.view, /1→ @0 \[副歌\] \| 音: C4:1 D4:0\.5 E4:0\.5 E4:1 G4:1 A4:1 \| 词: 明 - 月 照 大 江/)
      assert.doesNotMatch(edited.view, /2→ @6/, 'edit only echoes changed lines')
      await assert.rejects(() => byName.svs_canvas_edit.execute({
        oldString: '@6 [副歌] | 音: E4:1 D4:1 C4:1 D4:1 C4:2 | 词: 山 水 一 程 歌',
        newString: '@6 [副歌] | 音: E4:1 D4:1 C4:1 D4:1 C4:2 | 词: 山 水 一 程 歌 多',
      }, s1), /第 2 行有 5 个音符.*6 个 token/)
      // The failed edit left no snapshot behind: one undo reverts the successful batch.
      const undone = await byName.svs_canvas.execute({ action: 'undo' }, s1)
      assert.equal(undone.action, 'undo')
      assert.match(undone.view, /云 - 开 风 初 起/)
      assert.equal(canvasMod.readCanvas('canvas-session-1').snapshots.length, 1)

      // First full canvas sing caches model-written pinyin; partial re-sing reuses cache.
      // The mock provider was already registered above.
      library.writeConfig({ synthProvider: 'mock' })
      const lines2pinyin = [
        { line: 1, syllables: 'yun kai feng chu qi' },
        { line: 2, syllables: 'shan shui yi cheng ge' },
        { line: 3, syllables: 'yun kai feng chu qi' },
        { line: 4, syllables: 'shan shui yi cheng ge' },
      ]
      const firstSing = await byName.svs_sing.execute({ canvas: true, syllableLines: lines2pinyin, language: 'zh' }, s1)
      assert.equal((await settleAudio(firstSing)).status, 'ready')
      await assert.rejects(() => byName.svs_sing.execute({ canvas: true, syllableLines: [{ line: 1, syllables: 'only three' }] }, s1), /第 1 行有 6 个音符.*5 个发声位/)
      const cachedState = canvasMod.readCanvas('canvas-session-1')
      assert.equal(cachedState.notes[0].pinyin, 'yun')
      assert.equal(cachedState.notes[1].pinyin, '-')

      // Pitch-only edit keeps cached pinyin intact: a re-sing with NO lines reuses cache
      // but must still render the changed pitch instead of hitting the old job.
      await byName.svs_canvas_edit.execute({
        oldString: '@6 [副歌] | 音: E4:1 D4:1 C4:1 D4:1 C4:2',
        newString: '@6 [副歌] | 音: F4:1 D4:1 C4:1 D4:1 C4:2',
      }, s1)
      const afterPatch = canvasMod.readCanvas('canvas-session-1')
      assert.equal(afterPatch.notes[6].midi, 65)
      assert.equal(afterPatch.notes[6].pinyin, 'shan', 'unchanged syllable keeps its cached pinyin')
      const cachedResing = await byName.svs_sing.execute({ canvas: true, language: 'zh' }, s1)
      assert.equal(cachedResing.status, 'pending', 'pitch edit must start a new render instead of reusing the cached one')
      assert.notEqual(cachedResing.jobId, firstSing.jobId)
      assert.equal((await settleAudio(cachedResing)).status, 'ready')

      // Changing line 4 lyrics invalidates only line 4's pinyin cache.
      const line4Read = await byName.svs_canvas_read.execute({ range: '4' }, s1)
      const line4Source = /^4→ (.+)$/m.exec(line4Read.view)[1]
      await byName.svs_canvas_edit.execute({
        oldString: line4Source,
        newString: line4Source.replace('词: 山 水 一 程 歌', '词: 江 湖 夜 雨 灯'),
      }, s1)
      await assert.rejects(() => byName.svs_sing.execute({ canvas: true, language: 'zh' }, s1), /第 4 行/)
      const partial = await byName.svs_sing.execute({ canvas: true, language: 'zh', syllableLines: [{ line: 4, syllables: 'jiang hu ye yu deng' }] }, s1)
      assert.equal((await settleAudio(partial)).status, 'ready')

      // Save explicitly writes to the library once.
      const saved = await byName.svs_canvas.execute({ action: 'save' }, s1)
      savedSongId = saved.savedSongId
      assert.ok(savedSongId.startsWith('sq_'))
      assert.equal(library.getSong(savedSongId).notes.length, 22)
      assert.equal(library.readLibrary().songs.length, beforeCount + 1)

      // Loading a library song into canvas never touches the original song until explicit overwrite save.
      library.updateSong(savedSongId, (record) => {
        record.intro = ''
        record.manual = { ...(record.manual ?? {}), tempo: true }
      })
      library.addVariant(savedSongId, { id: 'v_keep_p1', name: 'keep', ops: [{ kind: 'transpose', range: 'p1', semitones: 1 }] })
      library.addVariant(savedSongId, { id: 'v_need_p4', name: 'need-p4', ops: [{ kind: 'transpose', range: 'p4', semitones: 1 }] })
      await run(`annotations add ${savedSongId} --line 1 --kind sing "覆盖保留标注"`)
      await run(`annotations add ${savedSongId} --line 4 --kind general "后段标注"`)
      const beforeLoad = library.getSong(savedSongId)
      const loaded = await byName.svs_canvas.execute({ action: 'load', songId: savedSongId, range: 'p1' }, s2)
      assert.equal(loaded.range, 'p1..p1', 'partial load reports original line numbers')
      assert.match(loaded.view, /云 - 开/)
      assert.match(loaded.view, /1→ @0 \[库曲\] \| 音: /)
      assert.match(loaded.hint, new RegExp(`songId: "${savedSongId}"`))
      assert.match(loaded.hint, /只含原曲第 1-1 行/, 'partial load warns before whole-song overwrite')
      await byName.svs_canvas_edit.execute({ range: 'p1', transpose: 2 }, s2)
      assert.equal(library.getSong(savedSongId).notes[0].midi, 60, 'original library song untouched')

      // save with explicit songId overwrites that library song in place (same id, count unchanged).
      await assert.rejects(() => byName.svs_canvas.execute({ action: 'save', songId: 'sq_does_not_exist_zzz' }, s2), /no song is/)
      const countBeforeOverwrite = library.readLibrary().songs.length
      const overwritten = await byName.svs_canvas.execute({ action: 'save', songId: savedSongId }, s2)
      assert.equal(overwritten.savedSongId, savedSongId)
      assert.equal(library.readLibrary().songs.length, countBeforeOverwrite, 'overwrite must not add a new song')
      assert.equal(library.getSong(savedSongId).notes[0].midi, beforeLoad.notes[0].midi + 2, 'overwrite updates original song pitches')
      assert.equal(library.getSong(savedSongId).intro, '', 'overwrite keeps an intentionally empty intro')
      assert.deepEqual(
        library.getSong(savedSongId).annotations.map((annotation) => `${annotation.line}:${annotation.text}`),
        ['1:覆盖保留标注'],
        'overwrite keeps annotations whose line anchor stayed and drops the rest',
      )
      assert.equal(library.getSong(savedSongId).manual.tempo, true, 'overwrite keeps manual flags')
      assert.equal(library.getSong(savedSongId).manual.lines, true)
      assert.deepEqual(library.getSong(savedSongId).variants.map((v) => v.id), ['v_keep_p1', 'v_need_p4'])
      assert.match(overwritten.warning, /v_need_p4/, 'unplayable retained variant is reported')
      assert.doesNotMatch(overwritten.warning, /v_keep_p1/, 'playable retained variant is not flagged')
      assert.match(overwritten.hint, /v_need_p4/, 'variant warning also reaches rendered hint')
      // Subsequent plain save from that canvas updates the same overwritten song.
      const resave = await byName.svs_canvas.execute({ action: 'save' }, s2)
      assert.equal(resave.savedSongId, savedSongId)

      const fullLoaded = await byName.svs_canvas.execute({ action: 'load', songId: song.id }, s2)
      assert.equal(fullLoaded.range, `p1..p${song.lines.length}`)
      assert.doesNotMatch(fullLoaded.hint, /只含原曲/)
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prev.providers, synthProvider: prev.synthProvider })
      if (savedSongId) library.removeSong(savedSongId)
    }
  })
  await check('canvas partial load remaps source-song annotations by their original notes', async () => {
    const canvasMod = await import('../core/canvas.js')
    const sessionId = 'canvas-partial-annotation'
    const sPart = { signal: new AbortController().signal, agent: { id: sessionId } }
    const copy = library.copySong(song.id, { title: 'Partial Annotation Source' })
    try {
      // Shared fixture has 12 notes: cut it into 4 lines of 3 notes each (1-based note numbers).
      await run(`song breaks ${copy.id} 4,7,10`)
      await run(`annotations add ${copy.id} --line 1 --kind sing "第一行"`)
      await run(`annotations add ${copy.id} --line 2 --kind sing "第二行"`)
      await run(`annotations add ${copy.id} --line 3 --kind sing "第三行"`)
      await run(`annotations add ${copy.id} --line 4 --kind sing "第四行"`)
      assert.equal(library.getSong(copy.id).lines.length, 4)
      const loaded = await byName.svs_canvas.execute({ action: 'load', songId: copy.id, range: 'p2..p3' }, sPart)
      assert.equal(loaded.range, 'p2..p3')
      assert.equal(loaded.lines, 2)
      assert.equal(canvasMod.readCanvas(sessionId).sourceNoteOffset, 3, 'partial load records the slice start note in the source song')
      // Loading over that canvas snapshots the offset; undo restores it.
      await byName.svs_canvas.execute({ action: 'load', songId: copy.id, range: 'p1' }, sPart)
      assert.equal(canvasMod.readCanvas(sessionId).sourceNoteOffset, 0)
      await byName.svs_canvas.execute({ action: 'undo' }, sPart)
      const restored = canvasMod.readCanvas(sessionId)
      assert.equal(restored.sourceNoteOffset, 3, 'undo restores the partial-load offset')
      assert.equal(restored.notes.length, 6)
      const overwritten = await byName.svs_canvas.execute({ action: 'save', songId: copy.id }, sPart)
      assert.equal(overwritten.savedSongId, copy.id)
      assert.deepEqual(
        library.getSong(copy.id).annotations.map((annotation) => `${annotation.line}:${annotation.text}`),
        ['1:第二行', '2:第三行'],
        'loaded lines keep their annotations; unloaded lines have no anchor and are dropped',
      )
      assert.equal(canvasMod.readCanvas(sessionId).sourceNoteOffset, 0, 'save folds the loaded slice into the record and drops the offset')
      // A later plain save tracks the same annotations on the record's own note numbering.
      await byName.svs_canvas_edit.execute({ range: 'p1', transpose: 1 }, sPart)
      await byName.svs_canvas.execute({ action: 'save' }, sPart)
      assert.deepEqual(
        library.getSong(copy.id).annotations.map((annotation) => `${annotation.line}:${annotation.text}`),
        ['1:第二行', '2:第三行'],
        'annotations survive a follow-up save after the partial overwrite',
      )
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('multi-range canvas edit echoes every touched line; stale drafts are guarded', async () => {
    const canvasMod = await import('../core/canvas.js')
    const sessionId = 'canvas-multi-range-echo'
    const sMulti = { signal: new AbortController().signal, agent: { id: sessionId } }
    const mkLine = (startBeat) => Array.from({ length: 4 }, (_unused, i) => ({
      midi: 60, pitch: 'C4', start: startBeat + i, dur: 1, syllable: '风', pinyin: 'feng',
    }))
    const state = canvasMod.createCanvas({ session: sessionId, title: '十二行草稿', bpm: 90, language: 'zh' })
    for (let line = 0; line < 12; line++) state.notes.push(...mkLine(line * 4))
    state.breaks = Array.from({ length: 11 }, (_unused, line) => (line + 1) * 4)
    state.tags = Array.from({ length: 12 }, () => '主歌')
    canvasMod.writeCanvas(state)

    const edited = await byName.svs_canvas_edit.execute({
      edits: [
        { oldString: '@0 [主歌] | 音: C4:1 C4:1 C4:1 C4:1', newString: '@0 [主歌] | 音: D4:1 C4:1 C4:1 C4:1' },
        // A gutter-prefixed oldString copied straight from svs_canvas_read is accepted.
        { oldString: '12→ @44 [主歌] | 音: C4:1 C4:1 C4:1 C4:1', newString: '@44 [主歌] | 音: E4:1 C4:1 C4:1 C4:1' },
      ],
    }, sMulti)
    assert.match(edited.view, /^1→ @0 \[主歌\] \| 音: D4:1 C4:1 C4:1 C4:1 \| 词: 风 风 风 风$/m)
    assert.match(edited.view, /^12→ @44 \[主歌\] \| 音: E4:1 C4:1 C4:1 C4:1 \| 词: 风 风 风 风$/m, 'the last edited line must be echoed, not only the first screen')
    assert.match(edited.view, /^  …$/m, 'skipped lines between echoed edits are marked')
    assert.equal('range' in edited, false)

    // A single top-level replacement echoes only that line.
    const single = await byName.svs_canvas_edit.execute({
      oldString: '@8 [主歌] | 音: C4:1 C4:1 C4:1 C4:1',
      newString: '@8 [主歌] | 音: F4:1 C4:1 C4:1 C4:1',
    }, sMulti)
    assert.match(single.view, /^3→ @8 \[主歌\] \| 音: F4:1 C4:1 C4:1 C4:1/m)
    assert.doesNotMatch(single.view, /^1→ @0/m)

    // Rewrite the canvas with an old stamp: svs_canvas_read flags the stale draft and
    // a different-title melody refuses to append before calling the service.
    const staleAt = new Date(Date.now() - 30 * 3_600_000).toISOString()
    writeFileSync(canvasMod.canvasPath(sessionId), JSON.stringify({ ...state, updatedAt: staleAt }), 'utf8')
    const shown = await byName.svs_canvas_read.execute({}, sMulti)
    assert.match(shown.view, /最后修改于约 30 小时前/)
    const originalFetch = globalThis.fetch
    let melodyCalls = 0
    globalThis.fetch = async () => { melodyCalls += 1; throw new Error('must not call network') }
    try {
      await assert.rejects(
        () => byName.svs_melody.execute({ title: '另一首新歌', lines: ['晚风'], syllables: ['wan feng'] }, sMulti),
        /已有《十二行草稿》的草稿（12 行.*另一首新歌.*不同/,
      )
      assert.equal(melodyCalls, 0, 'the guard must fire before the melody provider is called')
    } finally {
      globalThis.fetch = originalFetch
    }
  })
  await check('canvas editor: one batch string edit fills rests and never ripples other lines (1225b replay)', async () => {
    const canvasMod = await import('../core/canvas.js')
    const sessionId = 'canvas-editor-replay-1225b'
    const sReplay = { signal: new AbortController().signal, agent: { id: sessionId } }
    // Source sheet of 《站台晚风》 right before the user asked to stretch lines
    // 4/6 last notes and fill the rest between the last two notes of line 7.
    const preLines = [
      '@0 [主歌] | 音: C4:0.5 D4:0.5 D4:0.25 E4:0.5 D4:0.75 C4:0.5 C4:0.5 A3:0.5 G3:0.5 A3:0.5 | 词: 站 台 的 - 风 吹 冷 了 衣 角',
      '@5.5 [主歌] | 音: D4:0.25 E4:0.5 D4:0.75 C4:0.5 C4:0.5 G3:0.5 A3:0.5 A3:0.5 | 词: 我 - 们 没 说 完 的 话',
      '@10 [主歌] | 音: C4:0.5 D4:0.5 D4:0.25 E4:0.75 C4:0.5 A3:0.5 A3:0.5 C4:0.5 D4:0.5 D4:0.25 C4:0.5 G3:0.75 | 词: 灯 影 拉 - 长 两 个 人 的 影 - 子',
      '@16.5 [主歌] | 音: C4:0.5 D4:0.5 D4:0.25 E4:0.5 D4:0.75 C4:0.5 C4:0.5 G3:0.5 A3:0.5 | 词: 像 不 肯 - 先 转 身 的 人',
      '@24 [副歌] | 音: F4:0.5 F4:0.5 G4:0.5 A4:0.75 A4:0.5 G4:0.25 F4:0.5 D4:0.5 D4:0.25 E4:0.5 R:0.25 D4:0.75 | 词: 别 回 头 啊 车 - 门 快 关 - 上',
      '@32 [副歌] | 音: F4:0.5 F4:0.5 G4:0.5 A4:0.75 B4:0.25 A4:0.5 G4:0.5 E4:0.5 | 词: 把 眼 泪 藏 进 - 风 里',
      '@40 [副歌] | 音: F4:0.5 F4:0.5 A4:0.5 C5:0.75 B4:0.25 A4:0.5 G4:0.5 E4:0.5 E4:0.25 G4:0.5 R:0.25 F4:0.75 R:1.75 E4:0.5 | 词: 挥 着 手 没 能 - 喊 出 你 - 名 字',
      '@48.5 [副歌] | 音: G4:0.5 G4:0.5 A4:0.5 B4:1 A4:0.5 G4:0.5 E4:0.5 E4:0.5 D4:0.5 A3:1 A3:1 | 词: 怕 下 一 秒 就 - 真 的 散 - 了',
    ]
    // Final saved sheet of the real 1225b session (which took 5 edits, 2 shift rounds and 3 detail reads).
    const finalLines = preLines.map((line) => line)
    finalLines[3] = '@16.5 [主歌] | 音: C4:0.5 D4:0.5 D4:0.25 E4:0.5 D4:0.75 C4:0.5 C4:0.5 G3:0.5 A3:2.5 | 词: 像 不 肯 - 先 转 身 的 人'
    finalLines[5] = '@32 [副歌] | 音: F4:0.5 F4:0.5 G4:0.5 A4:0.75 B4:0.25 A4:0.5 G4:0.5 E4:3.5 | 词: 把 眼 泪 藏 进 - 风 里'
    finalLines[6] = '@40 [副歌] | 音: F4:0.5 F4:0.5 A4:0.5 C5:0.75 B4:0.25 A4:0.5 G4:0.5 E4:0.5 E4:0.25 G4:0.5 R:0.25 F4:2.5 E4:0.5 | 词: 挥 着 手 没 能 - 喊 出 你 - 名 字'

    // Seed one line, then expand it into the 8-line sheet through a multi-line newString.
    const seed = canvasMod.createCanvas({ session: sessionId, title: '站台晚风', bpm: 76, language: 'zh' })
    seed.notes = [{ midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: '占', pinyin: 'zhan', groupId: 'g1' }]
    seed.breaks = []
    seed.tags = ['主歌']
    const seeded = canvasMod.applyCanvasTextEdits(seed, {
      edits: [{ oldString: '@0 [主歌] | 音: C4:1 | 词: 占', newString: preLines.join('\n') }],
    })
    assert.deepEqual(seeded.changedLines, [1, 2, 3, 4, 5, 6, 7, 8], 'multi-line newString inserts lines and echoes them all')
    seed.notes.forEach((note, index) => { note.pinyin = `p${index}` })
    canvasMod.writeCanvas(seed)

    const result = await byName.svs_canvas_edit.execute({
      edits: [
        { oldString: 'G3:0.5 A3:0.5 | 词: 像 不 肯', newString: 'G3:0.5 A3:2.5 | 词: 像 不 肯' },
        { oldString: 'G4:0.5 E4:0.5 | 词: 把 眼 泪', newString: 'G4:0.5 E4:3.5 | 词: 把 眼 泪' },
        { oldString: 'F4:0.75 R:1.75 E4:0.5', newString: 'F4:2.5 E4:0.5' },
      ],
    }, sReplay)
    const edited = canvasMod.readCanvas(sessionId)
    assert.deepEqual(canvasMod.canvasSourceLines(edited), finalLines, 'one edit batch must match the real final score exactly')
    assert.equal(edited.notes.length, 81)
    // Only lines 4, 6, 7 were echoed; untouched lines (and their pinyin) are intact.
    for (const lineNo of [4, 6, 7]) assert.match(result.view, new RegExp(`^${lineNo}→ `, 'm'))
    for (const lineNo of [1, 2, 3, 5, 8]) assert.doesNotMatch(result.view, new RegExp(`^${lineNo}→ `, 'm'))
    assert.match(result.view, /^  …$/m)
    assert.equal(edited.notes[0].pinyin, 'p0', 'untouched line keeps cached pinyin')
    const line4Notes = edited.notes.slice(30, 39)
    assert.equal(line4Notes[8].dur, 2.5)
    assert.equal(line4Notes[8].pinyin, 'p38', 'unchanged syllable on an edited line keeps pinyin')
    // Follow-up lines kept their original anchors: no shift edits were needed.
    assert.equal(edited.notes[39].start, 24)
    assert.equal(edited.notes[50].start, 32)
    assert.equal(edited.notes[58].start, 40)
    assert.equal(edited.notes[70].start, 48.5)
  })

  await check('canvas editor: unique match, replaceAll, batch rollback, overlap guard, transpose/shift', async () => {
    const canvasMod = await import('../core/canvas.js')
    const sessionId = 'canvas-editor-semantics'
    const sEdit = { signal: new AbortController().signal, agent: { id: sessionId } }
    const mk = (startBeat) => Array.from({ length: 2 }, (_unused, i) => ({
      midi: 60, pitch: 'C4', start: startBeat + i, dur: 1, syllable: '风', pinyin: 'feng', groupId: `g${startBeat}_${i + 1}`,
    }))
    const state = canvasMod.createCanvas({ session: sessionId, title: '编辑语义', bpm: 90, language: 'zh' })
    for (let line = 0; line < 4; line++) state.notes.push(...mk(line * 4))
    state.breaks = [2, 4, 6]
    state.tags = ['主歌', '主歌', '主歌', '主歌']
    canvasMod.writeCanvas(state)
    const snapshot = () => {
      const { updatedAt: _updatedAt, ...rest } = canvasMod.readCanvas(sessionId)
      return JSON.stringify(rest)
    }

    // Duplicate oldString is rejected without touching the canvas or snapshots.
    const base = snapshot()
    await assert.rejects(() => byName.svs_canvas_edit.execute({ oldString: 'C4:1', newString: 'D4:1' }, sEdit), /出现 8 次/)
    assert.equal(snapshot(), base, 'failed edit must not touch the canvas')
    // Batch atomicity: first edit is valid, second is missing -> nothing applies.
    await assert.rejects(() => byName.svs_canvas_edit.execute({
      edits: [
        { oldString: '@0 [主歌] | 音: C4:1 C4:1', newString: '@0 [主歌] | 音: D4:1 C4:1' },
        { oldString: '不存在片段', newString: 'x' },
      ],
    }, sEdit), /第 2 条编辑未找到 oldString/)
    assert.equal(snapshot(), base, 'failed batch must roll back everything')
    await assert.rejects(() => byName.svs_canvas.execute({ action: 'show' }, sEdit), /must be one of.*load.*undo.*clear.*save|未知 action/)
    // replaceAll replaces every identical line; one snapshot covers the batch.
    const replaced = await byName.svs_canvas_edit.execute({ oldString: 'C4:1 C4:1', newString: 'E4:1 E4:1', replaceAll: true }, sEdit)
    assert.equal(canvasMod.readCanvas(sessionId).notes.filter((note) => note.midi === 64).length, 8)
    assert.equal(canvasMod.readCanvas(sessionId).snapshots.length, 1)
    assert.match(replaced.view, /^1→ .*E4:1 E4:1/m)
    await byName.svs_canvas.execute({ action: 'undo' }, sEdit)
    assert.equal(canvasMod.readCanvas(sessionId).snapshots.length, 0)

    // Lengthening line 1 past line 2's @start is rejected rather than silently moving line 2.
    await assert.rejects(() => byName.svs_canvas_edit.execute({
      oldString: '@0 [主歌] | 音: C4:1 C4:1 | 词: 风 风', newString: '@0 [主歌] | 音: C4:1 C4:5 | 词: 风 风',
    }, sEdit), /第 1 行末音结束于拍 6，越过第 2 行起拍 @4/)
    assert.equal(snapshot(), base)

    // Explicit @ edit and line deletion/insertion work through plain text replacement.
    const moved = await byName.svs_canvas_edit.execute({
      oldString: '@4 [主歌] | 音: C4:1 C4:1 | 词: 风 风',
      newString: '@5 [主歌] | 音: C4:1 C4:1 | 词: 风 风',
    }, sEdit)
    assert.match(moved.view, /^2→ @5 \[主歌\]/m)
    assert.equal(canvasMod.readCanvas(sessionId).notes[2].start, 5)
    const removed = await byName.svs_canvas_edit.execute({
      oldString: '\n@12 [主歌] | 音: C4:1 C4:1 | 词: 风 风',
      newString: '',
    }, sEdit)
    assert.equal(canvasMod.readCanvas(sessionId).notes.length, 6)
    assert.match(removed.view, /^3→ @8 /m, 'after deleting line 4, the third line keeps its source and is echoed')
    const inserted = await byName.svs_canvas_edit.execute({
      oldString: '@0 [主歌] | 音: C4:1 C4:1 | 词: 风 风',
      newString: '@0 [主歌] | 音: C4:1 C4:1 | 词: 风 风\n@2 [主歌] | 音: D4:1 D4:1 | 词: 风 风',
    }, sEdit)
    assert.match(inserted.view, /^2→ @2 \[主歌\] \| 音: D4:1 D4:1 \| 词: 风 风/m)
    assert.equal(canvasMod.readCanvas(sessionId).tags.length, 4)

    // transpose / shift touch only the selected range, echo changed lines, reject overlap/mixing.
    const beforeTransform = JSON.stringify(canvasMod.readCanvas(sessionId).notes)
    const transposed = await byName.svs_canvas_edit.execute({ range: '2..3', transpose: -2 }, sEdit)
    const afterTranspose = canvasMod.readCanvas(sessionId)
    assert.equal(afterTranspose.notes[0].midi, 60, 'line 1 untouched by transpose range 2..3')
    assert.equal(afterTranspose.notes[2].midi, 60, 'inserted D4 in line 2 transposed -2')
    assert.equal(afterTranspose.notes[4].midi, 58, 'line 3 C4 transposed -2')
    assert.equal(afterTranspose.notes[6].midi, 60, 'line 4 untouched by transpose range 2..3')
    assert.equal(afterTranspose.notes[4].dur, 1)
    assert.equal(afterTranspose.notes[4].syllable, '风')
    assert.match(transposed.view, /^2→ /m)
    assert.match(transposed.view, /^3→ /m)
    assert.doesNotMatch(transposed.view, /^1→ /m)
    assert.doesNotMatch(transposed.view, /^4→ /m)
    const shifted = await byName.svs_canvas_edit.execute({ range: '4', shift: 0.5 }, sEdit)
    assert.equal(canvasMod.readCanvas(sessionId).notes[6].start, 8.5)
    assert.match(shifted.view, /^4→ @8\.5 /m)
    await assert.rejects(() => byName.svs_canvas_edit.execute({ range: '2', shift: -5 }, sEdit), /小于 0 拍/)
    await assert.rejects(() => byName.svs_canvas_edit.execute({
      oldString: '@0 [主歌] | 音: C4:1 C4:1', newString: '@0 [主歌] | 音: D4:1 C4:1', transpose: 2,
    }, sEdit), /不能在同一次调用里混用/)
    assert.notEqual(JSON.stringify(canvasMod.readCanvas(sessionId).notes), beforeTransform)
  })

  await check('canvas save allocates a fresh id per canvas and never overwrites identically shaped songs', async () => {
    const sA = { signal: new AbortController().signal, agent: { id: 'canvas-save-a' } }
    const sB = { signal: new AbortController().signal, agent: { id: 'canvas-save-b' } }
    const ids = []
    try {
      await byName.svs_canvas.execute({ action: 'load', songId: song.id, range: 'p1' }, sA)
      await byName.svs_canvas.execute({ action: 'load', songId: song.id, range: 'p1' }, sB)
      const first = await byName.svs_canvas.execute({ action: 'save' }, sA)
      ids.push(first.savedSongId)
      await run(`annotations add ${first.savedSongId} --line 1 --kind sing "keep me"`)
      await run(`edit ${first.savedSongId} --name keep --json`, JSON.stringify([{ kind: 'transpose', range: 'p1', semitones: 2 }]))
      const second = await byName.svs_canvas.execute({ action: 'save' }, sB)
      ids.push(second.savedSongId)
      assert.notEqual(second.savedSongId, first.savedSongId)
      const original = library.getSong(first.savedSongId)
      assert.ok(original !== undefined, 'saving the second canvas must not replace the first song')
      assert.equal(original.annotations.length, 1)
      assert.equal(original.variants.length, 1)
      const again = await byName.svs_canvas.execute({ action: 'save' }, sA)
      assert.equal(again.savedSongId, first.savedSongId, 're-saving the same canvas updates its own song')
    } finally {
      for (const id of ids) library.removeSong(id)
    }
  })
  await check('canvas undo restores language, meter and savedSongId after load and clear', async () => {
    const canvasMod = await import('../core/canvas.js')
    const sessionId = 'canvas-snapshot-fields'
    const sSnap = { signal: new AbortController().signal, agent: { id: sessionId } }
    const target = library.copySong(song.id, { title: 'Snapshot Load Target' })
    library.updateSong(target.id, (record) => { record.language = 'zh'; record.meter = [4, 4] })
    try {
      const state = canvasMod.createCanvas({ session: sessionId, title: '英文三拍草稿', bpm: 100, language: 'en' })
      state.meter = [3, 4]
      state.savedSongId = 'sq_snapshot_keep'
      state.notes = [{ midi: 64, pitch: 'E4', start: 0, dur: 1, syllable: 'la', pinyin: 'la', groupId: 'g1' }]
      state.breaks = []
      state.tags = ['草稿']
      canvasMod.writeCanvas(state)

      await byName.svs_canvas.execute({ action: 'load', songId: target.id, range: 'p1' }, sSnap)
      const loaded = canvasMod.readCanvas(sessionId)
      assert.equal(loaded.language, 'zh')
      assert.deepEqual(loaded.meter, [4, 4])
      await byName.svs_canvas.execute({ action: 'undo' }, sSnap)
      let restored = canvasMod.readCanvas(sessionId)
      assert.equal(restored.title, '英文三拍草稿')
      assert.equal(restored.language, 'en')
      assert.deepEqual(restored.meter, [3, 4])
      assert.equal(restored.savedSongId, 'sq_snapshot_keep')
      assert.equal(restored.notes.length, 1)
      assert.equal(restored.notes[0].midi, 64)

      await byName.svs_canvas.execute({ action: 'clear' }, sSnap)
      const cleared = canvasMod.readCanvas(sessionId)
      assert.equal(cleared.language, 'zh')
      assert.deepEqual(cleared.meter, [4, 4])
      assert.equal(cleared.savedSongId, null)
      await byName.svs_canvas.execute({ action: 'undo' }, sSnap)
      restored = canvasMod.readCanvas(sessionId)
      assert.equal(restored.title, '英文三拍草稿')
      assert.equal(restored.language, 'en')
      assert.deepEqual(restored.meter, [3, 4])
      assert.equal(restored.savedSongId, 'sq_snapshot_keep')
      assert.equal(restored.notes.length, 1)
      assert.equal(restored.notes[0].midi, 64)
    } finally {
      library.removeSong(target.id)
    }
  })
  await check('switching the voicebank starts a new render instead of reusing the old audio', async () => {
    const prev = library.readConfig()
    const originalFetch = globalThis.fetch
    const singers = []
    globalThis.fetch = async (_url, options) => {
      singers.push(JSON.parse(options.body).singer)
      return new Response(`${JSON.stringify({ type: 'result', audio: { sampleRate: 8000, channels: 1, samples: [0, 0.5, -0.5] } })}\n`, { headers: { 'content-type': 'application/x-ndjson' } })
    }
    const bank = prev.providers[0]
    const choose = (singer) => library.writeConfig({
      synthProvider: 'dcsynth',
      providers: [{ ...bank, baseUrl: 'https://dcsynth.example', token: 'test-token', singer }],
    })
    try {
      choose('bank-a')
      const first = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'zh' })
      assert.equal(first.status, 'ready')
      choose('bank-b')
      const second = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'zh' })
      assert.equal(second.status, 'ready')
      assert.notEqual(second.jobId, first.jobId)
      assert.deepEqual([...new Set(singers)], ['bank-a', 'bank-b'])
      assert.equal(singers.filter((singer) => singer === 'bank-b').length, song.lines.length)
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ synthProvider: prev.synthProvider, providers: prev.providers })
    }
  })
  await check('svs_sing warns when the audio is shorter than the score', async () => {
    const { silenceWav } = await import('../core/synth/mock.js')
    const short = { id: 'short', label: 'Short render', async synthesize() { return { bytes: silenceWav(1), format: 'wav', seconds: 1 } } }
    const nearly = { id: 'nearly', label: 'Nearly long enough', async synthesize() { return { bytes: silenceWav(6.6), format: 'wav', seconds: 6.6 } } }
    published.registerSynth(short)
    published.registerSynth(nearly)
    try {
      library.writeConfig({ synthProvider: 'short' })
      const lost = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'zh' })
      assert.match(lost.warning, /the audio covers 1\.0s of the 7\.0s score, so the service may have dropped rests/)
      // A little under the score is an ordinary release, not a lost rest.
      library.writeConfig({ synthProvider: 'nearly' })
      const kept = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'zh' })
      assert.equal(kept.warning, undefined)
    } finally {
      library.writeConfig({ synthProvider: 'mock' })
    }
  })
  await check('svs song delete requires --yes', async () => {
    await assert.rejects(() => run(`song delete ${copyId}`), /without --yes/)
    assert.ok(library.getSong(copyId) !== undefined)
  })
  await check('svs song delete removes the song', async () => {
    const output = await run(`song delete ${copyId} --yes`)
    assert.match(output, /Deleted/)
    assert.equal(library.getSong(copyId), undefined)
  })
  await check('svs song retime only reports the canonical score bpm', async () => {
    const slow = service.import(SLOW_MIDI, { name: 'slow.mid' }).imported
    const wrong = score.buildSong({
      id: 'sq_retime', title: 'Slow', source: { name: 'slow.mid', importer: 'midi' },
      imported: slow, candidateId: 't1c0', phraseGapBeats: 1.5,
    }).song
    wrong.score = { ...wrong.score, tempo: 120 }
    library.putSong(wrong)
    const report = await run('song retime sq_retime')
    assert.match(report, /uses 120 BPM/)
    assert.equal(library.getSong('sq_retime').bpm, 120, 'reporting does not rewrite the score')
    library.updateSong('sq_retime', (record) => { record.score = { ...record.score, tempo: 54 } })
    assert.equal(library.getSong('sq_retime').bpm, 54)
    assert.match(await run('song retime sq_retime'), /uses 54 BPM/)
    library.removeSong('sq_retime')
  })

  console.log('\nthird-party extension')
  published.registerOperation({
    kind: 'harmonize',
    summary: 'Duplicate the range a third above.',
    fields: ['range'],
    apply({ notes, range }) {
      const next = notes.map((note) => ({ ...note }))
      const extra = next.slice(range.first, range.last + 1).map((note) => {
        const midi = note.midi + 4
        return { ...note, midi, pitch: midiName(midi) }
      })
      return [...next, ...extra].sort((a, b) => a.start - b.start || a.midi - b.midi)
    },
  })
  let thirdPartyLanguage = ''
  published.registerSynth({
    id: 'thirdparty',
    label: 'Third party service',
    synthesize: async (request) => {
      thirdPartyLanguage = request.language
      return { url: 'https://example.test/rendered.mp3', seconds: 1 }
    },
  })
  await check('a new operation becomes usable and advertised', async () => {
    const capabilities = await run('caps')
    assert.match(capabilities, /harmonize/)
    const value = JSON.parse(await run(`edit ${song.id} --name harmony --json`, JSON.stringify([{ kind: 'harmonize', range: 'p1' }])))
    assert.ok(value.notes > 12)
  })
  await check('selecting a new provider routes singing through it', async () => {
    library.writeConfig({ synthProvider: 'thirdparty' })
    const value = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'en' })
    assert.equal(value.status, 'ready')
    assert.equal(value.provider, 'thirdparty')
    assert.equal(value.url, 'https://example.test/rendered.mp3')
    assert.equal(thirdPartyLanguage, 'en')
  })
  await check('ambiguous selection is rejected', async () => {
    library.writeConfig({ synthProvider: '' })
    assert.throws(() => published.resolveSynth(''), /several synth providers/)
  })

  console.log('\nrender jobs')
  // A provider that only finishes when the gate opens, plus an abortable wait.
  /** @type {() => void} */
  let openGate = () => {}
  let gate = new Promise((resolve) => { openGate = resolve })
  const resetGate = () => { gate = new Promise((resolve) => { openGate = resolve }) }
  const abortRejection = (signal) => new Promise((_resolve, reject) => {
    if (signal.aborted) { reject(new Error('aborted')); return }
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const makeGatedSynth = () => ({
    id: 'gated',
    label: 'Gated test provider',
    async synthesize(_request, signal) {
      await Promise.race([gate, abortRejection(signal)])
      return { url: 'https://example.test/gated.mp3', seconds: 3 }
    },
  })
  published.registerSynth(makeGatedSynth())
  published.registerSynth({
    id: 'broken',
    label: 'Failing test provider',
    async synthesize() { throw new Error('synth exploded') },
  })
  const openSignal = () => new AbortController().signal
  const settleWithin = async (predicate, label) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`${label} did not happen in time`)
  }

  library.writeConfig({ synthProvider: 'gated' })
  await check('svs_sing sings a cached library song without syllableLines and names missing lines otherwise', async () => {
    const cached = await byName.svs_sing.execute({ songId: song.id, language: 'zh' }, { signal: openSignal() })
    assert.equal(cached.status, 'pending', JSON.stringify(cached))
    const fresh = JSON.parse(await run('compose --json', JSON.stringify({ title: 'Uncached Lines', bpm: 100, lines: [{ notes: 'C4:1 D4:1', lyrics: '晚 风' }] })))
    try {
      await assert.rejects(
        () => byName.svs_sing.execute({ songId: fresh.songId, language: 'zh' }, { signal: openSignal() }),
        /缺少已确认的演唱音节.*第 1 行/,
      )
    } finally {
      library.removeSong(fresh.songId)
    }
  })
  let pendingJobId = ''
  await check('svs_sing immediately answers pending with a unique jobId', async () => {
    const value = await byName.svs_sing.execute({ songId: song.id, syllableLines: lineEntries(), language: 'zh' }, { signal: openSignal() })
    assert.equal(value.status, 'pending', JSON.stringify(value))
    assert.match(value.jobId, /^j_[a-z0-9]+_[0-9a-f]{8}$/)
    pendingJobId = value.jobId
  })
  await check('the same request reuses the running job', async () => {
    const value = await byName.svs_sing.execute({ songId: song.id, syllableLines: lineEntries(), language: 'zh' }, { signal: openSignal() })
    assert.equal(value.jobId, pendingJobId)
  })
  await check('a finished job is announced through the dsh agent with its jobId', async () => {
    /** @type {any[]} */ const steers = []
    const value = await byName.svs_sing.execute({ songId: song.id, syllableLines: lineEntries(), language: 'zh' }, {
      signal: openSignal(),
      agent: { steer: (message) => { steers.push(message) } },
    })
    assert.equal(value.jobId, pendingJobId)
    assert.equal(steers.length, 0)
    openGate()
    await settleWithin(() => steers.length > 0, 'the steer')
    assert.match(JSON.stringify(steers[0]), /gated\.mp3/)
    assert.ok(JSON.stringify(steers[0]).includes(pendingJobId))
    assert.equal(typeof steers[0].id, 'string')
  })
  await check('svs audio collects the audio by jobId', async () => {
    const value = await fetchAudio(pendingJobId)
    assert.equal(value.status, 'ready')
    assert.equal(value.jobId, pendingJobId)
    assert.equal(value.url, 'https://example.test/gated.mp3')
    const text = await run(`audio ${pendingJobId}`)
    assert.match(text, /Cached audio/)
    assert.ok(text.includes(pendingJobId))
    assert.ok(text.includes('https://example.test/gated.mp3'))
  })
  await check('a settled render is reused instead of rendered again', async () => {
    const value = await byName.svs_sing.execute({ songId: song.id, syllableLines: lineEntries(), language: 'zh' }, { signal: openSignal() })
    assert.equal(value.status, 'ready')
    assert.equal(value.jobId, pendingJobId)
    assert.equal(value.url, 'https://example.test/gated.mp3')
  })
  await check('a different request starts a different job', async () => {
    resetGate()
    const value = await byName.svs_sing.execute({ songId: song.id, range: 'p1', syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }], language: 'zh' }, { signal: openSignal() })
    assert.equal(value.status, 'pending')
    assert.notEqual(value.jobId, pendingJobId)
    openGate()
  })
  await check('a different syllable sequence starts a different job', async () => {
    resetGate()
    const alt = lineEntries().map((entry, idx) => idx === 1 ? { ...entry, syllables: syllablesOf(song.lines[1].notes - 1) + ' ha' } : entry)
    const value = await byName.svs_sing.execute({ songId: song.id, syllableLines: alt, language: 'zh' }, { signal: openSignal() })
    assert.equal(value.status, 'pending')
    assert.notEqual(value.jobId, pendingJobId)
    openGate()
  })
  await check('svs audio rejects an unknown job id', async () => {
    await assert.rejects(() => fetchAudio('j_missing_00000000'), /Cached audio missing \[jobId: j_missing_00000000\]: .*未在缓存中找到/)
  })
  await check('a provider failure wakes the dsh agent and fails svs audio', async () => {
    library.writeConfig({ synthProvider: 'broken' })
    /** @type {any[]} */ const steers = []
    const submitted = await byName.svs_sing.execute({ songId: song.id, syllableLines: lineEntries(), language: 'zh' }, {
      signal: openSignal(),
      agent: { steer: (message) => { steers.push(message) } },
    })
    assert.equal(submitted.status, 'pending')
    await settleWithin(() => steers.length > 0, 'the failure steer')
    assert.match(JSON.stringify(steers[0]), /synth exploded/)
    assert.ok(JSON.stringify(steers[0]).includes(submitted.jobId))
    await assert.rejects(() => fetchAudio(submitted.jobId), /Render failed \[jobId: [^\]]+\]: synth exploded/)
  })

  console.log('\njob registry')
  const { createJobs } = await import('../core/jobs.js')
  await check('wait resolves true when the job settles', async () => {
    const jobs = createJobs()
    const job = jobs.start({ run: async () => 'done' })
    assert.equal(await job.wait({ timeoutMs: 500 }), true)
    assert.equal(job.status, 'ready')
    assert.equal(job.value, 'done')
  })
  await check('a timeout ends the wait, never the job', async () => {
    const jobs = createJobs()
    const job = jobs.start({ run: () => new Promise((resolve) => { setTimeout(() => resolve('late'), 80) }) })
    assert.equal(await job.wait({ timeoutMs: 10 }), false)
    assert.equal(job.status, 'running')
    assert.equal(await job.wait({ timeoutMs: 1000 }), true)
    assert.equal(job.value, 'late')
  })
  await check('an aborted wait leaves the job running', async () => {
    const jobs = createJobs()
    const controller = new AbortController()
    const job = jobs.start({ run: () => new Promise((resolve) => { setTimeout(() => resolve('late'), 80) }) })
    controller.abort()
    assert.equal(await job.wait({ signal: controller.signal }), false)
    assert.equal(job.status, 'running')
    await job.wait({ timeoutMs: 1000 })
    assert.equal(job.value, 'late')
  })
  await check('one key maps to one job', async () => {
    const jobs = createJobs()
    const first = jobs.start({ key: 'same', run: () => new Promise(() => {}) })
    const second = jobs.start({ key: 'same', run: () => new Promise(() => {}) })
    assert.equal(first.id, second.id)
    assert.equal(jobs.size(), 1)
    first.cancel()
  })
  await check('cancel aborts the job signal and settles it as failed', async () => {
    const jobs = createJobs()
    const job = jobs.start({ run: (signal) => abortRejection(signal) })
    job.cancel('test cancel')
    await job.wait({ timeoutMs: 1000 })
    assert.equal(job.status, 'failed')
  })
  await check('dispose aborts every running job', async () => {
    const jobs = createJobs()
    const job = jobs.start({ run: (signal) => abortRejection(signal) })
    jobs.dispose()
    await job.wait({ timeoutMs: 1000 })
    assert.equal(job.status, 'failed')
    assert.equal(jobs.size(), 0)
  })

  console.log('\nschema dialect')
  const { toDshParameters, toDshSchema } = await import('../dsh-schema.js')
  await check('required arrays become per-property flags', () => {
    const converted = toDshSchema({
      type: 'object', additionalProperties: false, required: ['a'],
      properties: { a: { type: 'string' }, b: { type: 'object', required: ['c'], properties: { c: { type: 'integer' } } } },
    })
    assert.equal(converted.required, undefined)
    assert.equal(converted.properties.a.required, true)
    assert.equal(converted.properties.b.required, undefined)
    assert.equal(converted.properties.b.properties.c.required, true)
    assert.equal(converted.additionalProperties, false)
  })
  await check('oneOf branches and array items convert too', () => {
    const converted = toDshSchema({
      oneOf: [
        { type: 'object', required: ['x'], properties: { x: { type: 'string' } } },
        { type: 'array', items: { type: 'object', required: ['y'], properties: { y: { type: 'integer' } } } },
      ],
    })
    assert.equal(converted.oneOf[0].properties.x.required, true)
    assert.equal(converted.oneOf[1].items.properties.y.required, true)
  })
  await check('object nodes state their openness explicitly', () => {
    const implicit = toDshSchema({ type: 'object', properties: { a: { type: 'string' } } })
    assert.equal(implicit.additionalProperties, true)
    const closed = toDshSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'string' } } })
    assert.equal(closed.additionalProperties, false)
    const nested = toDshSchema({ oneOf: [{ type: 'object', properties: {} }, { type: 'object', additionalProperties: false }] })
    assert.equal(nested.oneOf[0].additionalProperties, true)
    assert.equal(nested.oneOf[1].additionalProperties, false)
  })
  await check('parameters become a bare property map', () => {
    const parameters = toDshParameters({ type: 'object', required: ['action'], properties: { action: { type: 'string' }, other: { type: 'integer' } } })
    assert.deepEqual(Object.keys(parameters), ['action', 'other'])
    assert.equal(parameters.action.required, true)
    assert.equal(parameters.other.required, undefined)
  })
  await check('keywords outside the dialect, such as minItems, are dropped', () => {
    const parameters = toDshParameters({
      type: 'object', required: ['lines'],
      properties: {
        lines: {
          type: 'array', minItems: 1,
          items: { type: 'object', required: ['notes'], additionalProperties: false, properties: { notes: { type: 'string' } } },
        },
      },
    })
    assert.equal(parameters.lines.minItems, undefined)
    assert.equal(parameters.lines.required, true)
    assert.equal(parameters.lines.items.properties.notes.required, true)
  })

  console.log('\ncore entry point')
  const { createSvs } = await import('../core/index.js')
  const embedded = createSvs({ dataDir: join(tempHome, 'svs') })
  embedded.service.registerSynth(makeGatedSynth())
  await check('invoke dispatches a catalog tool by name', async () => {
    const value = await embedded.invoke('svs', { command: 'caps' })
    assert.match(value.output, /importers: midi/)
  })
  await check('invoke rejects an unknown tool with the available names', async () => {
    await assert.rejects(() => embedded.invoke('svs_nope', {}), /unknown svs tool .*svs, svs_sing/)
    await assert.rejects(() => embedded.invoke('canvas_read', {}), /unknown svs tool "canvas_read"/)
    await assert.rejects(() => embedded.invoke('canvas_edit', {}), /unknown svs tool "canvas_edit"/)
  })
  await check('invoke reports a finished render through the settle hook', async () => {
    library.writeConfig({ synthProvider: 'gated' })
    resetGate()
    /** @type {any[]} */ const announced = []
    const value = await embedded.invoke('svs_sing', { songId: song.id, syllableLines: lineEntries(), language: 'zh' }, { onSettled: (ready) => { announced.push(ready) } })
    assert.equal(value.status, 'pending')
    openGate()
    await settleWithin(() => announced.length > 0, 'the core settle hook')
    assert.equal(announced[0].status, 'ready')
    assert.equal(announced[0].jobId, value.jobId)
    assert.equal(announced[0].url, 'https://example.test/gated.mp3')
  })
  await check('svs audio finds cached audio on disk across a fresh core instance', async () => {
    const saved = library.putMedia(new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]), 'wav', 'j_disk_12345678')
    const fresh = createSvs({ dataDir: join(tempHome, 'svs'), mediaUrl: (name) => `http://127.0.0.1:3080/svs/media/${name}` })
    try {
      const { output } = await fresh.invoke('svs', { command: 'audio j_disk_12345678 --mode file --json' })
      const found = JSON.parse(output)
      assert.equal(found.status, 'ready')
      assert.equal(found.jobId, 'j_disk_12345678')
      assert.equal(found.mode, 'file')
      assert.equal(found.file, saved.file)
      assert.equal(found.url, 'http://127.0.0.1:3080/svs/media/j_disk_12345678.wav')
    } finally {
      fresh.dispose()
    }
  })
  await check('dispose aborts jobs started through the core', async () => {
    library.writeConfig({ synthProvider: 'gated' })
    resetGate()
    const value = await embedded.invoke('svs_sing', { songId: song.id, range: 'p1', syllableLines: [{ line: 1, syllables: syllablesOf(song.lines[0].notes) }], language: 'zh' })
    assert.equal(value.status, 'pending')
    const handle = embedded.jobs.get(value.jobId)
    embedded.dispose()
    await settleWithin(() => handle.status !== 'running', 'the abort')
    assert.equal(handle.status, 'failed')
    assert.equal(embedded.jobs.size(), 0)
    openGate()
  })

  console.log('\nroutes')
  function fakeRequest(body, url, method) {
    return {
      method, url, headers: { host: '127.0.0.1:3080' },
      async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(body) },
    }
  }
  function fakeResponse() {
    return {
      statusCode: 0, headers: {}, body: '',
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}) },
      end(payload) { this.body = payload === undefined ? '' : String(payload) },
    }
  }
  const ownerPeer = { id: 'peer_owner', principal: { kind: 'owner' }, signal: new AbortController().signal }
  const call = async (body, url, method = 'POST', peer = ownerPeer) => {
    const res = fakeResponse()
    await routes[0].handler(fakeRequest(body, url, method), res, peer)
    return { status: res.statusCode, json: res.body === '' ? null : JSON.parse(res.body) }
  }

  await check('POST /svs/api/analyze reports candidates', async () => {
    const { status, json } = await call(midi, '/svs/api/analyze?name=test.mid')
    assert.equal(status, 200)
    assert.equal(json.importer, 'midi')
    assert.equal(json.candidates.length, 2)
    assert.match(json.sha256, /^[0-9a-f]{64}$/)
  })
  await check('POST /svs/api/songs learns a chosen line', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({
      sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't1c0', name: 'test.mid', title: 'Route Song', transpose: 0,
    }), '/svs/api/songs')
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.song.notes, 12)
    assert.match(json.song.line, /Vocal/)
    assert.equal(json.song.language, 'zh')
  })
  await check('GET /svs/api/songs?id= returns the beat view and canonical score', async () => {
    const target = library.listSongs().find((entry) => entry.title === 'Route Song')
    const { status, json } = await call(undefined, `/svs/api/songs?id=${encodeURIComponent(target.id)}`, 'GET')
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.song.bpm, 120)
    assert.equal(json.song.language, 'zh')
    assert.equal(json.song.notes.length, 12)
    assert.equal(json.song.notes[0].pitch, 'C4')
    assert.equal(json.song.score.version, 2)
    assert.equal(json.song.score.ticksPerBeat, 1000)
    assert.equal(vocalNotesOf(json.song.score).length, 12)
  })
  await check('learned songs never reference MIDI bytes and upload handles expire', async () => {
    const rawManifest = JSON.parse(readFileSync(join(tempHome, 'svs', 'library.json'), 'utf8'))
    const learned = rawManifest.songs.find((entry) => entry.title === 'Route Song')
    assert.equal(learned.source.sha256, undefined, 'manifest stores no source sha256 pointer')
    assert.equal(learned.source.name, 'test.mid')
    assert.equal(existsSync(join(tempHome, 'svs', 'sources')), false)

    const analyzed = await call(midi, '/svs/api/analyze?name=ephemeral.mid')
    const sha = analyzed.json.sha256
    const cachedFile = join(tempHome, 'svs', 'import-cache', `${sha}.bin`)
    assert.equal(existsSync(cachedFile), true, 'transient upload bytes live in import-cache/')

    // Read-side expiry refuses a stale handle even without another analyze.
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000)
    utimesSync(cachedFile, old, old)
    const stalePreview = await call(JSON.stringify({ sha256: sha, candidateId: 't1c0' }), '/svs/api/preview')
    assert.equal(stalePreview.status, 404)
    assert.match(stalePreview.json.error, /no longer in the transient import cache/)

    // Re-analyzing the same bytes after TTL expiry refreshes the cache instead of returning a dead handle.
    const reanalyzed = await call(midi, '/svs/api/analyze?name=ephemeral.mid')
    assert.equal(reanalyzed.json.sha256, sha)
    assert.equal(existsSync(cachedFile), true)
    utimesSync(cachedFile, old, old)
    const reanalyzedStale = await call(midi, '/svs/api/analyze?name=ephemeral.mid')
    assert.equal(reanalyzedStale.json.sha256, sha)
    assert.equal(existsSync(cachedFile), true, 're-analyzing expired cache refreshes mtime before pruning')
    const refreshedPreview = await call(JSON.stringify({ sha256: sha, candidateId: 't1c0' }), '/svs/api/preview')
    assert.equal(refreshedPreview.status, 200, JSON.stringify(refreshedPreview.json))

    // Evicted handle cannot learn, while the already learned song still loads and exports MIDI.
    const analyzed2 = await call(midi, '/svs/api/analyze?name=ephemeral2.mid')
    const cached2 = join(tempHome, 'svs', 'import-cache', `${analyzed2.json.sha256}.bin`)
    utimesSync(cached2, old, old)
    const pruneTrigger = await call(SLOW_MIDI, '/svs/api/analyze?name=prune-trigger.mid')
    assert.equal(pruneTrigger.status, 200, JSON.stringify(pruneTrigger.json))
    assert.equal(existsSync(cached2), false, 'analyze prunes expired cache entries')
    const staleLearn = await call(JSON.stringify({ sha256: analyzed2.json.sha256, candidateId: 't1c0', title: 'Too Late' }), '/svs/api/songs')
    assert.equal(staleLearn.status, 404)
    const storedLearned = library.getSong(learned.id)
    assert.equal(storedLearned.bpm, 120)
    const { songMidi } = await import('../core/export/midi-exporter.js')
    const exportedMidi = songMidi(storedLearned)
    assert.equal(Buffer.from(exportedMidi.subarray(0, 4)).toString('ascii'), 'MThd', 'MIDI export works purely from the .osr score')
  })
  await check('a second import of the same line is refused', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const before = (await call(undefined, '/svs/api/songs', 'GET')).json.songs.length
    const again = await call(JSON.stringify({ sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't1c0', title: 'Route Song' }), '/svs/api/songs')
    assert.equal(again.status, 409)
    assert.match(again.json.error, /already learned; edit the existing song/)
    assert.equal((await call(undefined, '/svs/api/songs', 'GET')).json.songs.length, before)
  })
  await check('POST /svs/api/preview reports notes and proposed breaks', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({ sha256: analyzed.json.sha256, candidateId: 't1c0', gapBeats: 1.5 }), '/svs/api/preview')
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.notes.length, 12)
    assert.equal(json.notes[0].syllable, '晚')
    assert.equal(json.notes[8].syllable, '呐')
    assert.equal(json.lines.length, 2)
    assert.equal(json.lines[0].i, 1)
    assert.equal(json.lines[1].first, 8)
    assert.equal(json.lines[1].lyric, '呐呐呐呐')
  })
  await check('POST /svs/api/preview previews in another language and rejects a bad one', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({
      sha256: analyzed.json.sha256, candidateId: 't1c0', language: 'en',
    }), '/svs/api/preview')
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.notes[0].syllable, '晚')
    assert.equal(json.notes[8].syllable, 'la')
    const bad = await call(JSON.stringify({
      sha256: analyzed.json.sha256, candidateId: 't1c0', language: 'bad code',
    }), '/svs/api/preview')
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /not a language code/)
  })
  await check('POST /svs/api/songs learns in a chosen language with per-note overrides', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({
      sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't2c1', name: 'test.mid',
      title: 'English Chords', transpose: 5, language: 'en',
      languageEdits: [{ index: 0, language: 'zh' }],
    }), '/svs/api/songs')
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.song.language, 'en')
    const stored = library.getSong(json.song.id)
    try {
      assert.equal(stored.language, 'en')
      assert.equal(vocalNotesOf(stored.score)[0].language, 'zh')
      assert.equal(stored.notes[0].language, 'zh')
      assert.equal(stored.manual.languages, true)
    } finally {
      library.removeSong(json.song.id)
    }
    const bad = await call(JSON.stringify({
      sha256: analyzed.json.sha256, candidateId: 't1c0', title: 'Bad Language', language: 'bad code',
    }), '/svs/api/songs')
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /not a language code/)
  })
  await check('POST /svs/api/songs honours explicit breaks', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({
      sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't2c1', name: 'test.mid', title: 'Chords', breaks: [3, 6],
    }), '/svs/api/songs')
    assert.equal(status, 200, JSON.stringify(json))
    const stored = library.getSong(json.song.id)
    assert.deepEqual(stored.lines.map((line) => line.first), [0, 3, 6])
    assert.equal(stored.lines[0].lyric, '呐呐呐')
    assert.equal(stored.segmentation.mode, 'manual')
  })
  await check('POST /svs/api/songs stores a chosen tempo', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({
      sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't1c0', name: 'test.mid',
      title: 'Uptempo', transpose: 1, tempo: 96, breaks: [],
    }), '/svs/api/songs')
    assert.equal(status, 200, JSON.stringify(json))
    const stored = library.getSong(json.song.id)
    assert.equal(stored.bpm, 96)
    assert.equal(stored.score.tempo, 96)
    assert.equal(stored.manual.tempo, true)
    assert.deepEqual(stored.breaks, [])
    assert.equal(stored.lines.length, 1)
    const bad = await call(JSON.stringify({
      sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't1c0', name: 'test.mid',
      title: 'Bad Tempo', transpose: 2, tempo: 0,
    }), '/svs/api/songs')
    assert.equal(bad.status, 400)
  })
  await check('PATCH /svs/api/songs rewrites the lines', async () => {
    const list = (await call(undefined, '/svs/api/songs', 'GET')).json.songs
    const target = list.find((song) => song.title === 'Chords')
    const patched = await call(JSON.stringify({ breaks: [2, 4, 6] }), `/svs/api/songs?id=${encodeURIComponent(target.id)}`, 'PATCH')
    assert.equal(patched.status, 200, JSON.stringify(patched.json))
    const stored = library.getSong(target.id)
    assert.deepEqual(stored.lines.map((line) => line.first), [0, 2, 4, 6])
    assert.equal(stored.lines[0].lyric, '呐呐')
  })
  await check('POST saves lyric edits alongside manual breaks while preserving imported notes', async () => {
    const analyzed = await call(midi, '/svs/api/analyze?name=test.mid')
    const { status, json } = await call(JSON.stringify({
      sha256: analyzed.json.sha256, importer: 'midi', candidateId: 't1c0', transpose: 2, breaks: [2],
      language: 'en', languageEdits: [{ index: 1, language: 'zh' }],
      syllableEdits: [{ index: 1, syllable: ' 夜 ' }, { index: 3, syllable: '' }],
      annotations: [{ line: 1, kind: 'sing', text: '轻声' }],
    }), '/svs/api/songs')
    assert.equal(status, 200, JSON.stringify(json))
    assert.equal(json.song.language, 'en')
    const stored = library.getSong(json.song.id)
    assert.equal(stored.language, 'en')
    assert.equal(stored.notes[1].language, 'zh')
    assert.equal(vocalNotesOf(stored.score)[1].language, 'zh')
    assert.equal(stored.manual.languages, true)
    assert.equal(stored.notes[0].syllable, '晚')
    assert.equal(stored.notes[0].pitch, 'D4')
    assert.equal(stored.notes[1].syllable, '夜')
    assert.equal(stored.notes[3].syllable, undefined)
    assert.equal(vocalNotesOf(stored.score)[1].lyric, '夜')
    assert.equal(vocalNotesOf(stored.score)[3].lyric, '')
    assert.deepEqual(stored.lines.map((line) => line.first), [0, 2])
    assert.equal(stored.lines[0].lyric, '晚夜')
    assert.equal(stored.manual.lyrics, true)
    assert.equal(stored.manual.annotations, true)
    assert.deepEqual(stored.annotations.map((entry) => [entry.line, entry.kind, entry.text]), [[1, 'sing', '轻声']])
  })
  await check('PATCH moves breaks without moving lyrics and rejects invalid or stale edits atomically', async () => {
    const target = library.listSongs().find((song) => song.title === 'Route Song')
    const url = `/svs/api/songs?id=${encodeURIComponent(target.id)}`
    const valid = await call(JSON.stringify({
      expectedUpdatedAt: target.updatedAt, breaks: [2, 4], syllableEdits: [{ index: 2, syllable: '啦' }],
    }), url, 'PATCH')
    assert.equal(valid.status, 200, JSON.stringify(valid.json))
    const saved = library.getSong(target.id)
    assert.deepEqual(saved.lines.map((line) => line.first), [0, 2, 4])
    assert.deepEqual(saved.lines.map((line) => line.lyric), ['晚风', '啦过', '旧站台啊呐呐呐呐'])
    const invalid = await call(JSON.stringify({
      title: 'not saved', breaks: [5], syllableEdits: [{ index: 2, syllable: '啦' }, { index: 2, syllable: '' }],
    }), url, 'PATCH')
    assert.equal(invalid.status, 400)
    const stale = await call(JSON.stringify({ expectedUpdatedAt: 'stale', breaks: [5] }), url, 'PATCH')
    assert.equal(stale.status, 409)
    assert.equal(stale.json.currentUpdatedAt, saved.updatedAt)
    assert.deepEqual(library.getSong(target.id), saved)
    const lyricsOnly = await call(JSON.stringify({ syllableEdits: [{ index: 0, syllable: '' }] }), url, 'PATCH')
    assert.equal(lyricsOnly.status, 200)
    const cleared = library.getSong(target.id)
    assert.deepEqual(cleared.segmentation, saved.segmentation)
    assert.equal(cleared.lines[0].lyric, '风')
  })
  await check('PATCH stores and lists line annotations', async () => {
    const target = library.listSongs().find((song) => song.title === 'Route Song')
    const url = `/svs/api/songs?id=${encodeURIComponent(target.id)}`
    const patched = await call(JSON.stringify({
      annotations: [
        { line: 1, kind: 'sing', text: '轻声' },
        { line: 2, kind: 'section', text: '副歌' },
      ],
    }), url, 'PATCH')
    assert.equal(patched.status, 200, JSON.stringify(patched.json))
    assert.equal(patched.json.song.annotations, 2)
    const stored = (await call(undefined, url, 'GET')).json.song
    assert.equal(stored.annotations.length, 2)
    assert.match(stored.annotations[0].id, /^an_[0-9a-z]{4,32}$/)
    assert.deepEqual(stored.annotations.map((entry) => [entry.line, entry.kind, entry.text]), [
      [1, 'sing', '轻声'], [2, 'section', '副歌'],
    ])
  })
  await check('PATCH rejects breaks that would drop notes', async () => {
    const list = (await call(undefined, '/svs/api/songs', 'GET')).json.songs
    const target = list.find((song) => song.title === 'Chords')
    const patched = await call(JSON.stringify({ lines: [{ first: 0, last: 5 }] }), `/svs/api/songs?id=${encodeURIComponent(target.id)}`, 'PATCH')
    assert.equal(patched.status, 400)
    assert.match(patched.json.error, /lines cover 6 of \d+ notes/)
  })
  await check('rejects a request with no verifiable caller identity even on loopback', async () => {
    for (const host of ['evil.example', '127.0.0.1:3080']) {
      const res = fakeResponse()
      await routes[0].handler({ method: 'GET', url: '/svs/api/songs', headers: { host } }, res)
      assert.equal(res.statusCode, 403)
    }
  })
  await check('accepts a remote request admitted by the DSH 0.3 web carrier', async () => {
    const res = fakeResponse()
    await routes[0].handler({ method: 'GET', url: '/svs/api/songs', headers: { host: 'voice.example' } }, res, ownerPeer)
    assert.equal(res.statusCode, 200)
  })
  await check('config, media clear and song delete require a live owner identity', async () => {
    const beforeConfig = JSON.stringify(library.readConfig())
    const rejectedPeers = [
      null,
      { id: 'guest', principal: { kind: 'guest' }, signal: new AbortController().signal },
      { id: 'no-principal' },
      { ...ownerPeer, id: 'aborted', signal: AbortSignal.abort() },
    ]
    for (const peer of rejectedPeers) {
      const cfg = await call(JSON.stringify({ defaultVoice: 'unauthorized-voice' }), '/svs/api/config', 'POST', peer)
      assert.equal(cfg.status, 403)
      assert.equal(cfg.json.code, 'HOST_IDENTITY_UNVERIFIED')
      const media = await call(undefined, '/svs/api/media', 'DELETE', peer)
      assert.equal(media.status, 403)
      const del = await call(undefined, `/svs/api/songs?id=${song.id}`, 'DELETE', peer)
      assert.equal(del.status, 403)
    }
    assert.equal(JSON.stringify(library.readConfig()), beforeConfig, 'rejected config writes never touch config')
    assert.ok(library.getSong(song.id) !== undefined, 'rejected deletes never remove songs')

    const crossOrigin = fakeRequest(JSON.stringify({ defaultVoice: 'csrf' }), '/svs/api/config', 'POST')
    crossOrigin.headers.origin = 'https://evil.example'
    const csrfRes = fakeResponse()
    await routes[0].handler(crossOrigin, csrfRes, ownerPeer)
    assert.equal(csrfRes.statusCode, 403)
    assert.equal(JSON.parse(csrfRes.body).code, 'CROSS_ORIGIN_BLOCKED')
    assert.equal(JSON.stringify(library.readConfig()), beforeConfig)
  })
  await check('connection fallbacks fail closed on missing, throwing or non-owner admission', async () => {
    try {
      provided.set('connection', { admit: () => ({ peer: ownerPeer }) })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'admitted-fallback' }), '/svs/api/config', 'POST', null)).status, 200)

      provided.set('connection', { admit: () => ({ rejection: 401 }) })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'x' }), '/svs/api/config', 'POST', null)).status, 401)

      provided.set('connection', { admit: () => ({ peer: { principal: { kind: 'guest' } } }) })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'x' }), '/svs/api/config', 'POST', null)).status, 403)

      provided.set('connection', { admit: () => { throw new Error('auth backend down') } })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'x' }), '/svs/api/config', 'POST', null)).status, 403)
      assert.equal((await call(undefined, '/svs/api/media', 'DELETE', null)).status, 403)

      provided.set('connection', { requestRejection: () => 403 })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'x' }), '/svs/api/config', 'POST', null)).status, 403)
      provided.set('connection', { requestRejection: () => undefined })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'x' }), '/svs/api/config', 'POST', null)).status, 200)

      // A Peer explicitly passed by WebServer is authoritative: bad Peer never falls back to admit().
      provided.set('connection', { admit: () => ({ peer: ownerPeer }) })
      assert.equal((await call(JSON.stringify({ defaultVoice: 'x' }), '/svs/api/config', 'POST', { id: 'bad', principal: { kind: 'guest' } })).status, 403)
    } finally {
      provided.delete('connection')
    }
  })
  await check('config round-trips through the route', async () => {
    await call(JSON.stringify({ synthProvider: 'thirdparty', defaultVoice: 'v1', dcsynthToken: 'secret-test-token' }), '/svs/api/config')
    const read = await call(undefined, '/svs/api/config', 'GET')
    assert.equal(read.json.synthProvider, 'thirdparty')
    assert.equal(read.json.defaultVoice, 'v1')
    assert.equal(read.json.dcsynthTokenConfigured, true)
    assert.equal(Object.hasOwn(read.json, 'dcsynthToken'), false)
    const builtin = read.json.providers.find((p) => p.id === 'dcsynth')
    assert.equal(builtin.tokenConfigured, true)
    const updated = await call(JSON.stringify({ providers: [{ id: 'dcsynth', baseUrl: 'https://dcsynth.coze.site' }] }), '/svs/api/config')
    assert.equal(updated.json.dcsynthTokenConfigured, true)
    const cleared = await call(JSON.stringify({ clearDcsynthToken: true }), '/svs/api/config')
    assert.equal(cleared.json.dcsynthTokenConfigured, false)
  })
  await check('capabilities route mirrors the service', async () => {
    const { json } = await call(undefined, '/svs/api/capabilities', 'GET')
    const { pluginVersion } = await import('../core/version.js')
    assert.equal(json.version, pluginVersion())
    assert.equal(json.importers[0].id, 'midi')
    assert.ok(json.synths.some((synth) => synth.id === 'thirdparty'))
    assert.equal(json.songEditor.syllableEdits, true)
    assert.equal(json.songEditor.annotations, true)
  })
  await check('media route serves rendered bytes', async () => {
    library.writeConfig({ synthProvider: 'mock' })
    const sung = await singAndCollect({ songId: song.id, syllableLines: lineEntries(), language: 'zh' })
    const name = sung.url.split('/svs/media/')[1]
    assert.equal(name, `${sung.jobId}.wav`)
    const res = fakeResponse()
    await routes[0].handler({ method: 'GET', url: `/svs/media/${name}`, headers: { host: '127.0.0.1:3080' } }, res, ownerPeer)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['content-type'], 'audio/wav')
  })
  await check('media cache reports usage, prunes the oldest past the cap and clears', () => {
    library.clearMedia()
    const previous = library.readConfig().mediaCacheLimitMB
    library.writeConfig({ mediaCacheLimitMB: 0.001 })
    try {
      const first = library.putMedia(new Uint8Array(600).fill(1), 'wav')
      const old = new Date(Date.now() - 60_000)
      utimesSync(first.file, old, old)
      const second = library.putMedia(new Uint8Array(600).fill(2), 'wav')
      assert.equal(existsSync(first.file), false, 'the older file is pruned past the cap')
      assert.equal(existsSync(second.file), true, 'the file just stored is kept')
      const hidden = join(library.svsHome(), 'media', '.upload-tmp')
      writeFileSync(hidden, 'x')
      assert.deepEqual(library.mediaUsage(), { count: 1, bytes: 600 }, 'hidden entries are not counted')
      const cleared = library.clearMedia()
      assert.deepEqual(cleared, { removed: 1, freedBytes: 600 }, 'hidden entries are not cleared')
      assert.equal(existsSync(hidden), true)
      assert.deepEqual(library.mediaUsage(), { count: 0, bytes: 0 })
      rmSync(hidden, { force: true })
    } finally {
      library.writeConfig({ mediaCacheLimitMB: previous })
      library.clearMedia()
    }
  })
  await check('media cache routes report usage and clear it', async () => {
    library.putMedia(new Uint8Array(32).fill(7), 'wav')
    const before = await call(undefined, '/svs/api/media', 'GET')
    assert.equal(before.status, 200)
    assert.ok(before.json.count >= 1)
    assert.ok(before.json.bytes >= 32)
    const cleared = await call(undefined, '/svs/api/media', 'DELETE')
    assert.equal(cleared.status, 200)
    assert.ok(cleared.json.removed >= 1)
    const after = await call(undefined, '/svs/api/media', 'GET')
    assert.deepEqual(after.json, { count: 0, bytes: 0 })
  })
  await check('serves the framework-free panel as a static asset', async () => {
    const res = fakeResponse()
    await routes[0].handler({ method: 'GET', url: '/svs/web/svs-panel.js', headers: { host: '127.0.0.1:3080' } }, res, ownerPeer)
    assert.equal(res.statusCode, 200)
    assert.match(res.headers['content-type'], /javascript/)
    assert.match(res.body, /customElements\.define\('svs-panel'/)
    assert.equal((await call(undefined, '/svs/web/nope.js', 'GET')).status, 404)
  })
  await check('serves the piano editor bundle and exposes workbench HTTP endpoints with 409 and WAV responses', async () => {
    assert.ok(existsSync(join(root, 'web', 'score-editor.js')), 'web/score-editor.js must be built (npm run build:web)')
    const bundleRes = fakeResponse()
    await routes[0].handler({ method: 'GET', url: '/svs/web/score-editor.js', headers: { host: '127.0.0.1:3080' } }, bundleRes, ownerPeer)
    assert.equal(bundleRes.statusCode, 200)
    assert.match(bundleRes.headers['content-type'], /javascript/)

    const caps = await call(undefined, '/svs/api/capabilities', 'GET')
    assert.equal(caps.json.songEditor.scoreEditor, true)
    assert.equal(caps.json.songEditor.canvases, true)
    assert.equal(caps.json.songEditor.segmentRender, true)

    const session = 'piano-http-route-session'
    const key = canvasModule.sessionKey(session)
    const target = library.copySong(song.id, { title: 'HTTP 整谱目标' })
    try {
      const c = canvasModule.createCanvas({ session, title: 'HTTP画布', bpm: 100 })
      c.notes = [
        { midi: 60, start: 0, dur: 1, syllable: 'la' },
        { midi: 62, start: 1, dur: 1, syllable: 'le' },
      ]
      canvasModule.writeCanvas(c)

      const list = await call(undefined, '/svs/api/canvases', 'GET')
      assert.equal(list.status, 200)
      const summary = list.json.canvases.find((item) => item.key === key)
      assert.ok(summary && !('session' in summary))

      const got = await call(undefined, `/svs/api/canvases?key=${encodeURIComponent(key)}`, 'GET')
      assert.equal(got.status, 200)
      assert.ok(!('session' in got.json.canvas))
      const edited = structuredClone(got.json.score)
      edited.tracks[0].notes[1].midi = 71
      const put = await call(JSON.stringify({ score: edited, expectedUpdatedAt: got.json.updatedAt, title: 'HTTP画布改' }), `/svs/api/canvases?key=${encodeURIComponent(key)}`, 'PUT')
      assert.equal(put.status, 200, JSON.stringify(put.json))
      assert.equal(put.json.canvas.title, 'HTTP画布改')
      const stale = await call(JSON.stringify({ score: edited, expectedUpdatedAt: got.json.updatedAt }), `/svs/api/canvases?key=${encodeURIComponent(key)}`, 'PUT')
      assert.equal(stale.status, 409)
      assert.equal(typeof stale.json.currentUpdatedAt, 'string')
      assert.equal((await call(undefined, '/svs/api/canvases?key=..%2Fescape', 'GET')).status, 400)
      assert.equal((await call(undefined, '/svs/api/canvases?key=missing_99', 'GET')).status, 404)

      const fullScore = structuredClone(target.score)
      fullScore.tracks[0].notes[0].midi = 72
      const songSave = await call(JSON.stringify({ score: fullScore, expectedUpdatedAt: target.updatedAt, title: 'HTTP整谱已存' }), `/svs/api/songs/score?id=${encodeURIComponent(target.id)}`, 'PUT')
      assert.equal(songSave.status, 200, JSON.stringify(songSave.json))
      assert.equal(songSave.json.song.title, 'HTTP整谱已存')
      assert.equal(songSave.json.song.notes[0].midi, 72)
      assert.equal((await call(JSON.stringify({ score: fullScore, expectedUpdatedAt: target.updatedAt }), `/svs/api/songs/score?id=${encodeURIComponent(target.id)}`, 'PUT')).status, 409)

      const previousProvider = library.readConfig().synthProvider
      let predictSeen = null
      const disposeSynth = published.registerSynth({
        id: 'piano-http-synth', label: 'piano http synth',
        capabilities: () => ({ pcm: true }),
        cacheKey: () => 'piano-http-synth-v1',
        synthesize: async () => ({ bytes: encodeWav(new Float32Array(1000), 8000), format: 'wav' }),
        predictDurations: async (request) => {
          predictSeen = request
          return request.phonemeState.phonemes.map(() => 0.25)
        },
      })
      library.writeConfig({ synthProvider: 'piano-http-synth' })
      try {
        const rawRes = {
          statusCode: 0, headers: {}, raw: null,
          writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers ?? {}) },
          end(payload) { this.raw = payload === undefined ? null : (Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload))) },
        }
        await routes[0].handler(fakeRequest(JSON.stringify({
          segment: {
            startSec: 0, endSec: 0.5, startTick: 0, endTick: 500,
            notes: [{ id: 'q1', startTick: 0, endTick: 500, startSec: 0, durSec: 0.5, midi: 60, lyric: 'la', pinyin: '', groupId: 'q1', rest: false }],
          },
          payload: { members: [['q1']], syllables: [{ lyric: 'la', pinyin: 'la', phonemes: ['la'], unknown: false }] },
          config: { bpm: 120, ticksPerBeat: 1000, language: 'zh' },
        }), '/svs/api/editor/render', 'POST'), rawRes, ownerPeer)
        assert.equal(rawRes.statusCode, 200, String(rawRes.raw))
        assert.equal(rawRes.headers['content-type'], 'audio/wav')
        assert.equal(rawRes.headers['x-segment-offset-sec'], '0', 'non-state render carries explicit zero offset header')
        const { decodeWav: decWav } = await import('../core/wav.js')
        const decoded = decWav(new Uint8Array(rawRes.raw))
        assert.equal(decoded.samples.length, 4000, '0.5s at 8000Hz fitted exactly')

        const predict = await call(JSON.stringify({
          segment: {
            startSec: 0, endSec: 0.5, startTick: 0, endTick: 500,
            notes: [{ id: 'q1', startTick: 0, endTick: 500, startSec: 0, durSec: 0.5, midi: 60, lyric: 'la', pinyin: 'la', groupId: 'q1', rest: false }],
          },
          payload: {
            members: [['q1']],
            syllables: [{ lyric: 'la', pinyin: 'la', phonemes: ['zh/l', 'zh/a'], language: 'zh', unknown: false }],
            effective: [0.2, 0.3],
          },
          config: { bpm: 120, ticksPerBeat: 1000, language: 'zh', meter: [4, 4] },
        }), '/svs/api/editor/predict', 'POST')
        assert.equal(predict.status, 200, JSON.stringify(predict.json))
        assert.deepEqual(predict.json.durations, [0.25, 0.25])
        assert.equal(predictSeen.phonemeState.phonemeDurations, undefined, 'predict route never forwards existing phonemeDurations')
        assert.deepEqual(predictSeen.phonemeState.phonemes.map((p) => p.token), ['SP', 'zh/l', 'zh/a', 'SP'])
        const predictLegacy = await call(JSON.stringify({
          segment: {
            startSec: 0, endSec: 0.5, startTick: 0, endTick: 500,
            notes: [{ id: 'q1', startTick: 0, endTick: 500, startSec: 0, durSec: 0.5, midi: 60, lyric: 'la', pinyin: 'la', groupId: 'q1', rest: false }],
          },
          payload: { members: [['q1']], syllables: [{ lyric: 'la', pinyin: 'la', phonemes: ['la'], unknown: false }] },
          config: { bpm: 120, ticksPerBeat: 1000, language: 'zh' },
        }), '/svs/api/editor/predict', 'POST')
        assert.equal(predictLegacy.status, 400)
        assert.equal(predictLegacy.json.code, 'invalid')
      } finally {
        library.writeConfig({ synthProvider: previousProvider })
        disposeSynth()
      }
    } finally {
      rmSync(join(migrationRoot, 'canvas', `${key}.json`), { force: true })
      rmSync(join(migrationRoot, 'canvas', `${key}.osr`), { force: true })
      library.removeSong(target.id)
    }
  })

  console.log('\ncore editing and settings')
  const { editSong, applyEdit } = await import('../core/editing.js')
  const { saveSettings } = await import('../core/settings.js')
  await check('editSong applies one atomic, coded document edit', () => {
    const original = library.copySong(song.id, { title: 'Atomic Edit' })
    const noteIds = vocalNotesOf(original.score).map((note) => note.id)
    try {
      const summary = editSong(original.id, {
        expectedUpdatedAt: original.updatedAt,
        breaks: [4, 8],
        syllableEdits: [{ index: 4, syllable: '啦' }],
        title: '已编辑',
        intro: '简介',
      })
      assert.equal(summary.title, '已编辑')
      const stored = library.getSong(original.id)
      assert.deepEqual(stored.lines.map((line) => line.first), [0, 4, 8])
      assert.equal(stored.notes[4].syllable, '啦')
      assert.equal(vocalNotesOf(stored.score)[4].lyric, '啦')
      assert.equal(vocalNotesOf(stored.score)[4].pinyin, '')
      assert.equal(stored.score.name, '已编辑')
      assert.deepEqual(vocalNotesOf(stored.score).map((note) => note.id), noteIds)
      assert.equal(stored.segmentation.mode, 'manual')
      assert.equal(stored.manual.lines, true)
      assert.equal(stored.manual.title, true)
      assert.equal(stored.manual.intro, true)

      const before = library.getSong(original.id)
      assert.throws(
        () => editSong(original.id, {
          title: '不应保存',
          breaks: [3],
          syllableEdits: [{ index: 2, syllable: '啦' }, { index: 2, syllable: '' }],
        }),
        (error) => error.code === 'invalid',
      )
      assert.deepEqual(library.getSong(original.id), before)
      assert.throws(
        () => editSong(original.id, { expectedUpdatedAt: 'stale', title: 'x' }),
        (error) => error.code === 'conflict',
      )
      assert.throws(
        () => editSong(original.id, { lines: [{ first: 0, last: 5 }] }),
        /lines cover/,
      )
      assert.throws(
        () => editSong('sq_missing', { title: 'x' }),
        (error) => error.code === 'not-found',
      )
      assert.deepEqual(library.getSong(original.id), before)
    } finally {
      library.removeSong(original.id)
    }
  })
  await check('applyEdit shares the exact rules with the panel route', () => {
    const record = library.getSong(song.id)
    const edited = applyEdit({ ...record }, {
      lines: [{ first: 0, last: 3 }, { first: 4, last: record.notes.length - 1 }],
    })
    assert.deepEqual(edited.lines.map((line) => line.first), [0, 4])
  })
  await check('editSong stores annotations and remaps them when breaks move', () => {
    const copy = library.copySong(song.id, { title: 'Annotated Edit' })
    try {
      const first = editSong(copy.id, {
        annotations: [
          { id: 'an_abcd1234', line: 1, kind: 'sing', text: '轻声' },
          { line: 2, kind: 'section', text: '副歌' },
        ],
      })
      assert.equal(first.annotations, 2)
      const stored = library.getSong(copy.id)
      assert.equal(stored.manual.annotations, true)
      assert.match(stored.annotations[1].id, /^an_[0-9a-z]{4,32}$/)

      // The base song has two lines, line 2 starting at note 8. Split it into
      // four lines; the hint follows note 8 to the new line 4.
      editSong(copy.id, { breaks: [2, 4, 8] })
      const moved = library.getSong(copy.id)
      assert.equal(moved.annotations[0].line, 1)
      assert.equal(moved.annotations[1].line, 4)

      const before = JSON.stringify(moved)
      assert.throws(
        () => editSong(copy.id, { annotations: [{ line: 9, text: 'x' }] }),
        (error) => error.code === 'invalid',
      )
      assert.equal(JSON.stringify(library.getSong(copy.id)), before)
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('editSong writes tempo to the canonical score and marks it manual', () => {
    const copy = library.copySong(song.id, { title: 'Tempo Edit' })
    try {
      assert.equal(copy.bpm, 120)
      editSong(copy.id, { tempo: 90 })
      const stored = library.getSong(copy.id)
      assert.equal(stored.score.tempo, 90)
      assert.equal(stored.bpm, 90)
      assert.equal(stored.manual.tempo, true)
      assert.equal(stored.durationSec, 9.3)
      assert.throws(() => editSong(copy.id, { tempo: 0 }), (error) => error.code === 'invalid')
      assert.throws(() => editSong(copy.id, { tempo: 'fast' }), (error) => error.code === 'invalid')
      assert.equal(library.getSong(copy.id).bpm, 90)
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('editSong stores the song language and per-note language overrides', () => {
    const copy = library.copySong(song.id, { title: 'Language Edit' })
    try {
      const summary = editSong(copy.id, {
        language: 'en',
        languageEdits: [{ index: 0, language: 'zh' }, { index: 1, language: 'zh' }],
        syllableEdits: [{ index: 0, syllable: 'wan' }, { index: 1, syllable: 'feng' }],
      })
      assert.equal(summary.language, 'en')
      let stored = library.getSong(copy.id)
      assert.equal(stored.language, 'en')
      assert.equal(vocalNotesOf(stored.score)[0].language, 'zh')
      assert.equal(vocalNotesOf(stored.score)[1].language, 'zh')
      assert.equal(stored.notes[0].language, 'zh')
      assert.equal(stored.notes[0].syllable, 'wan')
      assert.equal(stored.manual.language, true)
      assert.equal(stored.manual.languages, true)
      // An empty code, or one matching the song default, clears the override.
      editSong(copy.id, { languageEdits: [{ index: 0, language: '' }, { index: 1, language: 'en' }] })
      stored = library.getSong(copy.id)
      assert.equal(vocalNotesOf(stored.score)[0].language, undefined)
      assert.equal(vocalNotesOf(stored.score)[1].language, undefined)
      const before = JSON.stringify(stored)
      assert.throws(() => editSong(copy.id, { language: 'bad code' }), (error) => error.code === 'invalid')
      assert.throws(() => editSong(copy.id, { languageEdits: [{ index: 99, language: 'zh' }] }), (error) => error.code === 'invalid')
      assert.throws(() => editSong(copy.id, { languageEdits: [{ index: 0, language: 5 }] }), (error) => error.code === 'invalid')
      assert.throws(() => editSong(copy.id, { languageEdits: [{ index: 0, language: 'bad code' }] }), (error) => error.code === 'invalid')
      assert.equal(JSON.stringify(library.getSong(copy.id)), before)
    } finally {
      library.removeSong(copy.id)
    }
  })
  await check('saveSettings reports invalid values as codes, not responses', () => {
    const before = library.readConfig()
    for (const bad of [
      { synthUrl: 'ftp://example.test' },
      { synthUrl: 'http://example.test/a' },
      { providers: [{ id: 'pv_test', name: 'Test', baseUrl: 'http://example.test' }] },
      { phraseGapBeats: 0 },
    ]) {
      assert.throws(() => saveSettings(bad), (error) => error.code === 'invalid')
    }
    assert.deepEqual(library.readConfig(), before)
    const saved = saveSettings({ synthUrl: 'http://127.0.0.1:9999/synthesize' })
    assert.equal(saved.synthUrl, 'http://127.0.0.1:9999/synthesize')
    assert.equal(Object.hasOwn(saved, 'dcsynthToken'), false)
    saveSettings({ synthUrl: '' })
    assert.equal(library.readConfig().synthUrl, '')
  })
  await check('saveSettings stores the synth concurrency and retry count', () => {
    const saved = saveSettings({ synthConcurrency: 4, synthRetries: 0 })
    assert.equal(saved.synthConcurrency, 4)
    assert.equal(saved.synthRetries, 0)
    for (const bad of [
      { synthConcurrency: 0 },
      { synthConcurrency: 17 },
      { synthConcurrency: 2.5 },
      { synthRetries: -1 },
      { synthRetries: 6 },
      { synthRetries: 1.5 },
    ]) {
      assert.throws(() => saveSettings(bad), (error) => error.code === 'invalid')
    }
    saveSettings({ synthConcurrency: 3, synthRetries: 2 })
    assert.equal(library.readConfig().synthConcurrency, 3)
  })
  await check('saveSettings stores the media cache cap', () => {
    const saved = saveSettings({ mediaCacheLimitMB: 256 })
    assert.equal(saved.mediaCacheLimitMB, 256)
    assert.throws(() => saveSettings({ mediaCacheLimitMB: 0 }), (error) => error.code === 'invalid')
    saveSettings({ mediaCacheLimitMB: 512 })
    assert.equal(library.readConfig().mediaCacheLimitMB, 512)
  })
  await check('config route maps a coded error onto HTTP 400', async () => {
    const bad = await call(JSON.stringify({ synthUrl: 'ftp://example.test' }), '/svs/api/config')
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /synthUrl must/)
    assert.equal(library.readConfig().synthUrl, '')
  })
  await check('song breaks edits, previews and clears breaks without a panel', async () => {
    const copy = library.copySong(song.id, { title: 'Breaks' })
    try {
      const preview = await run(`song breaks ${copy.id} 5,9 --dry-run`)
      assert.match(preview, /3 line\(s\), breaks before note 5, 9/)
      assert.equal(library.getSong(copy.id).lines.length, 2)
      assert.match(await run(`song breaks ${copy.id} 5,9`), /breaks before note 5, 9/)
      assert.deepEqual(library.getSong(copy.id).lines.map((line) => line.first), [0, 4, 8])
      assert.equal(library.getSong(copy.id).segmentation.mode, 'manual')
      assert.match(await run(`song breaks ${copy.id} --none`), /one line/)
      assert.deepEqual(library.getSong(copy.id).lines.map((line) => line.first), [0])
      await assert.rejects(() => run(`song breaks ${copy.id} 1`), /cannot start at note 1/)
      assert.deepEqual(JSON.parse(await run(`song breaks ${copy.id} --json`)).breaks, [])
      assert.match(await run(`song breaks ${copy.id} --gap 1.5`), /line\(s\)/)
    } finally {
      library.removeSong(copy.id)
    }
  })

  console.log('\ncompose')
  const composeModule = await import('../core/compose.js')
  const composedPayload = {
    title: '写谱测试', bpm: 90, meter: '3/4', intro: '模型写的曲',
    lines: [
      { notes: 'C4:1 D4:1 E4:1 R:1', lyrics: '晚 风 轻', annotation: '轻声' },
      { notes: 'E4:0.5 D4:0.5 C4:1', lyrics: '吹 过 了' },
    ],
  }
  let composedId = ''
  const composeViaCli = async (payload) => JSON.parse(await run('compose --json', JSON.stringify(payload)))
  await check('compose tokens read fractions, default beats and MIDI numbers', () => {
    assert.deepEqual(composeModule.parseNoteTokens('C4 D4:1/2 R:1 60:0.25', 'line 1'), [
      { kind: 'note', midi: 60, beats: 1 },
      { kind: 'note', midi: 62, beats: 0.5 },
      { kind: 'rest', beats: 1 },
      { kind: 'note', midi: 60, beats: 0.25 },
    ])
  })
  await check('svs compose writes an ordinary singable song with explicit lines', async () => {
    const value = await composeViaCli(composedPayload)
    assert.equal(value.created, true)
    assert.match(value.songId, /^sq_[0-9a-f]{10}$/)
    assert.equal(value.lines, 2)
    assert.equal(value.notes, 6)
    assert.equal(value.durationSec, 4)
    assert.equal(value.warning, undefined)
    composedId = value.songId
    const stored = library.getSong(composedId)
    assert.equal(stored.title, '写谱测试')
    assert.equal(stored.intro, '模型写的曲')
    assert.equal(stored.bpm, 90)
    assert.deepEqual(stored.meter, [3, 4])
    assert.equal(stored.source.format, 'composed')
    assert.equal(stored.candidate.label, 'written')
    assert.equal(stored.segmentation.mode, 'composed')
    assert.equal(stored.manual.lines, true)
    assert.equal(stored.manual.lyrics, true)
    assert.equal(stored.manual.annotations, true)
    assert.equal(stored.language, 'zh')
    assert.equal(stored.score.ticksPerBeat, 1000)
    assert.deepEqual(vocalNotesOf(stored.score).map((note) => note.lyric), ['晚', '风', '轻', '吹', '过', '了'])
    assert.equal(vocalNotesOf(stored.score)[4].length, 500)
    assert.deepEqual(stored.lines.map((line) => line.lyric), ['晚风轻', '吹过了'])
    assert.deepEqual(stored.lines.map((line) => line.first), [0, 3])
    assert.equal(stored.notes[3].start, 4)
    assert.equal(stored.annotations.length, 1)
    assert.equal(stored.annotations[0].line, 1)
    assert.equal(stored.annotations[0].text, '轻声')
    const brief = await run(`song brief ${composedId}`)
    assert.match(brief, /· 2 lines · 6 notes · 4\.0s · /)
    assert.match(brief, /· lang zh ·/)
    assert.match(brief, /^1│ 晚风轻 {2}\(3 notes · 1–3\) · rest@3 0\.67s$/m)
    assert.match(brief, /^2│ 吹过了 {2}\(3 notes · 4–6\)$/m)
    assert.match(brief, /^sing: range "p1\.\.p2" · 2 entries · syllables 3\/3 · breathe 3$/m)
    assert.match(await run(`song show ${composedId}`), /segmentation: composed \(lines written with the score\)/)
    assert.match(await run(`lyrics show ${composedId}`), /↳ \[演唱\] 轻声/)
  })
  await check('a composed song sings and takes variants like any learned song', async () => {
    library.writeConfig({ synthProvider: 'mock' })
    const sung = await singAndCollect({
      songId: composedId,
      syllableLines: [{ line: 1, syllables: 'wan feng qing' }, { line: 2, syllables: 'chui guo le' }],
      language: 'zh',
    })
    assert.equal(sung.status, 'ready')
    assert.equal(sung.notes, 6)
    const edited = JSON.parse(await run(`edit ${composedId} --name high --json`, JSON.stringify([{ kind: 'transpose', range: 'p2', semitones: 2 }])))
    assert.equal(edited.variantId, 'v1')
    // The composed lines touch, so deriving lines from the silence gap would
    // merge them; a variant keeps the line structure the score was written with.
    assert.equal(edited.lines, 2)
    const brief = await run(`song brief ${composedId} --variant v1`)
    assert.match(brief, /2 lines · 6 notes/)
    assert.match(brief, /^sing: range "p1\.\.p2" · 2 entries · syllables 3\/3/m)
    const sungVariant = await singAndCollect({
      songId: composedId,
      variantId: 'v1',
      syllableLines: [{ line: 1, syllables: 'wan feng qing' }, { line: 2, syllables: 'chui guo le' }],
      language: 'zh',
    })
    assert.equal(sungVariant.status, 'ready')
    assert.equal(sungVariant.notes, 6)
    const dropped = JSON.parse(await run(`edit ${composedId} --name cut --json`, JSON.stringify([{ kind: 'drop', range: 'p1' }])))
    assert.equal(dropped.variantId, 'v2')
    assert.equal(dropped.lines, 1)
    assert.match(await run(`song brief ${composedId} --variant v2`), /1 line · 3 notes/)
  })
  await check('compose fills missing lyrics with the default syllable', () => {
    const built = composeModule.buildComposedSong({
      title: '默认歌词测试',
      lines: [
        { notes: 'C4:1 D4:1 R:1', lyrics: '晚 风' },
        { notes: 'E4:1 G4:1 A4:2' },
      ],
    })
    assert.deepEqual(vocalNotesOf(built.record.score).map((note) => note.lyric), ['晚', '风', '呐', '呐', '呐'])
    assert.deepEqual(built.record.lines.map((line) => line.lyric), ['晚风', '呐呐呐'])
    assert.equal(built.record.manual.lyrics, true)
    const allDefault = composeModule.buildComposedSong({
      title: '全默认歌词',
      lines: [{ notes: 'C4:1 D4:1' }],
    })
    assert.deepEqual(vocalNotesOf(allDefault.record.score).map((note) => note.lyric), ['呐', '呐'])
    assert.equal(allDefault.record.manual.lyrics, undefined)
    const explicit = composeModule.buildComposedSong({
      title: '全默认歌词',
      lines: [{ notes: 'C4:1 D4:1', lyrics: '呐 呐' }],
    })
    assert.equal(allDefault.record.id, explicit.record.id)
  })
  await check('compose accepts a song language and per-line language overrides', () => {
    const built = composeModule.buildComposedSong({
      title: '英文写谱',
      language: 'en',
      lines: [
        { notes: 'C4:1 D4:1', lyrics: 'hello world' },
        { notes: 'E4:1 F4:1', lyrics: '晚 风', language: 'zh' },
        { notes: 'G4:1 A4:1' },
      ],
    })
    const record = built.record
    assert.equal(record.language, 'en')
    assert.deepEqual(vocalNotesOf(record.score).map((note) => note.lyric), ['hello', 'world', '晚', '风', 'la', 'la'])
    assert.deepEqual(vocalNotesOf(record.score).map((note) => note.language), [undefined, undefined, 'zh', 'zh', undefined, undefined])
    assert.equal(record.manual.languages, true)
    assert.equal(record.manual.lyrics, true)
    assert.deepEqual(record.lines.map((line) => line.lyric), ['helloworld', '晚风', 'lala'])
    assert.throws(() => composeModule.buildComposedSong({ title: '坏语言', language: 'bad code', lines: [{ notes: 'C4:1' }] }), /language/)
    assert.throws(() => composeModule.buildComposedSong({ title: '坏行语言', lines: [{ notes: 'C4:1', language: 'bad code' }] }), /line 1 language/)
    // en does not split hanzi by character; zh does.
    assert.throws(() => composeModule.buildComposedSong({
      title: '错音节', language: 'en', lines: [{ notes: 'C4:1 D4:1', lyrics: '晚风' }],
    }), /line 1 has 2 note\(s\).*1 syllable/)
    assert.throws(() => composeModule.buildComposedSong({
      title: '错音节', language: 'zh', lines: [{ notes: 'C4:1 D4:1', lyrics: '晚 风 吹' }],
    }), /line 1 has 2 note\(s\).*3 syllable/)
    // Language is part of the score identity: a different default or line language is a different song.
    const mk = (payload) => composeModule.buildComposedSong({ title: '身份', ...payload }).record.id
    const plain = mk({ lines: [{ notes: 'C4:1 D4:1', lyrics: 'la la' }] })
    const zhSong = mk({ language: 'zh', lines: [{ notes: 'C4:1 D4:1', lyrics: 'la la' }] })
    const enSong = mk({ language: 'en', lines: [{ notes: 'C4:1 D4:1', lyrics: 'la la' }] })
    const enLine = mk({ lines: [{ notes: 'C4:1 D4:1', lyrics: 'la la', language: 'en' }] })
    assert.equal(plain, zhSong)
    assert.notEqual(plain, enSong)
    assert.notEqual(plain, enLine)
    // A line language equal to the song default is the same score and stores no override.
    const explicitZh = composeModule.buildComposedSong({
      title: '身份', lines: [{ notes: 'C4:1 D4:1', lyrics: 'la la', language: 'zh' }],
    }).record
    assert.equal(explicitZh.id, plain)
    assert.equal(vocalNotesOf(explicitZh.score)[0].language, undefined)
    assert.equal(explicitZh.manual.languages, true)
  })
  await check('svs compose returns the existing song for the same score', async () => {
    const again = await composeViaCli({ ...composedPayload, intro: '另一个简介' })
    assert.equal(again.created, false)
    assert.equal(again.songId, composedId)
    assert.equal(library.getSong(composedId).intro, '模型写的曲')
  })
  await check('svs compose validates lyrics, tokens, rests and limits', async () => {
    const base = { title: '错误测试' }
    // defineTool's execute is async in DSH (both 0.2 and 0.3), so rejections
    // arrive as rejected promises when the real tool SDK is in use.
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'C4:1 D4:1', lyrics: '晚' }] }), /line 1 has 2 note\(s\).*1 syllable/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'H9:1' }] }), /not a pitch/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'SP' }] }), /singing token for svs_sing/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'R:1 C4:1' }] }), /line 1 starts with a rest/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'C4:1 R:1' }] }), /last line ends with a rest/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'C4:3/0' }] }), /zero denominator/)
    await assert.rejects(async () => composeViaCli({ ...base, bpm: 400, lines: [{ notes: 'C4:1' }] }), /bpm must be/)
    await assert.rejects(async () => composeViaCli({ title: ' ', lines: [{ notes: 'C4:1' }] }), /non-empty title/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [] }), /at least one/)
    await assert.rejects(async () => composeViaCli({ ...base, lines: [{ notes: 'C4:1' }], meter: '4' }), /meter/)
    assert.equal(library.listSongs().filter((entry) => entry.title === '错误测试').length, 0)
  })
  await check('svs compose warns on an out-of-voice range and a sub-sixteenth rest', async () => {
    const value = await composeViaCli({ title: '低音测试', lines: [{ notes: 'B1:1 R:0.05 C2:1' }] })
    assert.equal(value.created, true)
    assert.match(value.warning, /range B1–C2 is outside a typical singing voice/)
    assert.match(value.warning, /shorter than a sixteenth/)
    library.removeSong(value.songId)
  })
  await check('svs compose reads the same JSON from stdin', async () => {
    const output = await run('compose', JSON.stringify({ title: 'CLI 写谱', bpm: 120, lines: [{ notes: '60:1 62:1', lyrics: '啦 啦' }] }))
    assert.match(output, /Wrote sq_[0-9a-f]{10} "CLI 写谱"/)
    const id = /Wrote (sq_[0-9a-f]{10})/.exec(output)[1]
    try {
      assert.equal(library.getSong(id).notes[0].pitch, 'C4')
      assert.match(await run(`song brief ${id}`), /1│ 啦啦/)
    } finally {
      library.removeSong(id)
    }
    await assert.rejects(() => run('compose', ''), /JSON/)
    const jsonOutput = JSON.parse(await run('compose --json', JSON.stringify({ title: 'CLI 写谱二', lines: [{ notes: 'E4:1' }] })))
    assert.equal(jsonOutput.created, true)
    assert.equal(vocalNotesOf(library.getSong(jsonOutput.songId).score)[0].lyric, '呐')
    library.removeSong(jsonOutput.songId)
  })
  if (composedId !== '') library.removeSong(composedId)

  console.log('\nusage')
  await check('svs usage reports the mock account as unlimited', async () => {
    const value = JSON.parse(await run('usage --json'))
    assert.equal(value.provider, 'mock')
    assert.equal(value.unlimited, true)
    assert.equal(value.usedCredits, 0)
    assert.match(await run('usage'), /remaining: unlimited/)
  })
  await check('svs usage projects a limited plan and renders the window', async () => {
    const provider = {
      id: 'quota-stub',
      label: 'Quota stub',
      synthesize: async () => { throw new Error('not used') },
      usage: async () => ({
        plan: { id: 'free', name: '免费版' },
        subscription: { status: 'active', currentPeriodStart: '2026-12-19T20:00:00.000Z', currentPeriodEnd: null },
        period: { start: '2026-12-19T20:00:00.000Z', end: '2026-12-20T20:00:00.000Z' },
        quota: { unit: 'credit', unlimited: false, window: 'daily', credits: 10000, resetHour: 4, resetUtcOffsetMinutes: 480, usedCredits: 1234, remainingCredits: 8766, grantCredits: 3000, grantExpiresAt: '2026-12-31T15:59:59.000Z' },
        usage: { calls: 42, ok: 40, failed: 2, cancelled: 0, credits: 1234, taskSec: 12, audioMs: 192000, gpuMs: 66000 },
      }),
    }
    const dispose = published.registerSynth(provider)
    const previous = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'quota-stub' })
    try {
      const value = JSON.parse(await run('usage --json'))
      assert.equal(value.plan, '免费版')
      assert.equal(value.window, 'daily')
      assert.equal(value.remainingCredits, 8766)
      assert.equal(value.grantCredits, 3000)
      assert.equal(value.grantExpiresAt, '2026-12-31T15:59:59.000Z')
      assert.equal(value.audioSeconds, 192)
      assert.equal(value.gpuSeconds, 66)
      const text = await run('usage')
      assert.match(text, /quota: daily 10,000 credit, resets 04:00 UTC\+08:00/)
      assert.match(text, /used: 1,234 credit · remaining: 8,766 credit · grant: 3,000 credit \(expires 2026-12-31T15:59:59\.000Z\)/)
      assert.match(text, /this window: 42 calls \(40 ok, 2 failed\) · 3\.2 min audio · 1\.1 min gpu/)
    } finally {
      library.writeConfig({ synthProvider: previous })
      dispose()
    }
  })
  await check('svs usage names a provider that cannot report usage', async () => {
    const previous = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'http' })
    try {
      await assert.rejects(() => run('usage'), /不提供配额查询/)
    } finally {
      library.writeConfig({ synthProvider: previous })
    }
  })

  console.log('\nskills')
  const skillsModule = await import('../core/skills.js')
  await check('core skills list and read the bundled compose guide', () => {
    const listed = skillsModule.listSkills()
    assert.deepEqual(listed.map((skill) => skill.name), ['compose'])
    assert.equal(listed[0].source, 'bundled')
    assert.match(listed[0].path, /skills[\\/]compose[\\/]SKILL\.md$/)
    assert.ok(listed[0].description.length > 0)
    const skill = skillsModule.readSkill('compose')
    assert.equal(skill.name, 'compose')
    assert.equal(skill.source, 'bundled')
    assert.ok(skill.body.trim().length > 0)
    assert.throws(() => skillsModule.readSkill('../compose'), /invalid guide name/)
    assert.throws(() => skillsModule.readSkill('nope'), /no guide named/)
  })
  await check('svs guide lists and returns the core compose skill', async () => {
    const listed = await run('guide')
    assert.match(listed, /compose — /)
    assert.match(listed, /\[bundled\]/)
    const body = await run('guide compose')
    assert.ok(body.trim().length > 0)
    const parsed = JSON.parse(await run('guide compose --json'))
    assert.equal(parsed.name, 'compose')
    assert.equal(parsed.source, 'bundled')
    assert.ok(parsed.description.length > 0)
    assert.ok(parsed.body.trim().length > 0)
    const jsonList = JSON.parse(await run('guide list --json'))
    assert.deepEqual(jsonList.guides.map((guide) => guide.name), ['compose'])
    assert.equal(jsonList.guides[0].source, 'bundled')
    await assert.rejects(() => run('guide nope'), /no guide named/)
    assert.match(await run('help'), /guide \[list\|<name>\]/)
    assert.match(await run('help'), /guide install/)
  })

  const skillFixtures = join(tempHome, 'skill-fixtures')
  const localSkillDir = join(skillFixtures, 'local-demo')
  mkdirSync(join(localSkillDir, 'references'), { recursive: true })
  writeFileSync(join(localSkillDir, 'SKILL.md'), '---\nname: local-demo\ndescription: 本地示例技能：测试安装与资源复制。\n---\n\n# Local Demo\n')
  writeFileSync(join(localSkillDir, 'references', 'note.txt'), 'kept\n')
  const userSkillsRoot = join(tempHome, 'svs', 'skills')

  await check('guide install copies a local skill folder with its resources', async () => {
    await assert.rejects(() => run('guide remove compose'), /bundled and cannot be removed/)
    const installed = JSON.parse(await run(`guide install "${localSkillDir}" --json`))
    assert.equal(installed.name, 'local-demo')
    assert.equal(installed.description, '本地示例技能：测试安装与资源复制。')
    assert.equal(installed.source, 'user')
    assert.equal(installed.path, join(userSkillsRoot, 'local-demo', 'SKILL.md'))
    assert.equal(existsSync(join(userSkillsRoot, 'local-demo', 'references', 'note.txt')), true)
    assert.match(await run('guide'), /local-demo — .*\[user\]/)
    assert.match(await run('guide local-demo'), /^# Local Demo/)
    const detail = JSON.parse(await run('guide local-demo --json'))
    assert.equal(detail.source, 'user')
    const listed = JSON.parse(await run('guide list --json'))
    assert.deepEqual(listed.guides.map((guide) => guide.name), ['compose', 'local-demo'])
    assert.equal(listed.guides.find((guide) => guide.name === 'local-demo').source, 'user')
  })
  await check('guide install validates conflicts, --force, files and reserved names', async () => {
    await assert.rejects(() => run(`guide install "${localSkillDir}"`), /already installed as a user skill/)
    const markdown = join(skillFixtures, 'single.md')
    writeFileSync(markdown, '---\nname: single-skill\ndescription: 单文件技能。\n---\n\n# Single\n')
    const installed = JSON.parse(await run(`guide install "${markdown}" --json`))
    assert.equal(installed.name, 'single-skill')
    assert.equal(existsSync(join(userSkillsRoot, 'single-skill', 'SKILL.md')), true)
    const alias = JSON.parse(await run(`guide install "${markdown}" --name single-alias --json`))
    assert.equal(alias.name, 'single-alias')
    const bad = join(skillFixtures, 'bad.md')
    writeFileSync(bad, '# no frontmatter\n')
    await assert.rejects(() => run(`guide install "${bad}"`), /frontmatter/)
    const reserved = join(skillFixtures, 'reserved.md')
    writeFileSync(reserved, '---\nname: list\ndescription: 保留了名字。\n---\n# x\n')
    await assert.rejects(() => run(`guide install "${reserved}"`), /reserved/)
    const noName = join(skillFixtures, 'noname.md')
    writeFileSync(noName, '---\ndescription: 没有名字。\n---\n# no name\n')
    await assert.rejects(() => run(`guide install "${noName}" --name 'Bad Name'`), /must use lowercase letters/)
    writeFileSync(join(localSkillDir, 'SKILL.md'), '---\nname: local-demo\ndescription: 更新后的本地技能。\n---\n\n# Local Demo v2\n')
    const replaced = JSON.parse(await run(`guide install "${localSkillDir}" --force --json`))
    assert.equal(replaced.replaced, true)
    assert.match(await run('guide local-demo'), /^# Local Demo v2/)
    const overrideDir = join(skillFixtures, 'compose')
    mkdirSync(overrideDir, { recursive: true })
    writeFileSync(join(overrideDir, 'SKILL.md'), '---\nname: compose\ndescription: 覆盖内置作曲技能。\n---\n\n# Custom Compose\n')
    await assert.rejects(() => run(`guide install "${overrideDir}"`), /bundled; pass --force/)
    const overridden = JSON.parse(await run(`guide install "${overrideDir}" --force --json`))
    assert.equal(overridden.overrides, 'bundled')
    assert.match(await run('guide compose'), /^# Custom Compose/)
    assert.equal(JSON.parse(await run('guide compose --json')).source, 'user')
    assert.match(await run('guide'), /compose — .*\[user, overrides bundled\]/)
    const removed = JSON.parse(await run('guide remove compose --json'))
    assert.equal(removed.revealed, 'bundled')
    assert.ok((await run('guide compose')).trim().length > 0)
    assert.match(await run('guide'), /compose — .*\[bundled\]/)
    await run('guide remove single-skill')
    await run('guide remove single-alias')
    await run('guide remove local-demo')
    await assert.rejects(() => run('guide remove local-demo'), /no user guide named/)
  })
  await check('guide install fetches a raw SKILL.md URL and rejects HTML or 404', async () => {
    const server = createServer((request, response) => {
      if (request.url === '/skill.md') {
        response.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
        response.end('---\nname: remote-skill\ndescription: 来自 HTTP 的技能。\n---\n\n# Remote Skill\n')
      } else if (request.url === '/page') {
        response.writeHead(200, { 'content-type': 'text/html' })
        response.end('<!doctype html><title>not a skill</title>')
      } else {
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end('missing')
      }
    })
    await new Promise((done) => server.listen(0, '127.0.0.1', done))
    const port = server.address().port
    try {
      const installed = JSON.parse(await run(`guide install "http://127.0.0.1:${port}/skill.md" --json`))
      assert.equal(installed.name, 'remote-skill')
      assert.equal(installed.source, 'user')
      assert.match(await run('guide remote-skill'), /^# Remote Skill/)
      await assert.rejects(() => run(`guide install "http://127.0.0.1:${port}/missing"`), /HTTP 404/)
      await assert.rejects(() => run(`guide install "http://127.0.0.1:${port}/page"`), /not a SKILL\.md/)
    } finally {
      await new Promise((done) => server.close(done))
    }
    await run('guide remove remote-skill')
    assert.deepEqual(JSON.parse(await run('guide list --json')).guides.map((guide) => guide.name), ['compose'])
  })

  await check('CLI --read-only allows svs_canvas_read but refuses svs_canvas_edit', () => {
    const roDir = join(tempHome, 'readonly-canvas')
    const runTool = (name, input) => spawnSync(
      process.execPath,
      [join(root, 'bin', 'svs.mjs'), '--data-dir', roDir, 'tool', name, '--read-only'],
      { encoding: 'utf8', input: JSON.stringify(input) },
    )
    const read = runTool('svs_canvas_read', {})
    assert.equal(read.status, 0, read.stderr || read.stdout)
    assert.match(read.stdout, /画布当前为空/)
    const edit = runTool('svs_canvas_edit', { oldString: 'x', newString: 'y' })
    assert.notEqual(edit.status, 0)
    assert.match(edit.stderr + edit.stdout, /Read-only library/)
    const show = spawnSync(
      process.execPath,
      [join(root, 'bin', 'svs.mjs'), '--data-dir', library.svsHome(), 'tool', 'svs', '--read-only', '--args', JSON.stringify({ command: `song show ${song.id}` })],
      { encoding: 'utf8' },
    )
    assert.equal(show.status, 0, show.stderr || show.stdout)
    assert.match(show.stdout, new RegExp(song.id))
  })
  await check('bin/svs.mjs config get reads one public key', () => {
    const cliDir = join(tempHome, 'config-get-cli')
    const runConfig = (...args) => spawnSync(process.execPath, [join(root, 'bin', 'svs.mjs'), '--data-dir', cliDir, 'config', ...args], { encoding: 'utf8' })
    const all = JSON.parse(runConfig('get').stdout)
    assert.equal(typeof all.synthProvider, 'string')
    assert.equal(JSON.parse(runConfig('get', 'synthProvider').stdout), all.synthProvider)
    assert.equal(JSON.parse(runConfig('get', 'dcsynthTokenConfigured').stdout), all.dcsynthTokenConfigured,
      'public derived fields are readable one by one')
    const secret = runConfig('get', 'dcsynthToken')
    assert.notEqual(secret.status, 0, 'tokens are never readable through config get')
    assert.match(secret.stderr + secret.stdout, /not public/)
  })

  console.log('\nrefactor: singing sources, melody generation, fragments and schemas')
  const canvasRefactor = await import('../core/canvas.js')
  const syllablesRefactor = await import('../core/syllables.js')
  const fragmentsRefactor = await import('../core/fragments.js')
  const melodyRefactor = await import('../core/melody.js')
  const composeRefactor = await import('../core/compose.js')
  const documentRefactor = await import('../core/document.js')
  const dshSchemaRefactor = await import('../dsh-schema.js')
  const { createHash: createRefactorHash } = await import('node:crypto')
  const { statSync: statRefactorFile } = await import('node:fs')
  const { pitchName: pitchNameRefactor } = await import('../core/midi.js')
  const sha256RefactorFile = (path) => createRefactorHash('sha256').update(readFileSync(path)).digest('hex')
  const refactorConfig = library.readConfig()
  const synthRequests = []
  const captureProviderId = 'refactor-capture'
  const disposeCapture = published.registerSynth({
    id: captureProviderId,
    label: 'Refactor capture provider',
    async synthesize(request) {
      synthRequests.push(JSON.parse(JSON.stringify(request)))
      return { url: 'https://example.test/refactor-capture.mp3', seconds: 500 }
    },
  })
  const createdSongIds = []
  const useCapture = () => library.writeConfig({ synthProvider: captureProviderId })
  const singNotesOf = (request) => request.notes.filter((note) => note.role === 'sing')
  const lastCapture = () => synthRequests[synthRequests.length - 1]
  const makeBeatNote = (midi, start, syllable, dur = 1, extra = {}) => ({
    midi,
    pitch: pitchNameRefactor(midi),
    start,
    dur,
    syllable,
    pinyin: '',
    groupId: `g_${midi}_${start}`,
    ...extra,
  })
  const writeCanvasState = (sessionId, { title, bpm = 90, meter = [4, 4], language = 'zh', notes, breaks = [], tags = [] }) => {
    const state = canvasRefactor.createCanvas({ session: sessionId, title, bpm, language })
    state.meter = [...meter]
    state.notes = notes
    state.breaks = breaks
    state.tags = Array.from({ length: canvasRefactor.canvasLines(state).length }, (_unused, index) => String(tags[index] ?? '主歌'))
    canvasRefactor.writeCanvas(state)
    return state
  }
  const collectSchemaNodes = (node, visit) => {
    if (Array.isArray(node)) {
      node.forEach((child) => collectSchemaNodes(child, visit))
      return
    }
    if (node === null || typeof node !== 'object') return
    visit(node)
    for (const value of Object.values(node)) collectSchemaNodes(value, visit)
  }

  await check('reading an expired fragment deletes its file', () => {
    const sessionId = 'refactor-fragment-expiry'
    const frag = fragmentsRefactor.writeFragment({
      session: sessionId,
      title: '过期片段',
      bpm: 90,
      language: 'zh',
      notes: [makeBeatNote(60, 0, '晚')],
      breaks: [],
      tags: ['主歌'],
    })
    const path = fragmentsRefactor.fragmentPath(frag.id)
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    stored.updatedAt = new Date(Date.now() - fragmentsRefactor.FRAGMENT_TTL_MS - 1000).toISOString()
    writeFileSync(path, JSON.stringify(stored))
    assert.throws(() => fragmentsRefactor.readFragment(frag.id, sessionId), /已过期/)
    assert.equal(existsSync(path), false, 'expired fragment is removed on read')
  })

  await check('library singing: sidecar syllable cache, variant isolation, invalidation and read-only', async () => {
    useCapture()
    const composed = JSON.parse(await run('compose --json', JSON.stringify({
      title: '旁路缓存测试',
      bpm: 100,
      lines: [
        { notes: 'C4:1 D4:1 E4:1', lyrics: '晚 风 轻' },
        { notes: 'F4:1 G4:1', lyrics: '月 亮' },
      ],
    })))
    const id = composed.songId
    createdSongIds.push(id)
    assert.equal(composed.created, true)
    const libJson = join(library.svsHome(), 'library.json')
    const libHash = sha256RefactorFile(libJson)
    await assert.rejects(
      () => byName.svs_sing.execute({ songId: id, language: 'zh' }, { signal: new AbortController().signal }),
      (error) => {
        assert.match(error.message, /缺少已确认的演唱音节/)
        assert.match(error.message, /第 1 行（3 音 \/ 3 发声位）/)
        assert.match(error.message, /第 2 行（2 音 \/ 2 发声位）/)
        return true
      },
    )
    synthRequests.length = 0
    const first = await singAndCollect({
      songId: id,
      range: 'p1..p2',
      language: 'zh',
      syllableLines: [
        { line: 1, syllables: 'wan feng qing' },
        { line: 2, syllables: 'yue liang' },
      ],
    })
    assert.equal(first.status, 'ready')
    assert.equal(first.notes, 5)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'feng', 'qing', 'yue', 'liang'])
    for (const note of lastCapture().notes) assert.equal('pinyin' in note, false, 'singing requests must not leak note.pinyin')
    const sidecar = syllablesRefactor.syllableCachePath(id, undefined)
    assert.equal(existsSync(sidecar), true, 'successful library sing writes the sidecar cache')
    assert.equal(Object.keys(JSON.parse(readFileSync(sidecar, 'utf8')).entries).length, 2)
    assert.equal(sha256RefactorFile(libJson), libHash, 'sidecar cache must not touch library.json')
    synthRequests.length = 0
    const replay = await singAndCollect({ songId: id, language: 'zh' })
    assert.equal(replay.status, 'ready')
    assert.equal(replay.notes, 5)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'feng', 'qing', 'yue', 'liang'])

    // A variant has its own sidecar file; partial range singing caches just its lines.
    library.addVariant(id, { id: 'v1', name: 'variant one', ops: [] })
    await assert.rejects(
      () => byName.svs_sing.execute({ songId: id, variantId: 'v1', language: 'zh' }, { signal: new AbortController().signal }),
      (error) => {
        assert.match(error.message, /缺少已确认的演唱音节/)
        assert.match(error.message, /第 1 行/)
        assert.match(error.message, /第 2 行/)
        return true
      },
    )
    synthRequests.length = 0
    const variantP2 = await singAndCollect({
      songId: id,
      variantId: 'v1',
      range: 'p2',
      language: 'zh',
      syllableLines: [{ line: 2, syllables: 'la la' }],
    })
    assert.equal(variantP2.status, 'ready')
    assert.equal(variantP2.notes, 2)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['la', 'la'])
    const variantSidecar = syllablesRefactor.syllableCachePath(id, 'v1')
    assert.notEqual(variantSidecar, sidecar)
    assert.equal(existsSync(variantSidecar), true)
    assert.equal(Object.keys(JSON.parse(readFileSync(variantSidecar, 'utf8')).entries).length, 1)
    const variantP2Replay = await singAndCollect({ songId: id, variantId: 'v1', range: 'p2', language: 'zh' })
    assert.equal(variantP2Replay.status, 'ready')
    assert.equal(variantP2Replay.notes, 2)
    await assert.rejects(
      () => byName.svs_sing.execute({ songId: id, variantId: 'v1', language: 'zh' }, { signal: new AbortController().signal }),
      (error) => {
        assert.match(error.message, /缺少已确认的演唱音节.*第 1 行/)
        assert.doesNotMatch(error.message, /第 2 行/)
        return true
      },
    )
    const variantP1 = await singAndCollect({
      songId: id,
      variantId: 'v1',
      range: 'p1',
      language: 'zh',
      syllableLines: [{ line: 1, syllables: 'la la la' }],
    })
    assert.equal(variantP1.status, 'ready')
    assert.equal(variantP1.notes, 3)
    synthRequests.length = 0
    const variantAll = await singAndCollect({ songId: id, variantId: 'v1', language: 'zh' })
    assert.equal(variantAll.status, 'ready')
    assert.equal(variantAll.notes, 5)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['la', 'la', 'la', 'la', 'la'])
    const originalReplay = await singAndCollect({ songId: id, language: 'zh' })
    assert.equal(originalReplay.status, 'ready')
    assert.equal(originalReplay.notes, 5)

    // Changing line 1 lyrics invalidates only line 1's fingerprint.
    await run(`lyrics update ${id}`, '# START_UPDATE 1\n新 歌 词\n# END_UPDATE')
    await assert.rejects(
      () => byName.svs_sing.execute({ songId: id, language: 'zh' }, { signal: new AbortController().signal }),
      (error) => {
        assert.match(error.message, /缺少已确认的演唱音节.*第 1 行/)
        assert.doesNotMatch(error.message, /第 2 行/)
        return true
      },
    )
    const updatedLine = await singAndCollect({ songId: id, language: 'zh', syllableLines: [{ line: 1, syllables: 'xin ge ci' }] })
    assert.equal(updatedLine.status, 'ready')
    assert.equal(updatedLine.notes, 5, 'no range: the whole song renders with line 2 reused from cache')
    const afterLyricsUpdate = await singAndCollect({ songId: id, language: 'zh' })
    assert.equal(afterLyricsUpdate.status, 'ready')
    assert.equal(afterLyricsUpdate.notes, 5)

    // Changing one note of line 2 invalidates only line 2's fingerprint.
    library.updateSong(id, (record) => { vocalNotesOf(record.score)[3].midi += 1 })
    await assert.rejects(
      () => byName.svs_sing.execute({ songId: id, language: 'zh' }, { signal: new AbortController().signal }),
      (error) => {
        assert.match(error.message, /缺少已确认的演唱音节.*第 2 行/)
        assert.doesNotMatch(error.message, /第 1 行/)
        return true
      },
    )
    const updatedLine2 = await singAndCollect({ songId: id, language: 'zh', syllableLines: [{ line: 2, syllables: 'yue liang' }] })
    assert.equal(updatedLine2.status, 'ready')
    assert.equal(updatedLine2.notes, 5, 'no range: the whole song renders with line 1 reused from cache')
    const afterNoteUpdate = await singAndCollect({ songId: id, language: 'zh' })
    assert.equal(afterNoteUpdate.status, 'ready')
    assert.equal(afterNoteUpdate.notes, 5)

    // --read-only still allows svs_sing to write its sidecar cache.
    const roComposed = JSON.parse(await run('compose --json', JSON.stringify({
      title: '只读旁路测试',
      bpm: 100,
      lines: [{ notes: 'C4:1 D4:1', lyrics: '晚 风' }],
    })))
    const roId = roComposed.songId
    createdSongIds.push(roId)
    library.writeConfig({ enableMockSynth: true, synthProvider: 'mock' })
    const roLibHash = sha256RefactorFile(libJson)
    const child = spawnSync(
      process.execPath,
      [join(root, 'bin', 'svs.mjs'), '--data-dir', library.svsHome(), 'tool', 'svs_sing', '--read-only'],
      {
        encoding: 'utf8',
        input: JSON.stringify({ songId: roId, language: 'zh', syllableLines: [{ line: 1, syllables: 'wan feng' }] }),
      },
    )
    assert.equal(child.status, 0, child.stderr || child.stdout)
    assert.equal(JSON.parse(child.stdout.trim()).status, 'ready')
    assert.equal(existsSync(syllablesRefactor.syllableCachePath(roId, undefined)), true)
    assert.equal(sha256RefactorFile(libJson), roLibHash, 'read-only sing writes only the sidecar cache')
  })

  await check('multi-language singing: lexical syllables, mixed line language, lyric ops and pinyin hygiene', async () => {
    useCapture()
    const enComposed = JSON.parse(await run('compose --json', JSON.stringify({
      title: '英文直唱测试',
      bpm: 100,
      language: 'en',
      lines: [{ notes: 'C4:1 D4:1 E4:1', lyrics: 'la li lu' }],
    })))
    const enId = enComposed.songId
    createdSongIds.push(enId)
    synthRequests.length = 0
    const enSing = await singAndCollect({ songId: enId })
    assert.equal(enSing.status, 'ready')
    assert.equal(lastCapture().language, 'en')
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['la', 'li', 'lu'])
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['', '', ''])
    for (const note of lastCapture().notes) assert.equal('pinyin' in note, false)

    const mixedComposed = JSON.parse(await run('compose --json', JSON.stringify({
      title: '中英混唱测试',
      bpm: 100,
      lines: [
        { notes: 'C4:1 D4:1', lyrics: '晚 风' },
        { notes: 'E4:1 F4:1 G4:1', lyrics: 'la li lu', language: 'en' },
      ],
    })))
    const mixedId = mixedComposed.songId
    createdSongIds.push(mixedId)
    assert.equal(library.getSong(mixedId).lines[1].lyric, 'la li lu')
    synthRequests.length = 0
    const mixedSing = await singAndCollect({
      songId: mixedId,
      range: 'p1..p2',
      language: 'zh',
      syllableLines: [
        { line: 1, syllables: 'wan feng' },
        { line: 2, syllables: 'la li lu', language: 'en' },
      ],
    })
    assert.equal(mixedSing.status, 'ready')
    assert.equal(mixedSing.notes, 5)
    const mixedNotes = singNotesOf(lastCapture())
    assert.deepEqual(mixedNotes.map((note) => note.syllable), ['wan', 'feng', 'la', 'li', 'lu'])
    assert.deepEqual(mixedNotes.map((note) => note.language ?? ''), ['', '', 'en', 'en', 'en'])
    assert.equal(lastCapture().language, 'zh')
    // Line 2 written as English syllables needs no explicit syllableLines: lexical fallback keeps its stored language.
    synthRequests.length = 0
    const mixedLexical = await singAndCollect({
      songId: mixedId,
      range: 'all',
      language: 'zh',
      syllableLines: [{ line: 1, syllables: 'wan feng' }],
    })
    assert.equal(mixedLexical.status, 'ready')
    assert.equal(mixedLexical.notes, 5)
    const lexicalNotes = singNotesOf(lastCapture())
    assert.deepEqual(lexicalNotes.map((note) => note.syllable), ['wan', 'feng', 'la', 'li', 'lu'])
    assert.deepEqual(lexicalNotes.map((note) => note.language ?? ''), ['', '', 'en', 'en', 'en'])

    // singPayload keeps per-line language overrides instead of flattening them away.
    const syntheticSong = { id: 'synthetic', title: '混唱', bpm: 100, meter: [4, 4], language: 'zh' }
    const syntheticNotes = [
      { midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: '晚', groupId: 'g1', pinyin: 'wan' },
      { midi: 62, pitch: 'D4', start: 1, dur: 1, syllable: '风', groupId: 'g2', pinyin: 'feng' },
      { midi: 64, pitch: 'E4', start: 2, dur: 1, syllable: 'la', groupId: 'g3', pinyin: 'la' },
      { midi: 65, pitch: 'F4', start: 3, dur: 1, syllable: 'li', groupId: 'g4', pinyin: 'li' },
    ]
    const syntheticLines = score.buildLines(syntheticNotes, [2])
    const payload = score.singPayload(syntheticSong, syntheticNotes, syntheticLines, {
      range: 'p1..p2',
      language: 'zh',
      lyrics: [
        { line: 1, syllables: 'wan feng', language: 'zh' },
        { line: 2, syllables: 'la li', language: 'en' },
      ],
    })
    const payloadSing = payload.notes.filter((note) => note.role === 'sing')
    assert.equal('language' in payloadSing[0], false)
    assert.equal(payloadSing[2].language, 'en')
    assert.equal(payloadSing[3].language, 'en')
    for (const note of payload.notes) assert.equal('pinyin' in note, false)

    const enNotes = [
      { midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: 'beau', language: 'en' },
      { midi: 62, pitch: 'D4', start: 1, dur: 1, syllable: 'ti', language: 'en' },
      { midi: 64, pitch: 'E4', start: 2, dur: 1, syllable: '-', language: 'en' },
      { midi: 65, pitch: 'F4', start: 3, dur: 1, syllable: 'ful', language: 'en' },
    ]
    const enLines = score.buildLines(enNotes, [])
    const slotResolved = score.resolveSyllables(enNotes, enLines, {
      range: 'p1', language: 'en', lyrics: [{ line: 1, syllables: 'beau ti ful' }],
    })
    assert.deepEqual(slotResolved.syllables, ['beau', 'ti', '-', 'ful'])
    assert.deepEqual(slotResolved.languages, ['en', 'en', 'en', 'en'])
    const fullResolved = score.resolveSyllables(enNotes, enLines, {
      range: 'p1', language: 'en', lyrics: [{ line: 1, syllables: 'beau ti - ful' }],
    })
    assert.deepEqual(fullResolved.syllables, ['beau', 'ti', '-', 'ful'])
    const zhNotes = [{ midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: '晚', groupId: 'g1' }]
    assert.throws(
      () => score.resolveSyllables(zhNotes, score.buildLines(zhNotes, []), { range: 'p1', language: 'zh', lyrics: [{ line: 1, syllables: '晚' }] }),
      /is "晚"/,
    )

    // setLineLyrics applies the line language, splits English by whitespace and clears stale pinyin on change.
    library.updateSong(mixedId, (record) => {
      const notes = vocalNotesOf(record.score)
      notes[0].pinyin = 'wan'
      notes[2].pinyin = 'la'
      notes[3].pinyin = 'li'
      notes[4].pinyin = 'lu'
    })
    const storedMixed = library.getSong(mixedId)
    const sameText = score.setLineLyrics(storedMixed, 2, 'la li lu')
    assert.deepEqual(sameText.notes.slice(2, 5).map((note) => note.syllable), ['la', 'li', 'lu'])
    assert.deepEqual(sameText.notes.slice(2, 5).map((note) => note.pinyin), ['la', 'li', 'lu'], 'unchanged syllables keep cached pinyin')
    assert.equal(sameText.notes[0].pinyin, 'wan')
    const changedText = score.setLineLyrics(storedMixed, 2, 'do re mi')
    assert.deepEqual(changedText.notes.slice(2, 5).map((note) => note.syllable), ['do', 're', 'mi'])
    assert.deepEqual(changedText.notes.slice(2, 5).map((note) => note.pinyin), ['', '', ''], 'changed syllables clear cached pinyin')
    assert.equal(changedText.lines[1].lyric, 'do re mi')
    const enSummary = score.buildLines([
      { midi: 60, start: 0, dur: 1, syllable: 'la', language: 'en' },
      { midi: 62, start: 1, dur: 1, syllable: '-', language: 'en' },
      { midi: 64, start: 2, dur: 1, syllable: 'li', language: 'en' },
    ], [])
    assert.equal(enSummary[0].lyric, 'la li')

    // applyOps setLyrics/setText split by the non-zh language and clear pinyin on changed slots.
    const lyricOps = score.applyOps(published, storedMixed, [{ kind: 'setLyrics', range: 'p2', text: 'do re mi' }])
    assert.deepEqual(lyricOps.notes.slice(2, 5).map((note) => note.syllable), ['do', 're', 'mi'])
    assert.deepEqual(lyricOps.notes.slice(2, 5).map((note) => note.pinyin), ['', '', ''])
    assert.equal(lyricOps.notes[0].pinyin, 'wan')
    const melismaNotes = [
      { midi: 60, pitch: 'C4', start: 0, dur: 1, syllable: 'la', pinyin: 'x1', groupId: 'g1', language: 'en' },
      { midi: 62, pitch: 'D4', start: 1, dur: 1, syllable: '-', pinyin: 'x2', groupId: 'g1', language: 'en' },
      { midi: 64, pitch: 'E4', start: 2, dur: 1, syllable: 'li', pinyin: 'x3', groupId: 'g2', language: 'en' },
    ]
    const melismaSong = { language: 'en', notes: melismaNotes, lines: score.buildLines(melismaNotes, []) }
    const textOps = score.applyOps(published, melismaSong, [{ kind: 'setText', range: 'p1', text: 'do re' }])
    assert.deepEqual(textOps.notes.map((note) => note.syllable), ['do', '-', 're'])
    assert.equal(textOps.notes[0].pinyin, '')
    assert.equal(textOps.notes[2].pinyin, '')
    assert.equal(textOps.notes[1].syllable, '-')
    // Per-note language beats the song default when lyric ops pick how to split the text.
    const enLineSong = { language: 'zh', notes: melismaNotes, lines: score.buildLines(melismaNotes, []) }
    assert.throws(
      () => score.applyOps(published, enLineSong, [{ kind: 'setLyrics', range: 'p1', text: '晚风月' }]),
      /expected 3 syllable\(s\) for 3 note\(s\), got 1/,
    )
    assert.throws(
      () => score.applyOps(published, enLineSong, [{ kind: 'setText', range: 'p1', text: '晚风' }]),
      /"text" has 1 token/,
    )

    const beatNotes = documentRefactor.beatNotesOfDoc({
      version: 1, name: 'doc', ticksPerBeat: 480, tempo: 100,
      notes: [
        { id: 'n1', start: 0, length: 480, midi: 60, lyric: '晚', pinyin: 'wan', groupId: 'g1' },
        { id: 'n2', start: 480, length: 480, midi: 62, lyric: '风', pinyin: '', groupId: 'g2' },
      ],
    })
    assert.equal(beatNotes[0].pinyin, 'wan')
    assert.equal('pinyin' in beatNotes[1], false)
  })

  await check('canvas singing without reading the score and syllable-only edits', async () => {
    useCapture()
    const lexicalSessionId = 'refactor-canvas-lexical'
    const lexicalSession = { signal: new AbortController().signal, agent: { id: lexicalSessionId } }
    writeCanvasState(lexicalSessionId, {
      title: '英文画布', bpm: 100, language: 'en',
      notes: [makeBeatNote(60, 0, 'la'), makeBeatNote(62, 1, 'li')],
    })
    synthRequests.length = 0
    const lexical = await singAndCollect({ canvas: true }, lexicalSession)
    assert.equal(lexical.status, 'ready')
    assert.equal(lexical.notes, 2)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['la', 'li'])
    assert.equal(lastCapture().language, 'en')

    const zhSessionId = 'refactor-canvas-zh'
    const zhSession = { signal: new AbortController().signal, agent: { id: zhSessionId } }
    writeCanvasState(zhSessionId, {
      title: '中文画布', bpm: 100, language: 'zh',
      notes: [makeBeatNote(60, 0, '晚'), makeBeatNote(62, 1, '风')],
    })
    await assert.rejects(
      () => byName.svs_sing.execute({ canvas: true }, zhSession),
      /缺少已确认的演唱音节.*第 1 行（2 音 \/ 2 发声位）/,
    )
    const edited = await byName.svs_canvas_edit.execute({ syllableLines: [{ line: 1, syllables: 'wan feng' }] }, zhSession)
    assert.match(edited.view, /1→ @0 /)
    const editedState = canvasRefactor.readCanvas(zhSessionId)
    assert.deepEqual(editedState.notes.map((note) => note.syllable), ['晚', '风'], 'syllable edits must not touch written lyrics')
    assert.deepEqual(editedState.notes.map((note) => note.pinyin), ['wan', 'feng'])
    synthRequests.length = 0
    const zhSing = await singAndCollect({ canvas: true }, zhSession)
    assert.equal(zhSing.status, 'ready')
    assert.equal(zhSing.notes, 2)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'feng'])
    const undone = await byName.svs_canvas.execute({ action: 'undo' }, zhSession)
    assert.match(undone.undone, /修改行音节/)
    const restored = canvasRefactor.readCanvas(zhSessionId)
    assert.deepEqual(restored.notes.map((note) => note.pinyin), ['', ''])
    await assert.rejects(
      () => byName.svs_sing.execute({ canvas: true }, zhSession),
      /缺少已确认的演唱音节.*第 1 行/,
    )

    const mixSessionId = 'refactor-canvas-mix'
    const mixSession = { signal: new AbortController().signal, agent: { id: mixSessionId } }
    writeCanvasState(mixSessionId, {
      title: '混合编辑拒绝', bpm: 100, language: 'zh',
      notes: [makeBeatNote(60, 0, '晚')],
    })
    const mixPath = canvasRefactor.canvasPath(mixSessionId)
    const mixBefore = readFileSync(mixPath, 'utf8')
    await assert.rejects(
      () => byName.svs_canvas_edit.execute({
        oldString: '@0 [主歌] | 音: C4:1 | 词: 晚',
        newString: '@0 [主歌] | 音: C4:1 | 词: 风',
        syllableLines: [{ line: 1, syllables: 'wan' }],
      }, mixSession),
      /不能在同一次调用里混用 syllableLines/,
    )
    assert.equal(readFileSync(mixPath, 'utf8'), mixBefore)
    assert.equal(canvasRefactor.readCanvas(mixSessionId).snapshots.length, 0)
  })

  await check('line language persists with confirmed syllables (sidecar, canvas, fragment)', async () => {
    useCapture()
    // Library sidecar: a line confirmed in another language replays zero-arg in that language.
    const langComposed = JSON.parse(await run('compose --json', JSON.stringify({
      title: '混唱缓存持久化测试',
      bpm: 100,
      lines: [
        { notes: 'C4:1 D4:1', lyrics: '晚 风' },
        { notes: 'E4:1 F4:1', lyrics: '月 亮' },
      ],
    })))
    const langId = langComposed.songId
    createdSongIds.push(langId)
    synthRequests.length = 0
    const firstLangSing = await singAndCollect({
      songId: langId,
      range: 'p1..p2',
      syllableLines: [
        { line: 1, syllables: 'wan feng' },
        { line: 2, syllables: 'mwun leung', language: 'en' },
      ],
    })
    assert.equal(firstLangSing.status, 'ready')
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['', '', 'en', 'en'])
    const sidecarEntries = JSON.parse(readFileSync(syllablesRefactor.syllableCachePath(langId, undefined), 'utf8')).entries
    assert.deepEqual(Object.values(sidecarEntries).map((entry) => entry.languages.join(',')).sort(), ['en,en', 'zh,zh'])
    synthRequests.length = 0
    const replayLangSing = await singAndCollect({ songId: langId })
    assert.equal(replayLangSing.status, 'ready')
    assert.equal(replayLangSing.notes, 4)
    const replayNotes = singNotesOf(lastCapture())
    assert.deepEqual(replayNotes.map((note) => note.syllable), ['wan', 'feng', 'mwun', 'leung'])
    assert.deepEqual(replayNotes.map((note) => note.language ?? ''), ['', '', 'en', 'en'], 'the confirmed line language replays without syllableLines[].language')
    assert.equal(lastCapture().language, 'zh')

    // Canvas: svs_sing syllableLines with a language override persist it on the line's notes.
    const langCanvasId = 'refactor-canvas-language'
    const langCanvas = { signal: new AbortController().signal, agent: { id: langCanvasId } }
    writeCanvasState(langCanvasId, {
      title: '画布语言持久化', bpm: 100, language: 'zh',
      notes: [
        makeBeatNote(60, 0, '晚', 1, { pinyin: 'wan' }), makeBeatNote(62, 1, '风', 1, { pinyin: 'feng' }),
        makeBeatNote(64, 2, '月'), makeBeatNote(65, 3, '亮'),
      ],
      breaks: [2],
      tags: ['主歌', '主歌'],
    })
    synthRequests.length = 0
    const canvasLineSing = await singAndCollect({
      canvas: true,
      range: 'p2',
      language: 'zh',
      syllableLines: [{ line: 2, syllables: 'mwun leung', language: 'en' }],
    }, langCanvas)
    assert.equal(canvasLineSing.status, 'ready')
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['en', 'en'])
    assert.deepEqual(canvasRefactor.readCanvas(langCanvasId).notes.map((note) => note.language ?? ''), ['', '', 'en', 'en'])
    synthRequests.length = 0
    const canvasReplay = await singAndCollect({ canvas: true }, langCanvas)
    assert.equal(canvasReplay.status, 'ready')
    assert.equal(canvasReplay.notes, 4)
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'feng', 'mwun', 'leung'])
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['', '', 'en', 'en'])

    // svs_canvas_edit syllableLines: a language equal to the canvas default drops the stored override;
    // a different language persists on the line's notes.
    const cleared = await byName.svs_canvas_edit.execute({ syllableLines: [{ line: 2, syllables: 'yue liang', language: 'zh' }] }, langCanvas)
    assert.match(cleared.view, /2→ /)
    assert.deepEqual(canvasRefactor.readCanvas(langCanvasId).notes.map((note) => note.language ?? ''), ['', '', '', ''])
    synthRequests.length = 0
    const canvasAfterClear = await singAndCollect({ canvas: true }, langCanvas)
    assert.equal(canvasAfterClear.status, 'ready')
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'feng', 'yue', 'liang'])
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['', '', '', ''])
    await byName.svs_canvas_edit.execute({ syllableLines: [{ line: 2, syllables: 'moon leung', language: 'en' }] }, langCanvas)
    assert.deepEqual(canvasRefactor.readCanvas(langCanvasId).notes.map((note) => note.language ?? ''), ['', '', 'en', 'en'])
    synthRequests.length = 0
    const canvasEditSing = await singAndCollect({ canvas: true }, langCanvas)
    assert.equal(canvasEditSing.status, 'ready')
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'feng', 'moon', 'leung'])
    assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['', '', 'en', 'en'])

    // Fragment: a line language override persists on the fragment notes and replays zero-arg.
    const fragLangSessionId = 'refactor-fragment-language'
    const fragLangSession = { signal: new AbortController().signal, agent: { id: fragLangSessionId } }
    const storedLangFragment = fragmentsRefactor.writeFragment({
      session: fragLangSessionId,
      title: '片段语言持久化',
      bpm: 100,
      language: 'zh',
      notes: [makeBeatNote(60, 0, '晚', 1, { pinyin: 'wan' }), makeBeatNote(62, 1, '月'), makeBeatNote(64, 2, '亮')],
      breaks: [1],
      tags: ['主歌', '主歌'],
    })
    synthRequests.length = 0
    const fragLangSing = await singAndCollect({
      fragmentId: storedLangFragment.id,
      range: 'p2',
      syllableLines: [{ line: 2, syllables: 'mwun leung', language: 'en' }],
    }, fragLangSession)
    assert.equal(fragLangSing.status, 'ready')
    assert.deepEqual(fragmentsRefactor.readFragment(storedLangFragment.id, fragLangSessionId).notes.map((note) => note.language ?? ''), ['', 'en', 'en'])
    synthRequests.length = 0
    const fragLangReplay = await singAndCollect({ fragmentId: storedLangFragment.id }, fragLangSession)
    assert.equal(fragLangReplay.status, 'ready')
    assert.equal(fragLangReplay.notes, 3)
    const fragReplayNotes = singNotesOf(lastCapture())
    assert.deepEqual(fragReplayNotes.map((note) => note.syllable), ['wan', 'mwun', 'leung'])
    assert.deepEqual(fragReplayNotes.map((note) => note.language ?? ''), ['', 'en', 'en'])
  })

  await check('svs_melody language: melodies land in their language on canvas and fragments', async () => {
    const prevConfig = library.readConfig()
    const originalFetch = globalThis.fetch
    const melodyFixture = {
      score: {
        ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['啦啦啦'],
        notes: [
          { pitch: 60, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 62, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 64, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 2 },
        ],
      },
      seed: 31,
      meta: { key: 'C', tempo: 90, mood: 'neutral', sections: [{ lineFrom: 0, lineTo: 0, type: 'Verse' }] },
      warnings: [],
    }
    library.writeConfig({ providers: [{ ...prevConfig.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: '' }] })
    globalThis.fetch = async () => Response.json({ type: 'result', melody: melodyFixture })
    try {
      const enFragSessionId = 'refactor-melody-language-fragment'
      const enFragSession = { signal: new AbortController().signal, agent: { id: enFragSessionId } }
      await assert.rejects(
        () => byName.svs_melody.execute(validMelodyArgs({ title: '英文语种', target: 'fragment', lines: undefined, syllableCounts: [3], syllables: ['beau ti ful'], language: 'bad code' }), enFragSession),
        /svs_melody language/,
      )
      useCapture()
      const fragment = await byName.svs_melody.execute({
        title: '英文片段', target: 'fragment', syllableCounts: [3], syllables: ['beau ti ful'], language: 'en', seed: 31,
      }, enFragSession)
      assert.equal(fragment.noteCount, 3)
      assert.equal(fragment.notes, undefined)
      assert.equal(fragmentsRefactor.readFragment(fragment.fragmentId, enFragSessionId).language, 'en')
      synthRequests.length = 0
      const fragmentSing = await singAndCollect({ fragmentId: fragment.fragmentId }, enFragSession)
      assert.equal(fragmentSing.status, 'ready')
      assert.equal(lastCapture().language, 'en')
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['beau', 'ti', 'ful'])

      const enCanvasSessionId = 'refactor-melody-language-canvas'
      const enCanvasSession = { signal: new AbortController().signal, agent: { id: enCanvasSessionId } }
      const created = await byName.svs_melody.execute({
        title: '英文画布', syllableCounts: [3], syllables: ['beau ti ful'], language: 'en', seed: 31,
      }, enCanvasSession)
      assert.equal(created.writtenRange, 'p1')
      assert.equal(canvasRefactor.readCanvas(enCanvasSessionId).language, 'en')
      synthRequests.length = 0
      const canvasSing = await singAndCollect({ canvas: true }, enCanvasSession)
      assert.equal(canvasSing.status, 'ready')
      assert.equal(lastCapture().language, 'en')
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['beau', 'ti', 'ful'])

      // Appending an English section onto a zh canvas tags its notes so zero-arg singing keeps the language.
      const zhCanvasSessionId = 'refactor-melody-language-zhcanvas'
      const zhCanvasSession = { signal: new AbortController().signal, agent: { id: zhCanvasSessionId } }
      writeCanvasState(zhCanvasSessionId, {
        title: '中文画布接英文段', bpm: 90, language: 'zh',
        notes: [makeBeatNote(60, 0, '晚', 1, { pinyin: 'wan' })],
      })
      const appendedEn = await byName.svs_melody.execute({
        title: '中文画布接英文段', syllableCounts: [3], syllables: ['beau ti ful'], language: 'en', seed: 31,
      }, zhCanvasSession)
      assert.equal(appendedEn.writtenRange, 'p2')
      assert.deepEqual(canvasRefactor.readCanvas(zhCanvasSessionId).notes.map((note) => note.language ?? ''), ['', 'en', 'en', 'en'])
      synthRequests.length = 0
      const mixedCanvasSing = await singAndCollect({ canvas: true }, zhCanvasSession)
      assert.equal(mixedCanvasSing.status, 'ready')
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['wan', 'beau', 'ti', 'ful'])
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.language ?? ''), ['', 'en', 'en', 'en'])
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prevConfig.providers, synthProvider: prevConfig.synthProvider })
    }
  })

  await check('svs_sing notes mode: direct notes and syllables, strict errors, no canvas writes', async () => {
    const recorded = composeRefactor.buildInlineScore({
      notes: 'C4:1 D4:0.5 R:0.5 E4:1\nG4:1',
      syllables: 'do re mi sol',
      bpm: 120,
      meter: '4/4',
    })
    assert.deepEqual(recorded.notes.map((note) => [note.midi, note.start, note.dur, note.syllable]), [
      [60, 0, 1, 'do'],
      [62, 1, 0.5, 're'],
      [64, 2, 1, 'mi'],
      [67, 3, 1, 'sol'],
    ])
    assert.deepEqual(recorded.lines.map((line) => [line.first, line.last, line.lyric]), [[0, 2, 'doremi'], [3, 3, 'sol']])
    assert.equal(recorded.notes[0].groupId, 'g1')
    const melisma = composeRefactor.buildInlineScore({ notes: 'C4:1 D4:1', syllables: 'do -' })
    assert.equal(melisma.notes[1].groupId, melisma.notes[0].groupId)
    assert.equal(melisma.notes[1].syllable, '-')
    const restTokens = composeRefactor.buildInlineScore({ notes: 'C4:1 D4:1 E4:1', syllables: 'do SP AP' })
    assert.deepEqual(restTokens.notes.map((note) => note.syllable), ['do', 'SP', 'AP'])
    assert.throws(() => composeRefactor.buildInlineScore({ notes: 'C4:1 D4:1', syllables: 'do re mi' }), /notes 有 2 个音符.*3 个 token/)
    assert.throws(() => composeRefactor.buildInlineScore({ notes: 'C4:1 D4:1', syllables: '晚 re' }), /汉字/)
    assert.throws(() => composeRefactor.buildInlineScore({ notes: 'C4:1 D4:1', syllables: '- re' }), /第一个 token 不能是拖音/)
    assert.throws(() => composeRefactor.buildInlineScore({ notes: 'R:1', syllables: 'do' }), /没有音符/)
    assert.throws(() => composeRefactor.buildInlineScore({ notes: 'C4:1', syllables: 'do', bpm: 20 }), /bpm/)
    assert.equal(composeRefactor.buildInlineScore({ notes: 'C4:1', syllables: 'do', language: '' }).song.language, 'zh')
    assert.equal(composeRefactor.buildInlineScore({ notes: 'C4:1', syllables: 'do', language: ' en ' }).song.language, 'en')

    const previous = library.readConfig().synthProvider
    library.writeConfig({ synthProvider: 'mock' })
    const inlineSessionId = 'refactor-inline-canvas'
    const inlineSession = { signal: new AbortController().signal, agent: { id: inlineSessionId } }
    writeCanvasState(inlineSessionId, {
      title: '不动的画布', bpm: 90, language: 'zh',
      notes: [makeBeatNote(60, 0, '晚')],
    })
    const inlinePath = canvasRefactor.canvasPath(inlineSessionId)
    const beforeContent = readFileSync(inlinePath, 'utf8')
    const beforeMtime = statRefactorFile(inlinePath).mtimeMs
    try {
      const value = await singAndCollect({ notes: 'C4:1 D4:0.5 R:0.5 E4:1', syllables: 'do re mi', bpm: 120 }, inlineSession)
      assert.equal(value.status, 'ready')
      assert.equal(value.notes, 3)
      assert.equal(value.rests, 1)
      assert.equal(value.seconds, 2.1)
      const blankLang = await singAndCollect({ notes: 'C4:1', syllables: 'do', language: '' }, inlineSession)
      assert.equal(blankLang.status, 'ready')
      assert.equal(readFileSync(inlinePath, 'utf8'), beforeContent, 'notes mode must not touch the canvas file')
      assert.equal(statRefactorFile(inlinePath).mtimeMs, beforeMtime)
      await assert.rejects(
        () => byName.svs_sing.execute({ notes: 'C4:1 D4:1', syllables: 'do re mi' }, inlineSession),
        /notes 有 2 个音符.*3 个 token/,
      )
      await assert.rejects(
        () => byName.svs_sing.execute({ notes: 'C4:1 D4:1' }, inlineSession),
        /需要 syllables/,
      )
      await assert.rejects(
        () => byName.svs_sing.execute({ songId: song.id, notes: 'C4:1', syllables: 'do' }, inlineSession),
        /四种来源只能选一个/,
      )
      await assert.rejects(
        () => byName.svs_sing.execute({ canvas: true, notes: 'C4:1', syllables: 'do' }, inlineSession),
        /四种来源只能选一个/,
      )
      await assert.rejects(
        () => byName.svs_sing.execute({ fragmentId: 'fr_abcdef0123', notes: 'C4:1', syllables: 'do' }, inlineSession),
        /四种来源只能选一个/,
      )
      await assert.rejects(
        () => byName.svs_sing.execute({ songId: song.id, syllables: 'do' }, inlineSession),
        /syllables 字符串仅用于 notes/,
      )
      await assert.rejects(
        () => byName.svs_sing.execute({ notes: 'C4:1', syllables: 'do', bpm: 120, syllableLines: [{ line: 1, syllables: 'do' }] }, inlineSession),
        /不接受 syllableLines/,
      )
    } finally {
      library.writeConfig({ synthProvider: previous })
    }
  })

  await check('svs_melody input validation: exclusive lines/syllableCounts and syllables alignment', () => {
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ syllableCounts: [2] })), /只能二选一/)
    assert.throws(() => melodyRefactor.prepareMelodyInput({ title: 'T' }), /需要 lines/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ lines: undefined, syllableCounts: [] })), /非空数组/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ lines: undefined, syllableCounts: [0] })), /syllableCounts 第 1 项/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ lines: undefined, syllableCounts: [128] })), /syllableCounts 第 1 项/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ lines: undefined, syllableCounts: [2.5] })), /syllableCounts 第 1 项/)
    assert.throws(() => melodyRefactor.prepareMelodyInput({ title: 'T', lines: ['晚风'] }), /必须同时提供 syllables.*本次未调用旋律服务/)
    assert.throws(() => melodyRefactor.prepareMelodyInput({ title: 'T', syllableCounts: [2] }), /必须同时提供 syllables/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ syllables: ['wan -'] })), /不能是 "-".*本次未调用旋律服务/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ syllables: ['晚 feng'] })), /是汉字.*本次未调用旋律服务/)
    const proxy = melodyRefactor.prepareMelodyInput({ title: 'T', syllableCounts: [4, 5], syllables: ['a b c d', 'e f g h i'] })
    assert.deepEqual(proxy.lines, ['啦啦啦啦', '啦啦啦啦啦'])
    assert.deepEqual(proxy.syllables, ['a b c d', 'e f g h i'])
    assert.equal(proxy.lyricProxy, true)
    assert.equal(melodyRefactor.prepareMelodyInput({ title: 'T', lines: ['晚风'], syllables: ['wan feng'], melody: 'ignored' }).request.melody, undefined, 'melody service ID is no longer accepted')
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ syllables: ['a', 'b'] })), /等长/)
    assert.throws(() => melodyRefactor.prepareMelodyInput(validMelodyArgs({ syllables: ['  '] })), /第 1 行必须是非空/)
    const failingScore = {
      score: {
        ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['云开风'],
        notes: [
          { pitch: 60, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 62, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 64, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 2 },
        ],
      },
      seed: 1, meta: { key: 'C', tempo: 90, mood: 'neutral', sections: [] }, warnings: [],
    }
    const request = { lines: ['云开风'], seed: 1 }
    assert.throws(
      () => melodyRefactor.buildMelodyPart({ title: 'T', request, result: failingScore, syllables: ['too'] }),
      /syllables 第 1 行需要 3 个音节.*实给 1 个.*云开风/,
    )
    assert.throws(
      () => melodyRefactor.buildMelodyPart({ title: 'T', request, result: failingScore, syllables: ['- a b'] }),
      /不能是 "-"/,
    )
    assert.throws(
      () => melodyRefactor.buildMelodyPart({ title: 'T', request, result: failingScore, syllables: ['云 a b'] }),
      /是汉字/,
    )
    const okPart = melodyRefactor.buildMelodyPart({ title: 'T', request, result: failingScore, syllables: ['yun kai feng'] })
    assert.deepEqual(okPart.notes.map((note) => note.pinyin), ['yun', 'kai', 'feng'])
    assert.deepEqual(okPart.notes.map((note) => note.syllable), ['云', '开', '风'])
    assert.deepEqual(okPart.syllableLineCounts, [3])
    assert.equal(okPart.lyricProxy, false)
  })

  await check('melody fragment: summary-only return, stored fragment source editing, fragment singing and canvas apply', async () => {
    const prevConfig = library.readConfig()
    const originalFetch = globalThis.fetch
    let captured = null
    const fragmentMelody = {
      score: {
        ppq: 480, meter: '4/4', tempo: 92, key: 'C', sentences: ['云开风', '山水'],
        notes: [
          { pitch: 60, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 62, startTick: 480, durationTicks: 240, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 64, startTick: 720, durationTicks: 240, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 65, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 2 },
          { pitch: 67, startTick: 1440, durationTicks: 480, sentenceIndex: 1, syllableIndex: 0 },
          { pitch: 69, startTick: 1920, durationTicks: 480, sentenceIndex: 1, syllableIndex: 1 },
        ],
      },
      seed: 11,
      meta: { key: 'C', tempo: 92, mood: 'positive', sections: [{ lineFrom: 0, lineTo: 1, type: 'Verse' }] },
      warnings: [],
    }
    library.writeConfig({ providers: [{ ...prevConfig.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: '' }] })
    globalThis.fetch = async (url, init) => {
      captured = { url: String(url), body: init?.body ? JSON.parse(init.body) : undefined }
      return Response.json({ type: 'result', melody: fragmentMelody })
    }
    const fragSessionId = 'refactor-fragment'
    const fragSession = { signal: new AbortController().signal, agent: { id: fragSessionId } }
    const otherSession = { signal: new AbortController().signal, agent: { id: 'refactor-fragment-other' } }
    try {
      assert.equal(canvasRefactor.readCanvas(fragSessionId), null)
      const fragment = await byName.svs_melody.execute({
        title: '片段测试',
        target: 'fragment',
        lines: ['云开风', '山水'],
        syllables: ['yun kai feng', 'shan shui'],
        intent: { section: 'verse', mood: 'positive', key: 'C' },
        seed: 11,
      }, fragSession)
      assert.equal(fragment.target, 'fragment')
      assert.match(fragment.fragmentId, /^fr_[0-9a-z]{10}$/)
      assert.equal(fragment.lineCount, 2)
      assert.equal(fragment.noteCount, 6)
      assert.deepEqual(fragment.meter, [4, 4])
      assert.equal(fragment.bpm, 92)
      assert.equal(fragment.lyricProxy, false)
      assert.equal(fragment.intent, undefined)
      assert.equal(fragment.notes, undefined)
      assert.equal(fragment.source, undefined)
      const storedFragmentRaw = fragmentsRefactor.readFragment(fragment.fragmentId, fragSessionId)
      assert.deepEqual(storedFragmentRaw.breaks, [4])
      assert.deepEqual(storedFragmentRaw.tags, ['主歌', '主歌'])
      assert.equal(storedFragmentRaw.notes[0].start, 0)
      assert.equal(storedFragmentRaw.notes[1].syllable, '-')
      assert.deepEqual(storedFragmentRaw.notes.map((note) => note.pinyin), ['yun', '-', 'kai', 'feng', 'shan', 'shui'])
      assert.equal(storedFragmentRaw.notes[1].groupId, storedFragmentRaw.notes[0].groupId)
      assert.notEqual(storedFragmentRaw.notes[2].groupId, storedFragmentRaw.notes[0].groupId)
      assert.equal(canvasRefactor.readCanvas(fragSessionId), null, 'fragment target must not create or touch the canvas')
      const renderedText = byName.svs_melody.output.render({}, fragment)[0].text
      assert.match(renderedText, new RegExp(fragment.fragmentId))
      assert.ok(renderedText.includes(fragment.pitchRange))
      assert.doesNotMatch(renderedText, /词:|"notes"|1→/)
      assert.match(captured.url, /\/v1\/melody\/generate$/)
      assert.deepEqual(captured.body.lyrics.lines, ['云开风', '山水'])
      await assert.rejects(
        () => byName.svs_melody.execute(validMelodyArgs({ title: '片段测试', target: 'fragment', range: 'p1' }), fragSession),
        /range 仅用于 target: "canvas"/,
      )
      useCapture()
      synthRequests.length = 0
      const firstFragmentSing = await singAndCollect({
        fragmentId: fragment.fragmentId,
        range: 'p1..p2',
        language: 'zh',
      }, fragSession)
      assert.equal(firstFragmentSing.status, 'ready')
      assert.equal(firstFragmentSing.notes, 6)
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['yun', '-', 'kai', 'feng', 'shan', 'shui'])
      const storedFragment = fragmentsRefactor.readFragment(fragment.fragmentId, fragSessionId)
      assert.deepEqual(storedFragment.notes.map((note) => note.pinyin), ['yun', '-', 'kai', 'feng', 'shan', 'shui'])
      synthRequests.length = 0
      const replayFragment = await singAndCollect({ fragmentId: fragment.fragmentId, language: 'zh' }, fragSession)
      assert.equal(replayFragment.status, 'ready')
      assert.equal(replayFragment.notes, 6)
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['yun', '-', 'kai', 'feng', 'shan', 'shui'])
      await assert.rejects(
        () => byName.svs_sing.execute({ fragmentId: fragment.fragmentId, language: 'zh' }, otherSession),
        /不属于当前会话/,
      )
      await assert.rejects(
        () => byName.svs_canvas.execute({ action: 'apply' }, fragSession),
        /apply 需要 fragmentId/,
      )
      await assert.rejects(
        () => byName.svs_canvas.execute({ action: 'apply', fragmentId: fragment.fragmentId }, otherSession),
        /不属于当前会话/,
      )
      await byName.svs_canvas.execute({ action: 'clear', title: '片段落画' }, fragSession)
      const applied = await byName.svs_canvas.execute({ action: 'apply', fragmentId: fragment.fragmentId }, fragSession)
      assert.equal(applied.action, 'apply')
      assert.equal(applied.range, 'p1..p2')
      assert.equal(applied.lines, 2)
      assert.equal(applied.notes, 6)
      assert.match(applied.view, /1→ @0 \[主歌\] \| 音: C4:1 D4:0\.5 E4:0\.5 F4:1 \| 词: 云 - 开 风/)
      assert.match(applied.hint, /未入库/)
      const placed = canvasRefactor.readCanvas(fragSessionId)
      assert.deepEqual(
        placed.notes.map((note) => [note.midi, note.start, note.dur, note.syllable, note.pinyin]),
        storedFragment.notes.map((note) => [note.midi, note.start, note.dur, note.syllable, note.pinyin]),
      )
      const sourceLine2 = applied.view.split('\n').find((row) => row.startsWith('2→ ')).replace(/^2→ /, '')
      const editedFromSource = await byName.svs_canvas_edit.execute({
        oldString: sourceLine2,
        newString: '@3 [主歌] | 音: G4:1 A4:1 | 词: 江 湖',
      }, fragSession)
      assert.match(editedFromSource.view, /2→ @3 \[主歌\] \| 音: G4:1 A4:1 \| 词: 江 湖/)
      const afterSourceEdit = canvasRefactor.readCanvas(fragSessionId)
      assert.deepEqual(afterSourceEdit.notes.slice(4).map((note) => note.syllable), ['江', '湖'])
      assert.deepEqual(afterSourceEdit.notes.slice(4).map((note) => note.pinyin), ['', ''])
      assert.deepEqual(afterSourceEdit.notes.slice(0, 4).map((note) => note.pinyin), ['yun', '-', 'kai', 'feng'])
      const undoEdit = await byName.svs_canvas.execute({ action: 'undo' }, fragSession)
      assert.match(undoEdit.undone, /画布编辑/)
      assert.equal(canvasRefactor.readCanvas(fragSessionId).notes.length, 6)
      const undoApply = await byName.svs_canvas.execute({ action: 'undo' }, fragSession)
      assert.match(undoApply.undone, /生成追加/)
      assert.equal(canvasRefactor.readCanvas(fragSessionId).notes.length, 0)
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prevConfig.providers, synthProvider: prevConfig.synthProvider })
    }
  })

  await check('svs_melody range replace generates independently and can be undone', async () => {
    const prevConfig = library.readConfig()
    const originalFetch = globalThis.fetch
    const melodyCalls = []
    const replaceMelody = {
      score: {
        ppq: 480, meter: '4/4', tempo: 90, key: 'Am', sentences: ['新曲'],
        notes: [
          { pitch: 72, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 74, startTick: 480, durationTicks: 480, sentenceIndex: 0, syllableIndex: 1 },
        ],
      },
      seed: 22,
      meta: { key: 'Am', tempo: 90, mood: 'positive', sections: [{ lineFrom: 0, lineTo: 0, type: 'Bridge' }] },
      warnings: [],
    }
    library.writeConfig({ providers: [{ ...prevConfig.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: '' }] })
    globalThis.fetch = async (url, init) => {
      melodyCalls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : undefined })
      return Response.json({ type: 'result', melody: replaceMelody })
    }
    try {
      const sessionId = 'melody-range-replace'
      const session = { signal: new AbortController().signal, agent: { id: sessionId } }
      writeCanvasState(sessionId, {
        title: '替换测试', bpm: 90, meter: [4, 4], language: 'zh',
        notes: [
          makeBeatNote(60, 0, '云'), makeBeatNote(62, 1, '开'),
          makeBeatNote(64, 4, '山'), makeBeatNote(65, 5, '水'),
          makeBeatNote(67, 8, '风'), makeBeatNote(69, 9, '起'),
        ],
        breaks: [2, 4],
        tags: ['主歌', '主歌', '副歌'],
      })
      const before = canvasRefactor.readCanvas(sessionId).notes.map((note) => [note.midi, note.start, note.dur, note.syllable])
      const replaced = await byName.svs_melody.execute({
        title: '替换测试', lines: ['新曲'], syllables: ['xin qu'], intent: { section: 'bridge', mood: 'positive' }, seed: 22, range: 'p2',
      }, session)
      const call = melodyCalls.at(-1)
      assert.equal(call.url, 'https://melody.example.test/v1/melody/generate')
      assert.equal(call.body.prefix, undefined)
      assert.deepEqual(call.body.lyrics, { lines: ['新曲'] })
      assert.deepEqual(call.body.intent, { section: 'bridge', mood: 'positive' })
      assert.equal(call.body.seed, 22)
      assert.equal(replaced.writtenRange, 'p2')
      assert.equal(replaced.lineCount, 3)
      assert.equal(replaced.noteCount, 6)
      assert.equal(replaced.section, 'bridge')
      assert.doesNotMatch(replaced.hint, /续写/)
      const afterReplace = canvasRefactor.readCanvas(sessionId)
      assert.deepEqual(afterReplace.notes.map((note) => note.midi), [60, 62, 72, 74, 67, 69])
      assert.deepEqual(afterReplace.tags, ['主歌', '桥段', '副歌'])
      const linesAfterReplace = canvasRefactor.canvasLines(afterReplace)
      assert.deepEqual(linesAfterReplace.map((line) => line.notes), [2, 2, 2])
      for (let i = 0; i + 1 < linesAfterReplace.length; i++) {
        const currentLine = linesAfterReplace[i]
        const nextLine = linesAfterReplace[i + 1]
        const end = afterReplace.notes[currentLine.last].start + afterReplace.notes[currentLine.last].dur
        assert.ok(end <= afterReplace.notes[nextLine.first].start + 1e-9, 'lines must not overlap after replacement')
      }
      const undoneReplace = await byName.svs_canvas.execute({ action: 'undo' }, session)
      assert.match(undoneReplace.undone, /生成替换 p2/)
      const restoredReplace = canvasRefactor.readCanvas(sessionId)
      assert.deepEqual(restoredReplace.notes.map((note) => [note.midi, note.start, note.dur, note.syllable]), before)
      assert.deepEqual(restoredReplace.tags, ['主歌', '主歌', '副歌'])
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prevConfig.providers, synthProvider: prevConfig.synthProvider })
    }
  })
  
  await check('svs_melody syllableCounts placeholder, syllables mapping and summary-only canvas receipt', async () => {
    const prevConfig = library.readConfig()
    const originalFetch = globalThis.fetch
    let captured = null
    const proxyMelody = {
      score: {
        ppq: 480, meter: '4/4', tempo: 88, key: 'C', sentences: ['啦啦啦啦', '啦啦啦啦啦'],
        notes: [
          { pitch: 60, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 62, startTick: 480, durationTicks: 240, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 64, startTick: 720, durationTicks: 240, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 65, startTick: 960, durationTicks: 480, sentenceIndex: 0, syllableIndex: 2 },
          { pitch: 67, startTick: 1440, durationTicks: 480, sentenceIndex: 0, syllableIndex: 3 },
          { pitch: 69, startTick: 2400, durationTicks: 480, sentenceIndex: 1, syllableIndex: 0 },
          { pitch: 71, startTick: 2880, durationTicks: 480, sentenceIndex: 1, syllableIndex: 1 },
          { pitch: 72, startTick: 3360, durationTicks: 480, sentenceIndex: 1, syllableIndex: 2 },
          { pitch: 74, startTick: 3840, durationTicks: 480, sentenceIndex: 1, syllableIndex: 3 },
          { pitch: 76, startTick: 4320, durationTicks: 480, sentenceIndex: 1, syllableIndex: 4 },
        ],
      },
      seed: 41,
      meta: { key: 'C', tempo: 88, mood: 'positive', sections: [{ lineFrom: 0, lineTo: 1, type: 'Chorus' }] },
      warnings: [],
    }
    library.writeConfig({ providers: [{ ...prevConfig.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: '' }] })
    globalThis.fetch = async (url, init) => {
      captured = { url: String(url), body: init?.body ? JSON.parse(init.body) : undefined }
      return Response.json({ type: 'result', melody: proxyMelody })
    }
    const sessionId = 'refactor-syllable-counts'
    const session = { signal: new AbortController().signal, agent: { id: sessionId } }
    try {
      const result = await byName.svs_melody.execute({
        title: '无词旋律',
        syllableCounts: [4, 5],
        syllables: ['beau ti ful love', 'la la la la la'],
        intent: { section: 'chorus', mood: 'positive' },
        seed: 41,
      }, session)
      assert.match(captured.url, /\/v1\/melody\/generate$/)
      assert.deepEqual(captured.body.lyrics.lines, ['啦啦啦啦', '啦啦啦啦啦'])
      assert.equal(result.target, 'canvas')
      assert.equal(result.lyricProxy, true)
      assert.equal(result.writtenRange, 'p1..p2')
      assert.equal(result.lineCount, 2)
      assert.equal(result.noteCount, 10)
      assert.equal(result.view, undefined)
      assert.equal(result.writtenNoteCount, 10)
      assert.match(result.pitchRange, /\(\d+–\d+\)/)
      const text = byName.svs_melody.output.render({}, result)[0].text
      assert.match(text, /画布《无词旋律》/)
      assert.doesNotMatch(text, /"view"|谱面|1→ @0|词:/)
      const state = canvasRefactor.readCanvas(sessionId)
      assert.deepEqual(state.notes.slice(0, 5).map((note) => note.syllable), ['啦', '啦', '-', '啦', '啦'])
      assert.deepEqual(state.notes.slice(0, 5).map((note) => note.pinyin), ['beau', 'ti', '-', 'ful', 'love'])
      assert.equal(state.notes[1].groupId, state.notes[2].groupId)
      assert.deepEqual(state.notes.slice(5).map((note) => note.syllable), ['啦', '啦', '啦', '啦', '啦'])
      assert.deepEqual(state.notes.slice(5).map((note) => note.pinyin), ['la', 'la', 'la', 'la', 'la'])
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prevConfig.providers, synthProvider: prevConfig.synthProvider })
    }
  })

  await check('svs_melody converts syllables to phoneme specs on canvas while keeping pinyin zero-arg singing', async () => {
    const fs = await import('node:fs')
    const lexiconMod = await import('../core/lexicon.js')
    const docMod = await import('../core/document.js')
    const prevConfig = library.readConfig()
    const originalFetch = globalThis.fetch
    const sessionId = 'melody-phoneme-attach'
    const ctx = { signal: new AbortController().signal, agent: { id: sessionId } }
    const cachePath = lexiconMod.lexiconCachePath('https://melody.example.test', 'test-singer', 'zh')
    const hadCache = fs.existsSync(cachePath)
    const melodyBodies = []
    let totalFetches = 0
    const melodyFixture = {
      score: {
        ppq: 480, meter: '4/4', tempo: 90, key: 'C', sentences: ['云开', '山水'],
        notes: [
          { pitch: 60, startTick: 0, durationTicks: 480, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 62, startTick: 480, durationTicks: 240, sentenceIndex: 0, syllableIndex: 0 },
          { pitch: 64, startTick: 720, durationTicks: 240, sentenceIndex: 0, syllableIndex: 1 },
          { pitch: 65, startTick: 960, durationTicks: 480, sentenceIndex: 1, syllableIndex: 0 },
          { pitch: 67, startTick: 1440, durationTicks: 480, sentenceIndex: 1, syllableIndex: 1 },
        ],
      },
      seed: 55, meta: { key: 'C', tempo: 90, mood: 'neutral', sections: [{ lineFrom: 0, lineTo: 1, type: 'Verse' }] }, warnings: [],
    }
    library.writeConfig({
      providers: [{ ...prevConfig.providers[0], baseUrl: 'https://melody.example.test/', token: 'melody-token', singer: 'test-singer' }],
    })
    globalThis.fetch = async (url, init) => {
      totalFetches += 1
      const endpoint = String(url)
      if (endpoint.includes('/lexicon/')) {
        return Response.json({
          table: {
            yun: ['zh/y', 'zh/un'],
            kai: ['zh/k', 'zh/ai'],
            la: ['zh/l', 'zh/a'],
            lv: ['zh/l', 'zh/v'],
          },
        })
      }
      melodyBodies.push(JSON.parse(init.body))
      return Response.json({ type: 'result', melody: melodyFixture })
    }
    let savedId = ''
    try {
      // Unit checks for local syllable → phoneme table lookup.
      assert.deepEqual(lexiconMod.syllablePhonemeTokens({ lv: ['zh/l', 'zh/v'] }, 'lü', 'zh'), ['zh/l', 'zh/v'])
      assert.deepEqual(lexiconMod.syllablePhonemeTokens({ lv: ['zh/l', 'zh/v'] }, 'lv', 'zh'), ['zh/l', 'zh/v'])
      assert.deepEqual(lexiconMod.syllablePhonemeTokens({}, 'sp', 'zh'), ['SP'])
      assert.deepEqual(lexiconMod.syllablePhonemeTokens({}, 'AP', 'zh'), ['AP'])
      assert.equal(lexiconMod.syllablePhonemeTokens({}, 'notaword', 'zh'), null)
      assert.equal(lexiconMod.syllablePhonemeTokens({ ti: ['zh/t', 'zh/i'], an: ['zh/an'] }, 'tian', 'zh'), null)

      // Missing syllables fails locally before any network call.
      await assert.rejects(
        () => byName.svs_melody.execute({ title: '无音节', lines: ['云开'] }, ctx),
        /必须同时提供 syllables/,
      )
      assert.equal(totalFetches, 0, 'missing syllables must be rejected before melody or lexicon requests')

      const created = await byName.svs_melody.execute({
        title: '音素测试', lines: ['云开', '山水'],
        syllables: ['yun kai', 'la missingword'], seed: 55,
      }, ctx)
      assert.equal(created.writtenRange, 'p1..p2')
      assert.equal(melodyBodies.length, 1)
      assert.deepEqual(melodyBodies[0].lyrics.lines, ['云开', '山水'], 'lyric lines go to melody API')
      assert.equal(melodyBodies[0].syllables, undefined, 'syllables are never sent to melody API')
      assert.match(created.warning, /1 个发声位的音节未在 zh 声库词典中命中/)
      assert.match(created.hint, /已写入 3 组显式音素序列/)
      assert.match(created.hint, /无需 syllableLines/)

      const state = canvasRefactor.readCanvas(sessionId)
      assert.deepEqual(state.notes.map((note) => note.syllable), ['云', '-', '开', '山', '水'])
      assert.deepEqual(state.notes.map((note) => note.pinyin), ['yun', '-', 'kai', 'la', 'missingword'])
      const studioNotes = docMod.docNotes(state.score)
      assert.deepEqual(studioNotes[0].syllable.phonemes, ['zh/y', 'zh/un'])
      assert.equal(studioNotes[0].syllable.language, 'zh')
      assert.equal(studioNotes[1].syllable, undefined, 'melisma tail carries no syllable spec')
      assert.equal(studioNotes[1].lyric, '-', 'melisma tail lyric stays "-" for canvas view')
      assert.equal(studioNotes[1].pinyin, '-', 'melisma tail pinyin stays "-" for sing cache')
      assert.deepEqual(studioNotes[2].syllable.phonemes, ['zh/k', 'zh/ai'])
      assert.deepEqual(studioNotes[3].syllable.phonemes, ['zh/l', 'zh/a'])
      assert.equal(studioNotes[4].syllable, undefined, 'dictionary miss leaves no explicit phoneme spec')
      assert.equal(studioNotes[4].pinyin, 'missingword', 'dictionary miss still caches pinyin for singing')

      // Zero-arg canvas singing uses the cached pinyin syllables, not phoneme tokens.
      useCapture()
      synthRequests.length = 0
      const sung = await singAndCollect({ canvas: true }, ctx)
      assert.equal(sung.status, 'ready')
      assert.deepEqual(singNotesOf(lastCapture()).map((note) => note.syllable), ['yun', '-', 'kai', 'la', 'missingword'])
      assert.equal(lastCapture().phonemeState, undefined, 'svs_sing does not send a phoneme state timeline')

      // Explicit canvas save into the library preserves the StudioNote phoneme specs.
      const saved = await byName.svs_canvas.execute({ action: 'save' }, ctx)
      savedId = saved.savedSongId
      const savedSong = library.getSong(savedId)
      const savedStudioNotes = docMod.docNotes(savedSong.score)
      assert.deepEqual(savedStudioNotes[0].syllable.phonemes, ['zh/y', 'zh/un'])
      assert.deepEqual(savedStudioNotes[2].syllable.phonemes, ['zh/k', 'zh/ai'])
    } finally {
      globalThis.fetch = originalFetch
      library.writeConfig({ providers: prevConfig.providers, synthProvider: prevConfig.synthProvider })
      if (savedId) library.removeSong(savedId)
      if (!hadCache) fs.rmSync(cachePath, { force: true })
    }
  })

  await check('tool schemas convert through dsh-schema and keep output property types consistent', async () => {
    const { createTools } = await import('../core/tools.js')
    const rawTools = createTools({ service: published, jobs: {} })
    const rawByName = Object.fromEntries(rawTools.map((tool) => [tool.name, tool]))
    assert.deepEqual(Object.keys(rawByName).sort(), ['svs', 'svs_canvas', 'svs_canvas_edit', 'svs_canvas_read', 'svs_melody', 'svs_sing'])
    const melodyRaw = rawByName.svs_melody
    assert.deepEqual(melodyRaw.parameters.required, ['title', 'syllables'])
    assert.equal(dshSchemaRefactor.toDshParameters(melodyRaw.parameters).syllables.required, true)
    assert.equal(melodyRaw.parameters.additionalProperties, false)
    assert.equal(melodyRaw.parameters.properties.target.enum.join(','), 'canvas,fragment')
    assert.equal(melodyRaw.output.properties.pitchRange.type, 'string')
    assert.equal(melodyRaw.output.properties.writtenRange.type, 'string')
    assert.equal(melodyRaw.output.properties.view, undefined)
    assert.equal(melodyRaw.output.properties.notes, undefined)
    assert.equal(melodyRaw.output.properties.source, undefined)
    for (const tool of rawTools) {
      const params = dshSchemaRefactor.toDshParameters(tool.parameters)
      const converted = dshSchemaRefactor.toDshSchema(tool.output)
      assert.equal(typeof params, 'object')
      collectSchemaNodes(converted, (node) => {
        assert.equal(Array.isArray(node.required), false, `${tool.name} converted output still has a required array`)
        if (node.type === 'object') {
          assert.equal(typeof node.additionalProperties, 'boolean', `${tool.name} output object node lacks explicit additionalProperties`)
        }
      })
      collectSchemaNodes(params, (node) => {
        assert.equal(Array.isArray(node.required), false, `${tool.name} converted parameters still have a required array`)
        if (node.type === 'object') {
          assert.equal(typeof node.additionalProperties, 'boolean', `${tool.name} parameter object node lacks explicit additionalProperties`)
        }
      })
      const checkTypes = (schema, where) => {
        const seen = new Map()
        collectSchemaNodes(schema, (node) => {
          if (Array.isArray(node.oneOf)) return
          if (node.properties === undefined || typeof node.properties !== 'object') return
          for (const [name, property] of Object.entries(node.properties)) {
            if (property === null || typeof property !== 'object') continue
            const kind = property.type ?? (Array.isArray(property.oneOf) ? 'oneOf' : undefined)
            if (kind === undefined) continue
            if (seen.has(name)) assert.equal(seen.get(name), kind, `${where}.${name} has conflicting types`)
            else seen.set(name, kind)
          }
        })
      }
      checkTypes(tool.output, `${tool.name}.output`)
      checkTypes(converted, `${tool.name}.output(dsh)`)
    }
    const convertedParams = dshSchemaRefactor.toDshParameters(melodyRaw.parameters)
    assert.equal(convertedParams.title.required, true)
    assert.notEqual(convertedParams.target?.required, true)
    const convertedOutput = dshSchemaRefactor.toDshSchema(melodyRaw.output)
    assert.equal(convertedOutput.additionalProperties, false)
    assert.equal(convertedOutput.properties.pitchRange.type, 'string')
    assert.equal(convertedOutput.properties.warning.required, undefined)
    assert.equal(convertedOutput.properties.fragmentId.required, true)
    const singParams = dshSchemaRefactor.toDshParameters(rawByName.svs_sing.parameters)
    assert.notEqual(singParams.songId?.required, true)
  })

  await check('tool schemas advertise svs_ tool names and camelCase parameter names only', async () => {
    const { createTools } = await import('../core/tools.js')
    const rawTools = createTools({ service: published, jobs: {} })
    const rawByName = Object.fromEntries(rawTools.map((tool) => [tool.name, tool]))
    for (const tool of rawTools) {
      assert.match(tool.name, /^svs(?:_[a-z][a-z0-9]*)*$/)
      collectSchemaNodes(tool.parameters, (node) => {
        if (node.properties === undefined || typeof node.properties !== 'object') return
        for (const key of Object.keys(node.properties)) {
          assert.match(key, /^[a-z][a-zA-Z0-9]*$/, `${tool.name} parameter ${key} must be camelCase`)
        }
      })
    }
    const singProps = rawByName.svs_sing.parameters.properties
    assert.equal(singProps.syllableLines.type, 'array')
    assert.equal(singProps.lines, undefined)
    const editProps = rawByName.svs_canvas_edit.parameters.properties
    assert.equal(editProps.oldString.type, 'string')
    assert.equal(editProps.newString.type, 'string')
    assert.equal(editProps.replaceAll.type, 'boolean')
    assert.equal(editProps.syllableLines.type, 'array')
    for (const retired of ['old_string', 'new_string', 'replace_all', 'syllables']) {
      assert.equal(editProps[retired], undefined, `svs_canvas_edit must not advertise ${retired}`)
    }
    assert.deepEqual(Object.keys(editProps.edits.items.properties).sort(), ['newString', 'oldString', 'replaceAll'])
  })

  library.writeConfig({
    synthProvider: refactorConfig.synthProvider,
    enableMockSynth: refactorConfig.enableMockSynth,
    providers: refactorConfig.providers,
  })
  disposeCapture()
  for (const id of createdSongIds) {
    try { library.removeSong(id) } catch { /* ignore */ }
  }
  console.log('\nseed examples')
  const freshLibrary = join(tempHome, 'seed-fresh')
  const cli = (...args) => {
    const done = spawnSync(process.execPath, [join(root, 'bin', 'svs.mjs'), '--data-dir', freshLibrary, ...args], { encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr || done.stdout)
    return done.stdout
  }
  await check('the first start seeds the bundled 小星星 into a fresh library', () => {
    const brief = cli('song', 'brief', '小星星')
    assert.match(brief, /6 lines · 42 notes · 24\.0s · bpm 120 · 4\/4/)
    assert.match(brief, /· lang zh ·/)
    assert.match(brief, /sing: range "p1\.\.p6"/)
    const raw = JSON.parse(readFileSync(join(freshLibrary, 'library.json'), 'utf8'))
    assert.equal(raw.version, 8)
    assert.equal(raw.songs.length, 1)
    const stored = raw.songs[0]
    assert.equal(stored.id, 'sq_2394ea7933')
    assert.equal(stored.title, '小星星')
    assert.equal(stored.language, 'zh')
    assert.equal(stored.formatVersion, 8)
    assert.equal(stored.scorePath, 'scores/sq_2394ea7933.osr')
    assert.equal(stored.score, undefined)
    assert.equal(stored.noteCount, 42)
    assert.deepEqual(stored.breaks, [7, 14, 21, 28, 35])
    assert.equal(stored.durationSec, 24)
    const osr = JSON.parse(readFileSync(join(freshLibrary, stored.scorePath), 'utf8'))
    assert.equal(osr.version, 2)
    assert.equal(osr.name, '小星星')
    assert.equal(osr.tempo, 120)
    assert.equal(osr.ticksPerBeat, 1000)
    assert.equal(vocalNotesOf(osr).length, 42)
    assert.equal(vocalNotesOf(osr)[0].lyric, '呐')
    assert.equal(vocalNotesOf(osr)[0].pinyin, 'na', 'placeholder lyric carries its confirmed syllable')
    assert.deepEqual(
      vocalNotesOf(osr).map((note) => note.midi),
      [
        60, 60, 67, 67, 69, 69, 67,
        65, 65, 64, 64, 62, 62, 60,
        67, 67, 65, 65, 64, 64, 62,
        67, 67, 65, 65, 64, 64, 62,
        60, 60, 67, 67, 69, 69, 67,
        65, 65, 64, 64, 62, 62, 60,
      ],
    )
    assert.equal(stored.source, undefined, 'handwritten example carries no source MIDI reference')
    assert.equal(existsSync(join(root, 'examples', 'xiaoxingxing', 'source.mid')), false)
    assert.equal(existsSync(join(freshLibrary, 'sources')), false)
    assert.equal(existsSync(join(freshLibrary, 'import-cache')), false)
  })
  await check('an existing library is never reseeded', () => {
    cli('song', 'delete', '小星星', '--yes', '--json')
    cli('song', 'list')
    assert.deepEqual(JSON.parse(readFileSync(join(freshLibrary, 'library.json'), 'utf8')).songs, [])
  })
  await check('bin/svs.mjs version prints the package version without touching a library', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const done = spawnSync(process.execPath, [join(root, 'bin', 'svs.mjs'), '--version'], { encoding: 'utf8', env: { ...process.env, SVS_HOME: join(tempHome, 'version-only') } })
    assert.equal(done.status, 0, done.stderr || done.stdout)
    assert.equal(done.stdout.trim(), `DClilt ${pkg.version}`)
    assert.equal(existsSync(join(tempHome, 'version-only')), false)
    assert.equal(cli('version').trim(), `DClilt ${pkg.version}`)
    assert.deepEqual(JSON.parse(cli('--version', '--json')), { version: pkg.version })
  })

  console.log(failures === 0 ? '\nall checks passed\n' : `\n${failures} check(s) failed\n`)
} finally {
  cleanup()
}
process.exitCode = failures === 0 ? 0 : 1

/** @param {number} midi */
function midiName(midi) {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
  return `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
}