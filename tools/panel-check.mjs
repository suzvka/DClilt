/**
 * Smoke test for the framework-free panel (`web/svs-panel.js`).
 *
 * Run it with a directory whose node_modules contains `happy-dom`, or with
 * happy-dom resolvable next to this package:
 *
 *   node tools/panel-check.mjs [node_modules-dir]
 *
 * The test drives the real custom element through a mock transport: fill a
 * line, split/merge/undo, move a boundary, save, reopen, edit settings and
 * delete a song. It asserts the transport receives the same document patch the
 * core edit API expects.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = process.argv[2] ? createRequire(resolve(process.argv[2], 'panel-check.cjs')) : createRequire(import.meta.url)
const { Window } = await import(pathToFileURL(require.resolve('happy-dom')).href)
const window = new Window({ url: 'http://localhost/' })

for (const key of [
  'window', 'document', 'customElements', 'HTMLElement', 'Node', 'Event', 'KeyboardEvent',
  'File', 'Blob', 'FormData', 'DataTransfer', 'Response', 'Request', 'Headers', 'ShadowRoot',
  'DocumentFragment', 'CSSStyleSheet', 'getComputedStyle',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
globalThis.window = window
globalThis.document = window.document
globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
window.confirm = () => {
  throw new Error('the panel must not depend on window.confirm (blocked in sandboxed iframes)')
}

const waitFor = async (predicate, label) => {
  const end = Date.now() + 3000
  while (Date.now() < end) {
    const value = predicate()
    if (value) return value
    await new Promise((done) => setTimeout(done, 10))
  }
  throw new Error(`timed out: ${label}`)
}

/* ------------------------------------------------------------------- fixture */

const pitches = [60, 62, 64, 65, 67, 69, 71, 72]
const notes = pitches.map((midi, index) => ({
  pitch: `${['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][midi % 12]}${Math.floor(midi / 12) - 1}`,
  midi, start: index, dur: 1,
  ...(index < 4 ? { syllable: '晚风轻轻'[index] } : {}),
}))

function buildLines(noteList, breaks) {
  const bounds = [0, ...breaks, noteList.length]
  return Array.from({ length: bounds.length - 1 }, (_, index) => {
    const first = bounds[index]
    const last = bounds[index + 1] - 1
    const slice = noteList.slice(first, last + 1)
    return {
      i: index + 1, first, last, start: slice[0].start,
      beats: slice[slice.length - 1].start + slice[slice.length - 1].dur - slice[0].start,
      notes: slice.length, low: slice[0].pitch, high: slice[slice.length - 1].pitch,
      lyric: slice.map((note) => note.syllable ?? '').join(''), pitches: slice.map((note) => note.midi),
    }
  })
}

const calls = []
let song = {
  id: 'sq_panel', title: '测试曲目', intro: '', bpm: 120, updatedAt: 'initial',
  notes: notes.map((note) => ({ ...note })), lines: buildLines(notes, [4]),
  annotations: [{ id: 'an_demo0001', line: 1, kind: 'sing', text: '轻声' }],
  segmentation: { mode: 'gap', gapBeats: 1.5 }, durationSec: 8,
}
let config = {
  synthProvider: 'mock', synthUrl: '', synthKeyEnv: 'DCSYNTH_API_TOKEN', defaultVoice: '',
  dcsynthBaseUrl: 'https://dcsynth.coze.site', dcsynthSinger: 'bank', dcsynthEngine: 'diffsinger',
  dcsynthSpeaker: '', phraseGapBeats: 1.5, dcsynthTokenConfigured: false,
}
const voicebanks = [{ id: 'bank', name: '测试声库', arch: 'diffsinger', speakers: ['默认', 'soft'], languages: ['zh', 'en'], singingLanguages: ['zh', 'en'] }]

const summary = (entry) => ({
  id: entry.id, title: entry.title, intro: entry.intro, line: '旋律', format: 'midi',
  notes: entry.notes.length, lines: entry.lines.length, segmentation: entry.segmentation?.mode ?? 'gap',
  annotations: entry.annotations?.length ?? 0,
  durationSec: entry.durationSec, variants: 0, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
})

function applyPatch(record, patch) {
  if (Array.isArray(patch.breaks)) {
    record.lines = buildLines(record.notes, patch.breaks)
    record.segmentation = { mode: 'manual' }
  }
  if (Array.isArray(patch.syllableEdits)) {
    const next = record.notes.map((note) => ({ ...note }))
    for (const edit of patch.syllableEdits) {
      delete next[edit.index].syllable
      if (edit.syllable.trim() !== '') next[edit.index].syllable = edit.syllable.trim()
    }
    record.notes = next
    record.lines = buildLines(next, record.lines.slice(1).map((line) => line.first))
  }
  if (Array.isArray(patch.annotations)) record.annotations = patch.annotations.map((entry) => ({ ...entry }))
  if (typeof patch.title === 'string') record.title = patch.title
  if (typeof patch.intro === 'string') record.intro = patch.intro
  record.updatedAt = new Date().toISOString()
}

const transport = {
  async capabilities() {
    return {
      importers: [{ id: 'midi', label: 'MIDI', extensions: ['.mid'] }],
      operations: [],
      synths: [{ id: 'mock', label: 'Mock', selected: true }],
      songEditor: { syllableEdits: true, annotations: true },
    }
  },
  async listSongs() {
    return { songs: [summary(song)] }
  },
  async getSong(id) {
    calls.push({ name: 'getSong', args: id })
    return { song: JSON.parse(JSON.stringify(song)) }
  },
  async analyze(file, name) {
    return {
      sha256: 'a'.repeat(64), name, importer: 'midi', importerLabel: 'MIDI',
      meta: { bpm: 120, meter: [4, 4], durationSec: 4 },
      candidates: [{ id: 'demo', label: '示例旋律', notes: 4, monophonicRatio: 1, low: 'C4', high: 'F4', density: 1, lyrics: 0 }],
    }
  },
  async preview() {
    return { notes: notes.slice(0, 4).map((note) => ({ ...note, syllable: undefined })), lines: buildLines(notes.slice(0, 4), []), gapBeats: 1.5, meta: { bpm: 120 } }
  },
  async createSong(body) {
    calls.push({ name: 'createSong', args: body })
    song = {
      ...song, id: 'sq_new', title: body.title,
      notes: notes.slice(0, 4).map((note) => ({ ...note })),
      annotations: (body.annotations ?? []).map((entry) => ({ ...entry })),
    }
    return { song: summary(song) }
  },
  async updateSong(id, patch) {
    calls.push({ name: 'updateSong', args: { id, patch } })
    assert.equal(id, song.id)
    applyPatch(song, patch)
    return { song: summary(song) }
  },
  async deleteSong(id) {
    calls.push({ name: 'deleteSong', args: id })
    return { removed: id === song.id }
  },
  async getConfig() {
    return { ...config }
  },
  async saveConfig(patch) {
    calls.push({ name: 'saveConfig', args: patch })
    config = {
      ...config, ...patch,
      dcsynthTokenConfigured: patch.clearDcsynthToken === true ? false : (patch.dcsynthToken ? true : config.dcsynthTokenConfigured),
    }
    delete config.dcsynthToken
    return { ...config }
  },
  async listVoicebanks() {
    return { voicebanks }
  },
}

/* ---------------------------------------------------------------------- test */

await import('../web/svs-panel.js')
assert.ok(customElements.get('svs-panel'), 'the element is registered')

const panel = document.createElement('svs-panel')
document.body.append(panel)
panel.transport = transport
const root = panel.shadowRoot

const button = (text) => [...root.querySelectorAll('button')].find((element) => element.textContent === text)
const click = (element) => {
  assert.ok(element, 'button exists')
  element.click()
}
const field = (index) => root.querySelector(`.note-cell input[aria-label^="音符 ${index}（"]`)
const type = (element, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(element, value)
  element.dispatchEvent(new window.Event('input', { bubbles: true, composed: true }))
}
const choose = (element, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
  setter.call(element, value)
  element.dispatchEvent(new window.Event('change', { bubbles: true, composed: true }))
}

try {
  await waitFor(() => root.querySelector('.song'), 'library row')
  assert.equal(button('编辑').textContent, '编辑')
  click(button('编辑'))
  await waitFor(() => root.querySelector('.editor'), 'editor opens')
  assert.equal(root.querySelectorAll('.line-choice').length, 2)
  assert.equal(root.querySelectorAll('.note-cell').length, 4)
  assert.equal(field(1).value, '晚')
  assert.equal(root.querySelector('input[aria-label="注释 an_demo0001 内容"]').value, '轻声')

  click(button('添加注释'))
  await waitFor(() => root.querySelectorAll('.annotation-row').length === 2, 'annotation row added')
  const annotationRows = [...root.querySelectorAll('.annotation-row')]
  type(annotationRows[1].querySelector('input'), '副歌加强')
  choose(annotationRows[1].querySelector('select'), 'section')

  click(button('整行填词'))
  const composer = await waitFor(() => root.querySelector('.composer input'), 'composer')
  type(composer, '新词四个')
  assert.equal(button('套用到这一行').disabled, false)
  assert.equal(button('保存修改').disabled, true, 'a pending batch blocks saving')
  click(button('套用到这一行'))
  await waitFor(() => field(1).value === '新', 'batch applied')
  assert.deepEqual([1, 2, 3, 4].map((index) => field(index).value), ['新', '词', '四', '个'])

  click(root.querySelector('[aria-label="从音符 3 拆行"]'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 3, 'split creates a line')
  assert.equal(field(3).value, '四')
  assert.equal(root.querySelector('h4').textContent, '第 2 行')

  click(button('合并到上一行'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 2, 'merge removes the break')
  assert.equal(field(3).value, '四')

  click(button('撤销上次分行'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 3, 'undo restores the break')

  click([...root.querySelectorAll('.line-choice')][1])
  await waitFor(() => root.querySelector('h4').textContent === '第 2 行', 'select line 2')
  click(button('行首后移'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 3, 'shift keeps three lines')
  assert.equal(root.querySelector('h4').textContent, '第 2 行')
  type(field(4), '啦')
  assert.equal([...root.querySelectorAll('.line-preview')][1].textContent, '啦')

  click(button('保存修改'))
  await waitFor(() => root.querySelector('.editor') === null, 'editor closes after save')
  assert.equal(calls.filter((call) => call.name === 'updateSong').length, 1)
  const saved = calls.find((call) => call.name === 'updateSong').args.patch
  assert.deepEqual(saved.syllableEdits, [
    { index: 0, syllable: '新' }, { index: 1, syllable: '词' },
    { index: 2, syllable: '四' }, { index: 3, syllable: '啦' },
  ])
  assert.deepEqual(saved.breaks, [3, 4])
  assert.equal(saved.expectedUpdatedAt, 'initial')
  assert.deepEqual(saved.annotations.map((entry) => [entry.line, entry.kind, entry.text]), [
    [1, 'sing', '轻声'], [1, 'section', '副歌加强'],
  ])
  assert.equal(saved.annotations[0].id, 'an_demo0001')

  click(button('编辑'))
  await waitFor(() => root.querySelector('.editor'), 'reopen')
  assert.equal(field(1).value, '新')
  assert.equal(root.querySelectorAll('.annotation-row').length, 2)
  assert.equal(root.querySelector('input[aria-label="注释 an_demo0001 内容"]').value, '轻声')
  click([...root.querySelectorAll('.line-choice')][1])
  await waitFor(() => root.querySelector('h4').textContent === '第 2 行', 'reopen line 2')
  assert.equal(field(4).value, '啦')
  click(button('关闭'))
  await waitFor(() => root.querySelector('.editor') === null, 'close editor')

  click(root.querySelector('.settings summary'))
  const token = root.querySelector('input[type=password]')
  type(token, 'secret-token')
  click([...root.querySelectorAll('button')].filter((element) => element.textContent === '保存')[0])
  await waitFor(() => calls.some((call) => call.name === 'saveConfig'), 'config saved')
  const configCall = calls.find((call) => call.name === 'saveConfig').args
  assert.equal(configCall.dcsynthToken, 'secret-token')
  await waitFor(() => root.querySelector('input[type=password]').value === '', 'token cleared from the field')
  assert.match(root.querySelector('input[type=password]').placeholder, /已保存/)
  assert.equal(root.textContent.includes('secret-token'), false, 'the token never comes back to the DOM')

  click(button('删除'))
  const dialog = await waitFor(() => root.querySelector('.svs-dialog'), 'delete confirmation dialog')
  assert.match(dialog.textContent, /删除《测试曲目》/)
  click([...dialog.querySelectorAll('button')].find((element) => element.textContent === '取消'))
  await waitFor(() => root.querySelector('.svs-dialog') === null, 'cancelled delete closes dialog')
  assert.equal(calls.some((call) => call.name === 'deleteSong'), false, 'cancel keeps the song')

  click(button('删除'))
  const confirmed = await waitFor(() => root.querySelector('.svs-dialog'), 'delete confirmation dialog again')
  click([...confirmed.querySelectorAll('button')].find((element) => element.textContent === '删除'))
  await waitFor(() => calls.some((call) => call.name === 'deleteSong'), 'delete call')
  assert.equal(calls.find((call) => call.name === 'deleteSong').args, 'sq_panel')
  await waitFor(() => root.querySelector('.svs-dialog') === null, 'dialog closes after delete')

  console.log('panel ok: mount, annotate, fill, split, merge, undo, shift, save, reopen, config and delete')
} finally {
  panel.remove()
  await window.happyDOM.close()
}
