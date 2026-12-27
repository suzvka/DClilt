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

// Lightweight stub registered before <svs-panel> loads the workbench module:
// happy-dom cannot initialise Konva canvases, and the panel only needs the
// element contract (openDocument / hasUnsavedChanges / confirmLeave).
const editorElements = []
class StubScoreEditor extends HTMLElement {
  constructor() {
    super()
    editorElements.push(this)
    this.openCalls = []
    this.confirmCalls = 0
    this.confirmResult = true
    this.dirty = false
    this.transport = null
    this.writable = true
    this.songs = []
    this.caps = null
    this.onOpenLineEditor = null
  }
  openDocument(ref) {
    this.openCalls.push(ref)
    return Promise.resolve(true)
  }
  hasUnsavedChanges() {
    return this.dirty
  }
  confirmLeave() {
    this.confirmCalls += 1
    return Promise.resolve(this.confirmResult)
  }
}
if (customElements.get('svs-score-editor') === undefined) {
  customElements.define('svs-score-editor', StubScoreEditor)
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
  id: 'sq_panel', title: '测试曲目', intro: '', language: 'zh', bpm: 120, updatedAt: 'initial',
  notes: notes.map((note) => ({ ...note })), lines: buildLines(notes, [4]),
  annotations: [{ id: 'an_demo0001', line: 1, kind: 'sing', text: '轻声' }],
  segmentation: { mode: 'gap', gapBeats: 1.5 }, durationSec: 8,
}
let config = {
  synthProvider: 'dcsynth', synthUrl: '', synthKeyEnv: 'DCSYNTH_API_TOKEN', defaultVoice: '',
  activeProvider: 'dcsynth',
  providers: [
    { id: 'dcsynth', builtin: true, name: 'DCsynth', protocol: 'dcsvs',
      baseUrl: 'https://dcsynth.coze.site', tokenConfigured: false,
      singer: 'bank', engine: 'diffsinger', speaker: '' },
    { id: 'pv_nousage', builtin: false, name: '无配额服务', protocol: 'dcsvs',
      baseUrl: 'https://other.test', tokenConfigured: false,
      singer: 'bank', engine: 'diffsinger', speaker: '' },
  ],
  phraseGapBeats: 1.5,
  mediaCacheLimitMB: 512,
}
let mediaCache = { count: 2, bytes: 2048 }
const voicebanks = [{ id: 'bank', name: '测试声库', arch: 'diffsinger', speakers: ['默认', 'soft'], languages: ['zh', 'en'], singingLanguages: ['zh', 'en'] }]

const summary = (entry) => ({
  id: entry.id, title: entry.title, intro: entry.intro, language: entry.language ?? 'zh', line: '旋律', format: 'midi',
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
  if (typeof patch.language === 'string') record.language = patch.language
  if (Array.isArray(patch.languageEdits)) {
    const next = record.notes.map((note) => ({ ...note }))
    for (const edit of patch.languageEdits) {
      const code = edit.language.trim().toLowerCase()
      if (code === '' || code === (record.language ?? 'zh')) delete next[edit.index].language
      else next[edit.index].language = code
    }
    record.notes = next
    record.lines = buildLines(next, record.lines.slice(1).map((line) => line.first))
  }
  if (typeof patch.title === 'string') record.title = patch.title
  if (typeof patch.intro === 'string') record.intro = patch.intro
  if (typeof patch.tempo === 'number') record.bpm = patch.tempo
  record.updatedAt = new Date().toISOString()
}

const transport = {
  async capabilities() {
    return {
      importers: [{ id: 'midi', label: 'MIDI', extensions: ['.mid'] }],
      operations: [],
      synths: [{ id: 'dcsynth', label: 'DCSVS', selected: true }],
      songEditor: {
        syllableEdits: true, annotations: true, languages: true,
        scoreEditor: true, canvases: true, segmentRender: true,
      },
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
    const slice = notes.slice(0, 4)
    return { notes: slice.map((note) => ({ ...note, syllable: undefined })), lines: buildLines(slice, [2]), gapBeats: 1.5, meta: { bpm: 120 } }
  },
  async createSong(body) {
    calls.push({ name: 'createSong', args: body })
    const createdNotes = notes.slice(0, 4).map((note) => ({ ...note }))
    for (const edit of body.languageEdits ?? []) {
      const code = (edit.language ?? '').trim().toLowerCase()
      if (code === '' || code === (body.language ?? 'zh')) delete createdNotes[edit.index].language
      else createdNotes[edit.index].language = code
    }
    song = {
      ...song, id: 'sq_new', title: body.title, language: body.language ?? 'zh',
      notes: createdNotes,
      lines: buildLines(createdNotes, body.breaks ?? []),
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
  async exportSong(id) {
    calls.push({ name: 'exportSong', args: id })
    return Uint8Array.from([0x4d, 0x54, 0x68, 0x64])
  },
  async getConfig() {
    return { ...config }
  },
  async saveConfig(patch) {
    calls.push({ name: 'saveConfig', args: patch })
    const providers = Array.isArray(patch.providers) ? patch.providers.map((p) => ({
      ...p,
      tokenConfigured: p.clearToken ? false : (p.token ? true : (config.providers.find((x) => x.id === p.id)?.tokenConfigured ?? false)),
    })) : config.providers
    for (const p of providers) {
      if (p.clearToken) { p.tokenConfigured = false; delete p.clearToken; delete p.token }
      else if (p.token) { p.tokenConfigured = true; delete p.token }
    }
    config = { ...config, ...patch, providers }
    delete config.dcsynthToken
    return { ...config }
  },
  async listVoicebanks(providerId) {
    calls.push({ name: 'listVoicebanks', args: providerId })
    return { voicebanks }
  },
  async providerUsage(providerId) {
    calls.push({ name: 'providerUsage', args: providerId })
    if (providerId !== 'dcsynth') return { supported: false }
    return {
      supported: true,
      usage: {
        provider: 'dcsynth', plan: '免费版', unit: 'credit', unlimited: false, window: 'daily',
        credits: 10000, usedCredits: 1234, remainingCredits: 8766, resetHour: 4, resetUtcOffsetMinutes: 480,
        grantCredits: 3000, grantExpiresAt: '2026-12-31T15:59:59.000Z',
        calls: 42, ok: 40, failed: 2, audioSeconds: 192, gpuSeconds: 66,
        periodStart: '2026-12-21T20:00:00.000Z', periodEnd: '2026-12-22T20:00:00.000Z',
      },
    }
  },
  async mediaUsage() {
    calls.push({ name: 'mediaUsage' })
    return { ...mediaCache }
  },
  async clearMediaCache() {
    calls.push({ name: 'clearMediaCache' })
    const result = { removed: mediaCache.count, freedBytes: mediaCache.bytes }
    mediaCache = { count: 0, bytes: 0 }
    return result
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
const charButton = (index) => root.querySelector(`.phrase-strip button[aria-label*="音符 ${index}，"]`)
const charInput = (index) => root.querySelector(`.phrase-strip input[aria-label^="音符 ${index}（"]`)
const type = (element, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(element, value)
  element.dispatchEvent(new window.Event('input', { bubbles: true, composed: true }))
}
const choose = (element, value) => {
  assert.ok(element, 'select exists')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
  setter.call(element, value)
  element.dispatchEvent(new window.Event('change', { bubbles: true, composed: true }))
}
const trackMore = (songId) => root.querySelector(`.track-more[data-song="${songId}"]`)
const openTrackMenu = async (songId) => {
  const trigger = await waitFor(() => trackMore(songId), 'track menu trigger')
  click(trigger)
  const menu = await waitFor(() => {
    const node = root.querySelector('.svs-menu')
    return node !== null && node.hidden === false ? node : null
  }, 'floating track menu opens')
  return { menu, trigger }
}
const clickMenuItem = async (label) => {
  click(await waitFor(
    () => [...root.querySelectorAll('.svs-menu button')].find((element) => element.textContent === label),
    `track menu item ${label}`,
  ))
}

try {
  await waitFor(() => root.querySelector('.track'), 'library row')
  assert.ok(button('导入曲谱并分句'), 'import entry names the phrasing step')
  assert.equal(root.querySelector('.track-copy strong').textContent, '测试曲目')
  assert.equal(root.querySelector('.open-song'), null, 'song rows no longer expose a standalone open button')
  assert.equal(root.querySelector('.score-open'), null, '乐谱编辑 lives in the track menu')
  const { menu: songMenu, trigger: songMenuTrigger } = await openTrackMenu(song.id)
  assert.deepEqual([...songMenu.querySelectorAll('button')].map((element) => element.textContent),
    ['分句编辑', '乐谱编辑', '导出 MIDI', '删除曲目'], 'all row actions live in the floating menu')
  assert.ok([...songMenu.querySelectorAll('button')].every((element) => element.getAttribute('role') === 'menuitem'))
  assert.equal(songMenuTrigger.getAttribute('aria-haspopup'), 'menu')
  assert.equal(songMenuTrigger.getAttribute('aria-expanded'), 'true')
  assert.equal(root.querySelectorAll('.track .actions').length, 0, 'no inline per-row action panel remains')
  clickMenuItem('分句编辑')
  await waitFor(() => root.querySelector('.editor'), 'editor opens')
  assert.equal(root.querySelector('.svs-menu').hidden, true, 'menu closes after choosing an item')
  assert.equal(songMenuTrigger.getAttribute('aria-expanded'), 'false')
  const toolbar = root.querySelector('.editor-toolbar')
  assert.ok(toolbar, 'editor toolbar exists')
  assert.deepEqual([...toolbar.querySelectorAll('button')].map((element) => element.textContent).slice(0, 3),
    ['按静音自动分句', '整篇填词', '调整 BPM'])
  assert.equal(button('撤销上次分句').disabled, true, 'undo stays visible but disabled before a break change')
  const songFields = root.querySelector('.song-fields')
  assert.equal(songFields.querySelector('select[aria-label="演唱语言"]').value, 'zh')
  assert.equal(root.querySelector('select[aria-label="第 1 句语言"]').value, '')
  const firstLine = root.querySelector('.line-choice')
  assert.equal(songFields.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING,
    'toolbar comes after song fields')
  assert.equal(toolbar.compareDocumentPosition(firstLine) & Node.DOCUMENT_POSITION_FOLLOWING, Node.DOCUMENT_POSITION_FOLLOWING,
    'toolbar comes before the first lyric line')
  assert.equal(root.querySelectorAll('.line-choice').length, 2)
  assert.equal(root.querySelector('.phrase-lyrics'), null, '"修改歌词" section is removed')
  assert.equal(root.querySelectorAll('.note-cell').length, 0, 'note grid is removed')
  assert.equal(root.querySelectorAll('.phrase-strip button').length, 4)
  assert.equal(charButton(1).textContent, '晚')
  assert.equal(charButton(1).disabled, false, 'first note in phrase is clickable for inline edit')
  const phraseRow = root.querySelector('.phrase-row')
  assert.ok(phraseRow, 'phrase row wraps strip and line fill button')
  assert.equal(phraseRow.lastElementChild.textContent, '整行填词', 'line fill button sits on the right of the lyric row')
  assert.equal(root.querySelector('input[aria-label="注释 an_demo0001 内容"]').value, '轻声')
  assert.equal(root.querySelector('.annotation-row select'), null, 'annotation kind dropdown removed')

  // Clicking the expanded line label collapses it; clicking again expands it.
  click(root.querySelectorAll('.line-choice')[0])
  await waitFor(() => root.querySelector('#svs-current-phrase') === null, 'active line collapses on second click')
  assert.equal(root.querySelectorAll('.line-choice[aria-expanded="true"]').length, 0)
  assert.equal(root.querySelectorAll('.line-choice').length, 2, 'collapsing keeps the line list visible')
  click(root.querySelectorAll('.line-choice')[0])
  await waitFor(() => root.querySelector('#svs-current-phrase') !== null, 'collapsed line expands again')

  // Clicking a focused/selected character again edits its single-note lyric inline (including line start).
  click(charButton(1))
  assert.equal(charButton(1).getAttribute('aria-pressed'), 'true')
  assert.equal(button('确认拆分').disabled, true, 'first note cannot split the line')
  click(charButton(1))
  const firstInput = await waitFor(() => charInput(1), 'inline edit opens on second click of focused char')
  assert.equal(firstInput.value, '晚')
  type(firstInput, '晨')
  assert.equal([...root.querySelectorAll('.line-preview')][0].textContent, '晨风轻轻')
  firstInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  await waitFor(() => charButton(1) !== null, 'Escape cancels inline edit')
  assert.equal(charButton(1).textContent, '晚', 'Escape reverts lyric change')
  click(charButton(1))
  const firstInput2 = await waitFor(() => charInput(1), 'inline edit reopens')
  type(firstInput2, '清')
  firstInput2.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await waitFor(() => charButton(1) !== null, 'Enter commits inline edit')
  assert.equal(charButton(1).textContent, '清')
  assert.equal([...root.querySelectorAll('.line-preview')][0].textContent, '清风轻轻')

  // Save remains enabled even when all lines are collapsed.
  click(root.querySelectorAll('.line-choice')[0])
  await waitFor(() => root.querySelector('#svs-current-phrase') === null, 'collapse after edit')
  assert.equal(button('保存修改').disabled, false, 'save stays enabled while all lines are collapsed')
  click(root.querySelectorAll('.line-choice')[0])
  await waitFor(() => root.querySelector('#svs-current-phrase') !== null, 're-expand line 1')

  // Line-level batch fill edits only the active phrase.
  click(button('整行填词'))
  const lineComposer = await waitFor(() => root.querySelector('.line-composer input'), 'line composer')
  type(lineComposer, '太短')
  assert.equal(button('套用到本句').disabled, true, 'mismatched line syllable count disables apply')
  type(lineComposer, '一二三四')
  assert.equal(button('套用到本句').disabled, false)
  assert.equal(button('保存修改').disabled, true, 'a pending line batch blocks saving')
  click(button('套用到本句'))
  await waitFor(() => charButton(1)?.textContent === '一', 'line batch applied')
  assert.deepEqual([1, 2, 3, 4].map((index) => charButton(index).textContent), ['一', '二', '三', '四'])
  assert.equal([...root.querySelectorAll('.line-preview')][1].textContent, '未填歌词', 'other lines remain untouched')

  click(button('添加注释'))
  await waitFor(() => root.querySelectorAll('.annotation-row').length === 2, 'annotation row added')
  const annotationRows = [...root.querySelectorAll('.annotation-row')]
  assert.equal(annotationRows[1].querySelector('select'), null, 'new annotation has no kind dropdown')
  type(annotationRows[1].querySelector('input'), '副歌加强')

  click(button('整篇填词'))
  const composer = await waitFor(() => root.querySelector('.editor-toolbar .composer input'), 'composer')
  type(composer, '新词四个字再来四')
  assert.equal(button('套用到全曲').disabled, false)
  assert.equal(button('保存修改').disabled, true, 'a pending batch blocks saving')
  click(button('套用到全曲'))
  await waitFor(() => charButton(1)?.textContent === '新', 'batch applied')
  assert.deepEqual([1, 2, 3, 4].map((index) => charButton(index).textContent), ['新', '词', '四', '个'])
  assert.equal([...root.querySelectorAll('.line-preview')][1].textContent, '字再来四')

  click(button('按静音自动分句'))
  await waitFor(() => root.querySelector('#svs-auto-tools'), 'auto split settings open')
  click(button('按静音自动分句'))
  await waitFor(() => root.querySelector('#svs-auto-tools') === null, 'auto split settings close')

  click(button('调整 BPM'))
  const bpmInput = await waitFor(() => root.querySelector('input[aria-label="BPM"]'), 'bpm input')
  type(bpmInput, '96')
  assert.equal(button('应用 BPM').disabled, false)
  click(button('应用 BPM'))
  await waitFor(() => root.querySelector('input[aria-label="BPM"]') === null, 'bpm row closes')
  assert.match(root.querySelector('.editor-head').textContent, /96 BPM/)

  click(root.querySelector('[aria-label^="从此拆分，音符 3"]'))
  click(button('确认拆分'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 3, 'split creates a line')
  assert.equal(charButton(3).textContent, '四')
  assert.equal(root.querySelector('h4').textContent, '第 2 句')

  click(button('合并到上一句'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 2, 'merge removes the break')
  assert.equal(charButton(3).textContent, '四')
  assert.equal(button('撤销上次分句').disabled, false, 'undo is enabled after a break change')

  click(button('撤销上次分句'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 3, 'undo restores the break')
  assert.equal(root.querySelector('h4').textContent, '第 2 句', 'undo keeps line 2 expanded')
  assert.equal(button('撤销上次分句').disabled, true, 'undo disables again after being used')

  click([...root.querySelectorAll('.line-choice')][0])
  await waitFor(() => root.querySelector('h4').textContent === '第 1 句', 'select line 1')
  click([...root.querySelectorAll('.line-choice')][1])
  await waitFor(() => root.querySelector('h4').textContent === '第 2 句', 'select line 2')
  click(button('句首后移'))
  await waitFor(() => root.querySelectorAll('.line-choice').length === 3, 'shift keeps three lines')
  assert.equal(root.querySelector('h4').textContent, '第 2 句')
  click(charButton(4))
  click(charButton(4))
  const note4Input = await waitFor(() => charInput(4), 'inline edit note 4')
  type(note4Input, '啦')
  note4Input.dispatchEvent(new window.Event('blur'))
  await waitFor(() => charButton(4)?.textContent === '啦', 'blur commits inline edit')
  assert.equal([...root.querySelectorAll('.line-preview')][1].textContent, '啦')

  click(button('保存修改'))
  await waitFor(() => root.querySelector('.editor') === null, 'editor closes after save')
  assert.equal(calls.filter((call) => call.name === 'updateSong').length, 1)
  const saved = calls.find((call) => call.name === 'updateSong').args.patch
  assert.deepEqual(saved.syllableEdits, [
    { index: 0, syllable: '新' }, { index: 1, syllable: '词' },
    { index: 2, syllable: '四' }, { index: 3, syllable: '啦' },
    { index: 4, syllable: '字' }, { index: 5, syllable: '再' },
    { index: 6, syllable: '来' }, { index: 7, syllable: '四' },
  ])
  assert.equal(saved.tempo, 96)
  assert.deepEqual(saved.breaks, [3, 4])
  assert.equal(saved.expectedUpdatedAt, 'initial')
  assert.deepEqual(saved.annotations.map((entry) => [entry.line, entry.kind, entry.text]), [
    [1, 'sing', '轻声'], [1, 'sing', '副歌加强'],
  ])
  assert.equal(saved.annotations[0].id, 'an_demo0001')

  await openTrackMenu(song.id)
  clickMenuItem('分句编辑')
  await waitFor(() => root.querySelector('.editor'), 'reopen')
  assert.equal(charButton(1).textContent, '新')
  assert.match(root.querySelector('.editor-head').textContent, /96 BPM/)
  assert.equal(root.querySelectorAll('.annotation-row').length, 2)
  assert.equal(root.querySelector('.annotation-row select'), null)
  assert.equal(root.querySelector('input[aria-label="注释 an_demo0001 内容"]').value, '轻声')
  click([...root.querySelectorAll('.line-choice')][1])
  await waitFor(() => root.querySelector('h4').textContent === '第 2 句', 'reopen line 2')
  assert.equal(charButton(4).textContent, '啦')
  click([...root.querySelectorAll('.line-choice')][0])
  await waitFor(() => root.querySelector('h4').textContent === '第 1 句', 'reopen line 1')
  choose(root.querySelector('select[aria-label="演唱语言"]'), 'en')
  await waitFor(() => root.querySelector('select[aria-label="演唱语言"]')?.value === 'en', 'song language changed to en')
  choose(root.querySelector('select[aria-label="第 1 句语言"]'), 'zh')
  await waitFor(() => [...root.querySelectorAll('.line-choice')][0].textContent.includes('语言 zh'), 'line language override shown')
  assert.equal(root.querySelector('select[aria-label="第 1 句语言"]').value, 'zh')
  click(button('保存修改'))
  await waitFor(() => root.querySelector('.editor') === null, 'language save closes editor')
  const languagePatch = calls.filter((call) => call.name === 'updateSong')[1].args.patch
  assert.equal(languagePatch.language, 'en')
  assert.deepEqual(languagePatch.languageEdits, [0, 1, 2].map((index) => ({ index, language: 'zh' })))
  assert.equal(song.language, 'en')
  assert.equal(song.notes[0].language, 'zh')
  assert.equal(song.notes[3].language, undefined)

  click([...root.querySelectorAll('nav button')].find((node) => node.textContent === '设置'))
  await waitFor(() => root.querySelector('.preferences'), 'settings page')
  const meters = await waitFor(() => {
    const nodes = [...root.querySelectorAll('.pref-meter')]
    return nodes.length === 2 && nodes[0].hidden === false ? nodes : null
  }, 'quota meter shown for supported provider')
  assert.equal(meters[1].hidden, true, 'provider without /v1/usage keeps its meter hidden')
  assert.match(meters[0].textContent, /配额使用量/)
  assert.match(meters[0].textContent, /1,234 \/ 13,000 credit/)
  assert.match(meters[0].textContent, /套餐额度/)
  assert.match(meters[0].textContent, /其它额度（兑换\/赠予）3,000 credit/)
  assert.match(meters[0].textContent, /免费版/)
  assert.match(meters[0].textContent, /每日 04:00 刷新（UTC\+08:00）/)
  assert.equal(meters[0].querySelector('[role=progressbar]').getAttribute('aria-valuenow'), '9')
  await waitFor(() => root.textContent.includes('已加载 1 个声库（来自「DCsynth」已保存的配置）'), 'voicebank hint names the saved provider')
  assert.ok(root.textContent.includes('可演唱语言：中文 (zh)、英文 (en)（默认 中文 (zh)）'), 'voicebank languages are shown')
  const bankCalls = calls.filter((call) => call.name === 'listVoicebanks').length
  click(button('添加服务商'))
  const radios = [...root.querySelectorAll('input[name=activeProvider]')]
  radios[radios.length - 1].click()
  await waitFor(() => root.textContent.includes('该服务商尚未保存，保存设置后可读取声库。'), 'unsaved provider voicebank hint')
  assert.equal(button('刷新声库').disabled, true, 'an unsaved provider cannot refresh its catalog')
  assert.equal(calls.filter((call) => call.name === 'listVoicebanks').length, bankCalls, 'an unsaved provider id never reaches the transport')
  const newCard = [...root.querySelectorAll('.pref-card')].find((card) => [...card.querySelectorAll('input')].some((input) => input.value === '自定义服务商'))
  assert.ok(newCard, 'new provider card rendered')
  click([...newCard.querySelectorAll('button')].find((element) => element.textContent === '删除'))
  const removeDialog = await waitFor(() => root.querySelector('.svs-dialog'), 'delete provider confirmation')
  click([...removeDialog.querySelectorAll('button')].find((element) => element.textContent === '删除'))
  await waitFor(() => root.textContent.includes('暂无可用声库，请检查「DCsynth」已保存的配置后刷新。'), 'removing the unsaved provider switches back to the saved one')
  click(button('刷新声库'))
  await waitFor(() => root.textContent.includes('已加载 1 个声库'), 'manual voicebank refresh after removing the unsaved provider')
  await waitFor(() => root.textContent.includes('当前 2 个文件'), 'media cache usage')
  click(button('清理缓存'))
  const cacheDialog = await waitFor(() => root.querySelector('.svs-dialog'), 'cache clear confirmation')
  click([...cacheDialog.querySelectorAll('button')].find((element) => element.textContent === '清理'))
  await waitFor(() => calls.some((call) => call.name === 'clearMediaCache'), 'cache clear call')
  await waitFor(() => root.textContent.includes('当前 0 个文件'), 'cache usage refreshed')
  assert.equal(button('清理缓存').disabled, true, 'an empty cache disables the clear button')
  const thresholdField = [...root.querySelectorAll('.pref-field')].find((element) => element.textContent.startsWith('自动清理阈值'))
  type(thresholdField.querySelector('input'), '256')
  const token = root.querySelector('input[type=password]')
  type(token, 'secret-token')
  click([...root.querySelectorAll('button')].filter((element) => element.textContent === '保存设置')[0])
  await waitFor(() => calls.some((call) => call.name === 'saveConfig'), 'config saved')
  const configCall = calls.find((call) => call.name === 'saveConfig').args
  assert.equal(configCall.mediaCacheLimitMB, 256)
  const builtinProvider = configCall.providers.find((p) => p.id === 'dcsynth')
  assert.equal(builtinProvider.token, 'secret-token')
  await waitFor(() => root.querySelector('input[type=password]').value === '', 'token cleared from the field')
  assert.equal(root.textContent.includes('secret-token'), false, 'the token never comes back to the DOM')

  click(button('曲库'))
  await waitFor(() => root.querySelector('.track'), 'library page')

  assert.equal(root.querySelector('.flat[aria-label^="更多操作"]'), null, 'legacy 更多操作 button is gone')
  const { menu: exportMenu, trigger: exportTrigger } = await openTrackMenu('sq_panel')
  exportMenu.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  assert.equal(exportMenu.hidden, true, 'Escape closes the track menu')
  assert.equal(exportTrigger.getAttribute('aria-expanded'), 'false')
  click(exportTrigger)
  assert.equal(root.querySelector('.svs-menu').hidden, false, 'the trigger toggles the menu open again')
  document.dispatchEvent(new window.Event('pointerdown', { bubbles: true }))
  assert.equal(root.querySelector('.svs-menu').hidden, true, 'pointerdown outside closes the track menu')

  await openTrackMenu('sq_panel')
  clickMenuItem('导出 MIDI')
  await waitFor(() => calls.some((call) => call.name === 'exportSong'), 'export call')
  assert.equal(calls.find((call) => call.name === 'exportSong').args, 'sq_panel')
  await waitFor(() => root.textContent.includes('已导出'), 'export notice')
  assert.equal(root.querySelector('.svs-menu').hidden, true, 'menu closes after 导出 MIDI')

  await openTrackMenu('sq_panel')
  clickMenuItem('删除曲目')
  const dialog = await waitFor(() => root.querySelector('.svs-dialog'), 'delete confirmation dialog')
  assert.match(dialog.textContent, /删除《测试曲目》/)
  click([...dialog.querySelectorAll('button')].find((element) => element.textContent === '取消'))
  await waitFor(() => root.querySelector('.svs-dialog') === null, 'cancelled delete closes dialog')
  assert.equal(calls.some((call) => call.name === 'deleteSong'), false, 'cancel keeps the song')

  await openTrackMenu('sq_panel')
  clickMenuItem('删除曲目')
  const confirmed = await waitFor(() => root.querySelector('.svs-dialog'), 'delete confirmation dialog again')
  click([...confirmed.querySelectorAll('button')].find((element) => element.textContent === '删除'))
  await waitFor(() => calls.some((call) => call.name === 'deleteSong'), 'delete call')
  assert.equal(calls.find((call) => call.name === 'deleteSong').args, 'sq_panel')
  await waitFor(() => root.querySelector('.svs-dialog') === null, 'dialog closes after delete')

  await panel._onFile({ target: { files: [{ name: 'demo.mid', size: 4 }], value: '' } })
  await waitFor(() => root.querySelector('.editor'), 'import opens editor')
  assert.equal(root.querySelectorAll('.line-choice').length, 1, 'new imports default to one line')
  assert.match(root.querySelector('.editor-head').textContent, /4 音符 · 120 BPM/)
  assert.equal(root.querySelector('.editor-toolbar button').textContent, '按静音自动分句')
  choose(root.querySelector('select[aria-label="演唱语言"]'), 'en')
  await waitFor(() => root.querySelector('select[aria-label="演唱语言"]')?.value === 'en', 'create editor accepts song language en')
  choose(root.querySelector('select[aria-label="第 1 句语言"]'), 'zh')
  await waitFor(() => [...root.querySelectorAll('.line-choice')][0].textContent.includes('语言 zh'), 'create editor line override zh')
  click(button('保存到曲库'))
  await waitFor(() => calls.some((call) => call.name === 'createSong'), 'create call')
  const createdBody = calls.find((call) => call.name === 'createSong').args
  assert.equal(createdBody.language, 'en')
  assert.deepEqual(createdBody.languageEdits, [0, 1, 2, 3].map((index) => ({ index, language: 'zh' })))
  await waitFor(() => root.querySelector('.editor') === null, 'editor closes after create')

  // ---- Score editor hosting (stubbed <svs-score-editor>) ----------------
  const navButton = (label) => [...root.querySelectorAll('nav button')].find((node) => node.textContent === label)
  assert.equal(navButton('乐谱工作台'), undefined, 'the score editor is no longer a separate tab')
  assert.ok(navButton('曲库') && navButton('设置'), 'nav keeps library and settings')
  assert.equal(root.querySelector('.score-open'), null, '乐谱编辑 is a track menu item, not a row button')
  const studioHost = panel.shadowRoot.querySelector('.studio-host')
  const panelRoot = studioHost.previousElementSibling

  // While the editor module loads, the status bar offers a way back.
  let releaseModule
  panel._loadScoreEditorModule = () => new Promise((resolve) => { releaseModule = resolve })
  const { menu: scoreMenu } = await openTrackMenu(song.id)
  assert.ok(scoreMenu.querySelector('.svs-menu-hint').textContent.startsWith(song.id))
  clickMenuItem('乐谱编辑')
  const loadingStatus = await waitFor(() => {
    const node = studioHost.querySelector('.studio-status')
    return node.hidden === false && node.textContent.includes('正在加载乐谱编辑器') ? node : null
  }, 'loading status shows while the editor module loads')
  const backFromLoading = [...loadingStatus.querySelectorAll('button')].find((node) => node.textContent === '返回曲库')
  assert.ok(backFromLoading, 'loading status offers 返回曲库')
  click(backFromLoading)
  await waitFor(() => studioHost.hidden === true && panelRoot.hidden === false && root.querySelector('.library') !== null,
    '返回曲库 returns to the library while the module loads')
  releaseModule({})
  await new Promise((done) => setTimeout(done, 10))
  assert.equal(studioHost.querySelector('svs-score-editor'), null, 'a late module load after 返回曲库 must not mount the editor')

  panel._loadScoreEditorModule = async () => ({})
  await openTrackMenu(song.id)
  clickMenuItem('乐谱编辑')
  const studioEl = await waitFor(() => studioHost.querySelector('svs-score-editor'), 'editor element mounts in persistent host')
  assert.equal(panelRoot.hidden, true, 'library root hides while the editor is active')
  assert.equal(studioHost.hidden, false, 'editor host is visible while the editor is active')
  assert.equal(studioEl.transport, transport)
  assert.equal(studioEl.writable, true)
  assert.equal(studioEl.onBack instanceof Function, true, 'editor receives a back callback')
  assert.ok(Array.isArray(studioEl.songs) && studioEl.songs.length === 1, 'song summaries are passed to the editor')
  await waitFor(() => studioEl.openCalls.length === 1, 'song button opens the song document')
  assert.deepEqual(studioEl.openCalls[0], { kind: 'song', id: song.id })

  // A notice/toast re-render clears `_root` via replaceChildren(); the editor
  // lives in a sibling container and must keep the exact same element reference.
  panel._state.notice = '后台刷新'
  panel._render()
  assert.equal(studioHost.querySelector('svs-score-editor'), studioEl, 'editor element survives panel re-render')
  assert.equal(studioHost.hidden, false)
  assert.equal(panelRoot.hidden, true)

  // 返回曲库 consults the editor's own confirmLeave() dialog (never
  // window.confirm) before disposing it.
  studioEl.dirty = true
  studioEl.confirmResult = false
  studioEl.onBack()
  await waitFor(() => studioEl.confirmCalls === 1, 'leaving the editor asks confirmLeave')
  await new Promise((done) => setTimeout(done, 10))
  assert.equal(studioHost.querySelector('svs-score-editor'), studioEl, 'cancelled leave keeps the editor mounted')
  assert.equal(studioHost.hidden, false)
  assert.equal(panelRoot.hidden, true)
  studioEl.confirmResult = true
  studioEl.onBack()
  await waitFor(() => studioEl.confirmCalls === 2, 'second leave attempt asks again')
  await waitFor(() => studioHost.hidden === true && panelRoot.hidden === false && root.querySelector('.library') !== null,
    'accepted leave switches back to the library')
  assert.equal(studioHost.querySelector('svs-score-editor'), null, 'accepted leave disposes the editor')
  assert.equal(panel._dirty(), false, 'disposed editor no longer reports unsaved changes')
  assert.ok(navButton('设置'), 'settings tab still reachable after 返回曲库')

  // Optional transport methods: omitting them hides the matching controls.
  const mountSettings = async (methods) => {
    const element = document.createElement('svs-panel')
    document.body.append(element)
    element.transport = methods
    const shadow = element.shadowRoot
    await waitFor(() => shadow.querySelector('.track'), 'optional-method panel loads library')
    const settingsButton = [...shadow.querySelectorAll('nav button')].find((node) => node.textContent === '设置')
    settingsButton.click()
    await waitFor(() => shadow.querySelector('.preferences'), 'optional-method panel opens settings')
    return { element, shadow }
  }
  const minimalMethods = {
    capabilities: transport.capabilities,
    listSongs: transport.listSongs,
    listVoicebanks: transport.listVoicebanks,
    getConfig: transport.getConfig,
  }
  const bare = await mountSettings(minimalMethods)
  try {
    const bareMeters = [...bare.shadow.querySelectorAll('.pref-meter')]
    assert.equal(bareMeters.length, 2)
    assert.ok(bareMeters.every((meter) => meter.hidden), 'quota meters stay hidden without providerUsage')
    assert.equal(bare.shadow.textContent.includes('正在读取占用'), false, 'no cache usage summary without mediaUsage')
    assert.equal([...bare.shadow.querySelectorAll('button')].some((node) => node.textContent === '清理缓存'), false,
      'clear button is hidden without clearMediaCache')
    assert.equal(bare.shadow.textContent.includes('运行环境（Node.js）'), false,
      'runtime card is hidden without runtimeStatus')
  } finally {
    bare.element.remove()
  }
  let ensuredCount = 0
  const runtimeMount = await mountSettings({
    ...minimalMethods,
    async runtimeStatus() {
      return { ok: false, node: '', version: '', source: 'missing', message: '未找到 Node.js >= 22.19' }
    },
    async ensureRuntime() {
      ensuredCount += 1
      return { ok: true, node: '/data/runtime/node-v22.19.0-linux-x64/node', version: 'v22.19.0', source: 'managed', message: '已自动安装私有 Node.js v22.19.0' }
    },
  })
  try {
    await waitFor(() => [...runtimeMount.shadow.querySelectorAll('button')].find((n) => n.textContent === '检测/修复运行环境'),
      'runtime repair button renders with runtimeStatus + ensureRuntime')
    click([...runtimeMount.shadow.querySelectorAll('button')].find((n) => n.textContent === '检测/修复运行环境'))
    await waitFor(() => runtimeMount.shadow.textContent.includes('可用 · v22.19.0（私有运行时）'),
      'runtime status updates after ensureRuntime resolves')
    assert.equal(ensuredCount, 1, 'ensureRuntime invoked once')
  } finally {
    runtimeMount.element.remove()
  }
  const readOnlyCache = await mountSettings({ ...minimalMethods, mediaUsage: transport.mediaUsage })
  try {
    await waitFor(() => readOnlyCache.shadow.textContent.includes('当前 '), 'cache usage summary renders with mediaUsage')
    assert.equal([...readOnlyCache.shadow.querySelectorAll('button')].some((node) => node.textContent === '清理缓存'), false,
      'clear button stays hidden without clearMediaCache')
  } finally {
    readOnlyCache.element.remove()
  }

  console.log('panel ok: mount, annotate, toolbar, fill, split, merge, undo, shift, bpm, language, save, reopen, config, delete and default one-line import')
} finally {
  panel.remove()
  await window.happyDOM.close()
}
