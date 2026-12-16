/**
 * <svs-panel> — the dclilt song library editor and synth settings as a
 * framework-free custom element.
 *
 * The component draws, validates nothing and stores nothing: every mutation is
 * one call on the host-supplied transport, whose shape is the core document
 * edit (breaks, per-note syllables, title, intro, line annotations, optimistic
 * concurrency). DSH
 * mounts it over `/svs/api`; any other base supplies its own transport.
 *
 * Usage:
 *
 *   <script type="module" src="/svs/web/svs-panel.js"></script>
 *   <svs-panel api-base="/svs/api"></svs-panel>
 *
 *   // or, with a base that is not HTTP-shaped:
 *   const panel = document.createElement('svs-panel')
 *   panel.transport = { capabilities, listSongs, getSong, analyze, preview,
 *                       createSong, updateSong, deleteSong, getConfig,
 *                       saveConfig, listVoicebanks }
 *
 * Shadow DOM keeps the styles local; the host themes it by setting the
 * `--svs-*` custom properties documented in the `:host` rule below.
 */

const CSS = `
:host{
  --svs-fg:var(--dsw-alias-label-primary,#1f2328);
  --svs-muted:var(--dsw-alias-label-secondary,#6b7280);
  --svs-layer:var(--dsw-alias-bg-layer-1,#ffffff);
  --svs-layer2:var(--dsw-alias-bg-layer-2,#f6f7f9);
  --svs-border:var(--dsw-alias-border-l1,#d0d7de);
  display:block;
}
:host([hidden]){display:none}
.svs-panel{display:flex;flex-direction:column;gap:16px;font-size:13px;color:var(--svs-fg);padding:2px 0 8px;container-type:inline-size}
.svs-panel h3{font-size:12px;font-weight:600;color:var(--svs-muted);text-transform:uppercase;letter-spacing:.04em;margin:2px 0 -4px}
.svs-panel .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.svs-panel .grow{flex:1;min-width:180px}
.svs-panel .narrow{width:64px;flex:0 0 auto}
.svs-panel input[type=text],.svs-panel input[type=number],.svs-panel input[type=password],.svs-panel select{background:var(--svs-layer);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:6px 10px;font-size:13px;min-width:0}
.svs-panel button{background:var(--svs-layer2);color:var(--svs-fg);border:1px solid var(--svs-border);border-radius:8px;padding:5px 12px;font-size:13px;cursor:pointer;font:inherit}
.svs-panel button.primary{background:var(--svs-fg);color:var(--svs-layer);border-color:transparent}
.svs-panel button:disabled{opacity:.5;cursor:default}
.svs-panel table{width:100%;border-collapse:collapse;font-size:12px}
.svs-panel th,.svs-panel td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--svs-border);white-space:nowrap}
.svs-panel th{color:var(--svs-muted);font-weight:500}
.svs-panel tr.on td{background:var(--svs-layer2)}
.svs-panel .hint{font-size:12px;color:var(--svs-muted)}
.svs-panel .notice{padding:7px 12px;border-radius:8px;background:var(--svs-layer);border:1px solid var(--svs-border);font-size:12px;color:var(--svs-muted)}
.svs-panel .err{padding:7px 12px;border-radius:8px;border:1px solid var(--svs-border);font-size:12px;color:#e5484d}
.svs-panel .song{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--svs-border)}
.svs-panel .song .meta{color:var(--svs-muted);font-size:12px}
.svs-panel .scroll{max-height:190px;overflow:auto}
.svs-panel .editor{border:1px solid var(--svs-border);border-radius:16px;background:var(--svs-layer);overflow:hidden}
.svs-panel .editor-head,.svs-panel .editor-foot{padding:14px 16px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.svs-panel .editor-foot{border-top:1px solid var(--svs-border);background:var(--svs-layer2)}
.svs-panel .editor-error{margin:0 14px 12px}
.svs-panel .editor-title{font-size:17px;line-height:1.3;margin:0;overflow-wrap:anywhere}
.svs-panel .eyebrow{font-size:11px;letter-spacing:.1em;color:var(--svs-muted);margin-bottom:4px}
.svs-panel .song-fields summary,.svs-panel summary{cursor:pointer}
.svs-panel .song-fields{padding:0 16px 12px}
.svs-panel .song-fields .row{margin-top:8px;align-items:flex-end}
.svs-panel .field{display:flex;flex-direction:column;gap:4px;min-width:0}
.svs-panel .field input{width:100%;box-sizing:border-box}
.svs-panel .workspace{display:grid;grid-template-columns:minmax(146px,1fr) minmax(0,3fr);border-top:1px solid var(--svs-border)}
.svs-panel .line-nav{padding:12px;border-inline-end:1px solid var(--svs-border);min-width:0;background:var(--svs-layer2)}
.svs-panel .line-list{display:flex;flex-direction:column;gap:4px;max-height:390px;overflow:auto}
.svs-panel .line-choice{display:grid;grid-template-columns:auto minmax(0,1fr);text-align:start;gap:2px 8px;width:100%;padding:6px 8px;border-color:transparent}
.svs-panel .line-choice[aria-current=true]{background:var(--svs-layer);border-color:var(--svs-muted)}
.svs-panel .line-preview{text-overflow:ellipsis;overflow:hidden;white-space:nowrap}
.svs-panel .line-count{grid-column:2}
.svs-panel .line-work{min-width:0;padding:14px;display:flex;flex-direction:column;gap:12px}
.svs-panel .line-work h4{font-size:15px;margin:0 0 3px}
.svs-panel .line-work .line-tools{justify-content:space-between}
.svs-panel .notes-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(76px,1fr));gap:6px;max-height:360px;overflow:auto;padding:3px}
.svs-panel .note-cell{min-width:0;display:flex;flex-direction:column;gap:5px;border:1px solid var(--svs-border);border-radius:9px;padding:6px;background:var(--svs-layer2)}
.svs-panel .note-cell .note-meta{display:flex;justify-content:space-between;gap:2px;font-size:11px;font-variant-numeric:tabular-nums}
.svs-panel .note-cell input{width:100%;box-sizing:border-box;text-align:center;padding:5px 2px}
.svs-panel .note-cell .split{font-size:11px;padding:3px 2px;white-space:nowrap;background:transparent}
.svs-panel .note-cell .line-start{text-align:center;padding:4px 0;font-size:11px}
.svs-panel .composer{display:flex;flex-direction:column;gap:8px;border:1px solid var(--svs-border);border-radius:9px;padding:10px;background:var(--svs-layer2)}
.svs-panel .annotations{display:flex;flex-direction:column;gap:6px;border-top:1px solid var(--svs-border);padding-top:10px}
.svs-panel .annotations-head{display:flex;justify-content:space-between;gap:8px;align-items:baseline;flex-wrap:wrap}
.svs-panel .annotation-row{display:grid;grid-template-columns:96px minmax(0,1fr) auto;gap:6px;align-items:center}
.svs-panel .annotation-row select,.svs-panel .annotation-row input{min-width:0;width:100%;box-sizing:border-box}
.svs-panel .annotation-empty{font-size:12px;color:var(--svs-muted)}
.svs-panel .auto-tools{padding:8px 0 0}
.svs-panel .auto-tools .row{margin-top:8px}
.svs-panel button:hover:not(:disabled):not(.primary){border-color:var(--svs-muted)}
.svs-panel :is(button,input,summary,select):focus-visible{outline:2px solid var(--svs-fg);outline-offset:1px}
.svs-panel .candidate-table{overflow:auto}
.svs-panel .settings{border-top:1px solid var(--svs-border);padding-top:12px}
.svs-panel .settings .row{margin-top:8px}
.svs-dialog-backdrop{position:fixed;inset:0;z-index:100;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(15,23,42,.38)}
.svs-dialog{width:min(360px,100%);box-sizing:border-box;display:flex;flex-direction:column;gap:14px;padding:16px;border-radius:12px;border:1px solid var(--svs-border);background:var(--svs-layer);color:var(--svs-fg);box-shadow:0 12px 32px rgba(0,0,0,.2);font-size:13px}
.svs-dialog-message{margin:0;line-height:1.5;overflow-wrap:anywhere}
.svs-dialog-actions{display:flex;justify-content:flex-end;gap:8px}
.svs-dialog button{font:inherit;font-size:13px;padding:5px 12px;border-radius:8px;border:1px solid var(--svs-border);background:var(--svs-layer2);color:var(--svs-fg);cursor:pointer}
.svs-dialog button:hover{border-color:var(--svs-muted)}
.svs-dialog button.primary{background:var(--svs-fg);color:var(--svs-layer);border-color:transparent}
.svs-dialog button.danger{background:#e5484d;color:#fff;border-color:transparent}
.svs-dialog button:focus-visible{outline:2px solid var(--svs-fg);outline-offset:1px}
@container(max-width:535px){
  .svs-panel .workspace{grid-template-columns:minmax(0,1fr)}
  .svs-panel .line-nav{border-inline-end:0;border-bottom:1px solid var(--svs-border)}
  .svs-panel .line-list{flex-direction:row;max-height:none;padding:2px}
  .svs-panel .line-choice{width:135px;flex:none}
}
`

const MAX_TITLE = 120
const MAX_INTRO = 2000
const MAX_ANNOTATION_TEXT = 500
const ANNOTATION_KINDS = [
  { value: 'sing', label: '演唱' },
  { value: 'section', label: '段落' },
  { value: 'general', label: '注释' },
]
const TRANSPOSE_MIN = -24
const TRANSPOSE_MAX = 24

/* ------------------------------------------------------------------ helpers */

function h(tag, props, ...children) {
  const element = document.createElement(tag)
  /** @type {Map<string, string>} */
  const deferred = new Map()
  if (props !== undefined && props !== null) {
    for (const [key, value] of Object.entries(props)) {
      if (key === 'key') continue
      if (value === undefined || value === null || value === false) continue
      if (key === 'class' || key === 'className') element.className = value
      else if (key === 'style' && typeof value === 'object') Object.assign(element.style, value)
      else if (key === 'text') element.textContent = String(value)
      else if (key === 'dataset') Object.assign(element.dataset, value)
      else if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2).toLowerCase(), value)
      else if (key === 'value') deferred.set('value', String(value))
      else if (key in element) element[key] = value
      else element.setAttribute(key, value === true ? '' : String(value))
    }
  }
  appendChildren(element, children)
  if (deferred.has('value')) element.value = deferred.get('value')
  return element
}

function appendChildren(parent, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue
    parent.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function fmt(value, digits) {
  return typeof value === 'number' ? value.toFixed(digits) : '-'
}

/** Hover details for one candidate row: the facts that do not fit in a column. */
function candidateTitle(row) {
  const parts = [
    typeof row.preview === 'string' && row.preview !== '' ? `开头：${row.preview}` : '',
    typeof row.programName === 'string' ? `乐器：${row.programName}` : '',
    row.melodicName === true ? '轨名像主旋律' : '',
    row.percussion === true ? '打击乐（第 10 通道）' : '',
    typeof row.lyricSample === 'string' && row.lyricSample !== '' ? `歌词：${row.lyricSample}` : '',
    row.rangeWarning ?? '',
  ].filter(Boolean)
  return parts.length === 0 ? undefined : parts.join('\n')
}

/** Note indices that begin a new line at this silence threshold. */
function breaksAtGaps(notes, gapBeats) {
  const breaks = []
  for (let index = 1; index < notes.length; index++) {
    const previousEnd = notes[index - 1].start + notes[index - 1].dur
    if (notes[index].start - previousEnd >= gapBeats) breaks.push(index)
  }
  return breaks
}

/** The note span of every line at a break set; annotations are layered on top. */
function lineBounds(notes, breaks) {
  if (notes.length === 0) return []
  const bounds = [0, ...breaks, notes.length]
  const lines = []
  for (let index = 0; index + 1 < bounds.length; index++) {
    lines.push({ i: index + 1, first: bounds[index], last: bounds[index + 1] - 1 })
  }
  return lines
}

/** Display-only line shapes; the stored lines are built by the core from the same breaks. */
function linesFromBreaks(state) {
  const { notes } = state
  const annotations = state.annotations ?? []
  return lineBounds(notes, state.breaks).map((line) => {
    const syllables = []
    for (let note = line.first; note <= line.last; note++) syllables.push(noteLyric(state, note).trim())
    const filled = syllables.filter(Boolean).length
    const hints = annotations.filter((annotation) => (
      Number(annotation.line) === line.i && String(annotation.text ?? '').trim() !== ''
    ))
    return {
      ...line,
      filled,
      notes: syllables.length,
      start: notes[line.first].start,
      lyric: syllables.join(syllables.some((value) => /[A-Za-z]/.test(value)) ? ' ' : '').trim(),
      annotations: hints,
      annotationCount: hints.length,
    }
  })
}

/** Keep a hint with the music when line breaks move, exactly as the core does. */
function remapDraftAnnotations(annotations, oldLines, newLines) {
  return (annotations ?? []).flatMap((annotation) => {
    const source = oldLines[Number(annotation.line) - 1]
    if (source === undefined) return []
    const index = newLines.findIndex((line) => line.first <= source.first && source.first <= line.last)
    return index === -1 ? [] : [{ ...annotation, line: index + 1 }]
  })
}

function newAnnotationId() {
  return `an_${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}${Date.now().toString(16).slice(-4)}`
}

/** Trim text and drop blank drafts; this is what the host is asked to store. */
function cleanAnnotations(annotations) {
  return (annotations ?? []).flatMap((annotation) => {
    if (annotation === null || typeof annotation !== 'object') return []
    const text = String(annotation.text ?? '').trim()
    if (text === '') return []
    const kind = ANNOTATION_KINDS.some((entry) => entry.value === annotation.kind) ? annotation.kind : 'sing'
    return [{
      id: typeof annotation.id === 'string' && annotation.id !== '' ? annotation.id : newAnnotationId(),
      line: Number(annotation.line),
      kind,
      text,
    }]
  })
}

function sameAnnotations(before, after) {
  return JSON.stringify(cleanAnnotations(before)) === JSON.stringify(cleanAnnotations(after))
}

function editorHeadHint(editor, lines) {
  const annotations = lines.reduce((sum, line) => sum + line.annotationCount, 0)
  return `${lines.length} 行 · ${editor.notes.length} 音 · ${editor.bpm} BPM` + (annotations > 0 ? ` · ${annotations} 条注释` : '')
}

// Same tokenization as core/score.js; blank cells are edited individually.
function splitSyllables(text) {
  return text.trim().split(/\s+/).filter(Boolean).flatMap((token) => (
    /[\u3400-\u9fff\uf900-\ufaff]/.test(token) ? Array.from(token) : [token]
  ))
}

function noteLyric(state, index) {
  return state.lyrics[index] ?? state.notes[index].syllable ?? ''
}

function editedLyrics(state, edits) {
  const lyrics = { ...state.lyrics }
  for (const [index, value] of edits) {
    if (value === (state.notes[index].syllable ?? '')) delete lyrics[index]
    else lyrics[index] = value
  }
  return { ...state, lyrics }
}

function sameBreaks(before, after) {
  return before.length === after.length && before.every((value, index) => value === after[index])
}

function dirty(state) {
  return state !== null && (Object.keys(state.lyrics).length > 0 || !sameBreaks(state.originalBreaks, state.breaks) ||
    state.title !== state.originalTitle || state.intro !== state.originalIntro ||
    !sameAnnotations(state.originalAnnotations, state.annotations) ||
    (state.transpose !== 0 && state.mode === 'create'))
}

/* ----------------------------------------------------------------- transport */

/**
 * The HTTP transport for a base whose endpoints follow the DSH route shape.
 *
 * @param {string} base Prefix of the API, e.g. `/svs/api`.
 * @returns {object} Transport consumed by `<svs-panel>`.
 */
export function httpTransport(base = '') {
  const root = String(base).replace(/\/+$/, '')
  const at = (path) => `${root}${path}`

  const read = async (response) => {
    const text = await response.text()
    let body = null
    try {
      body = text === '' ? null : JSON.parse(text)
    } catch {
      body = null
    }
    if (!response.ok) {
      const error = new Error((body && body.error) || `HTTP ${response.status}`)
      error.status = response.status
      error.body = body
      throw error
    }
    return body
  }

  const get = (path) => fetch(at(path), { credentials: 'same-origin' }).then(read)
  const post = (path, body) => fetch(at(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(read)

  return {
    capabilities: () => get('/capabilities'),
    listSongs: () => get('/songs'),
    getSong: (id) => get(`/songs?id=${encodeURIComponent(id)}`),
    analyze: (file, name) => fetch(at(`/analyze?name=${encodeURIComponent(name)}`), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    }).then(read),
    preview: (body) => post('/preview', body),
    createSong: (body) => post('/songs', body),
    updateSong: (id, patch) => fetch(at(`/songs?id=${encodeURIComponent(id)}`), {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    }).then(read),
    deleteSong: (id) => fetch(at(`/songs?id=${encodeURIComponent(id)}`), {
      method: 'DELETE',
      credentials: 'same-origin',
    }).then(read),
    getConfig: () => get('/config'),
    saveConfig: (patch) => post('/config', patch),
    listVoicebanks: () => get('/dcsynth/voicebanks'),
  }
}

/* ------------------------------------------------------------------- element */

export class SvsPanel extends HTMLElement {
  static get observedAttributes() {
    return ['api-base']
  }

  constructor() {
    super()
    this.attachShadow({ mode: 'open' })
    const style = document.createElement('style')
    style.textContent = CSS
    this.shadowRoot.append(style)
    this._root = h('div', { class: 'svs-panel' })
    this.shadowRoot.append(this._root)

    this._explicitTransport = null
    this._transportUsed = null
    this._state = this._initialState()
    this._settingsOpen = false
    this._confirmClose = null
    this._beforeUnload = (event) => {
      if (!this._dirty()) return
      event.preventDefault()
      event.returnValue = ''
    }
  }

  set transport(value) {
    this._explicitTransport = value ?? null
    if (this.isConnected) this._load()
  }

  get transport() {
    return this._explicitTransport
  }

  attributeChangedCallback() {
    if (!this.isConnected || this._explicitTransport !== null) return
    this._load()
  }

  connectedCallback() {
    window.addEventListener('beforeunload', this._beforeUnload)
    this._load()
  }

  disconnectedCallback() {
    window.removeEventListener('beforeunload', this._beforeUnload)
    this._confirmClose?.(false)
  }

  /* ------------------------------------------------------------------ state */

  _initialState() {
    return {
      config: null,
      caps: null,
      voicebanks: [],
      voicebankError: '',
      songs: [],
      analysis: null,
      fileName: '',
      candidateId: null,
      editor: null,
      busy: '',
      error: '',
      notice: '',
      selectedNote: 0,
      batch: null,
      previousBreaks: null,
      tokenInput: '',
      loading: true,
    }
  }

  _transportFor() {
    if (this._explicitTransport !== null) return this._explicitTransport
    const base = this.getAttribute('api-base')
    return base === null || base === '' ? null : httpTransport(base)
  }

  async _load() {
    const transport = this._transportFor()
    this._state = this._initialState()
    if (transport === null) {
      this._state.loading = false
      this._state.error = '未提供 transport 或 api-base。'
      this._render()
      return
    }
    this._transportUsed = transport
    this._render()
    try {
      const [config, caps, list] = await Promise.all([
        transport.getConfig(),
        transport.capabilities(),
        transport.listSongs(),
      ])
      this._state.config = config
      this._state.caps = caps
      this._state.songs = list.songs ?? []
      this._state.loading = false
      this._render()
      void this._loadVoicebanks()
    } catch (error) {
      this._state.loading = false
      this._state.error = messageOf(error)
      this._render()
    }
  }

  async _loadVoicebanks() {
    try {
      const body = await this._transportUsed.listVoicebanks()
      this._state.voicebanks = body.voicebanks ?? []
    } catch (error) {
      this._state.voicebanks = []
      this._state.voicebankError = messageOf(error)
    }
    if (this.isConnected) this._render()
  }

  _activeLine(lines) {
    return lines.find((line) => line.first <= this._state.selectedNote && line.last >= this._state.selectedNote) ?? lines[0]
  }

  _dirty() {
    return dirty(this._state.editor) || Boolean(this._state.batch?.trim())
  }

  /**
   * Ask before a destructive or discarding action.
   *
   * Hosts may embed this panel in a sandboxed iframe without `allow-modals`
   * (AstrBot's plugin view does), where `window.confirm()` is ignored and
   * returns false without showing anything. The dialog lives inside the shadow
   * root so it works everywhere.
   *
   * @param {string} message
   * @param {{ confirmLabel?: string, danger?: boolean }} [options]
   * @returns {Promise<boolean>}
   */
  _confirm(message, options = {}) {
    if (this._confirmClose !== null) return Promise.resolve(false)
    return new Promise((resolve) => {
      const cancel = h('button', { type: 'button', onclick: () => close(false) }, '取消')
      const accept = h('button', {
        type: 'button',
        class: options.danger === true ? 'danger' : 'primary',
        onclick: () => close(true),
      }, options.confirmLabel ?? '确定')
      const backdrop = h('div', { class: 'svs-dialog-backdrop' },
        h('div', { class: 'svs-dialog', role: 'alertdialog', 'aria-modal': 'true', 'aria-label': '确认操作' },
          h('p', { class: 'svs-dialog-message' }, message),
          h('div', { class: 'svs-dialog-actions' }, cancel, accept),
        ),
      )
      const previousFocus = document.activeElement
      const onKeydown = (event) => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        close(false)
      }
      const close = (answer) => {
        if (this._confirmClose !== close) return
        this._confirmClose = null
        window.removeEventListener('keydown', onKeydown)
        backdrop.remove()
        try {
          if (typeof previousFocus?.focus === 'function') previousFocus.focus({ preventScroll: true })
        } catch {
          /* focus is best-effort */
        }
        resolve(answer)
      }
      this._confirmClose = close
      window.addEventListener('keydown', onKeydown)
      this.shadowRoot.append(backdrop)
      try {
        cancel.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    })
  }

  async _canLeaveBatch() {
    return !this._state.batch?.trim() || await this._confirm('整行歌词尚未套用到音符，确定丢弃这段文字吗？', { confirmLabel: '丢弃' })
  }

  async _canLeaveEditor() {
    return !this._dirty() || await this._confirm('有未保存的曲目修改，确定放弃吗？', { confirmLabel: '放弃' })
  }

  _resetLineTools() {
    this._state.selectedNote = 0
    this._state.batch = null
    this._state.previousBreaks = null
  }

  _status(editor) {
    if (this._state.busy === 'save') return '正在保存…'
    if (!editor.title.trim()) return '请在曲目信息中填写标题'
    if (this._state.batch?.trim()) return '请先套用或取消整行填词'
    if (this._dirty()) return '有未保存的修改'
    return editor.mode === 'create' ? '确认分行后即可入库' : '没有未保存的修改'
  }

  /* ----------------------------------------------------------------- render */

  _render() {
    const root = this._root
    root.replaceChildren()
    const state = this._state

    if (state.config === null) {
      root.append(h('div', { class: 'hint' }, state.error || '加载中…'))
      return
    }

    if (state.error !== '' && state.editor === null) {
      root.append(h('div', { class: 'err', role: 'alert' }, state.error))
    }
    if (state.notice !== '') {
      root.append(h('div', { class: 'notice', role: 'status' }, state.notice))
    }

    root.append(...this._renderLibrary())
    root.append(...this._renderImport())
    if (state.editor !== null) root.append(this._renderEditor())
    root.append(this._renderSettings())
  }

  _renderLibrary() {
    const state = this._state
    const locked = state.busy !== ''
    const out = [h('h3', null, '曲库')]
    if (state.songs.length === 0) {
      out.push(h('div', { class: 'hint' }, '还没有入库的歌曲。'))
      return out
    }
    out.push(h('div', { class: 'scroll' }, state.songs.map((song) => h('div', { class: 'song', key: song.id },
      h('div', null,
        h('div', null, song.title),
        h('div', { class: 'meta' },
          `${song.id} · ${song.line} · ${song.notes} 个音 · ${song.lines} 行 · ${fmt(song.durationSec, 1)}s` +
          (song.segmentation === 'manual' ? ' · 手工分行' : '') +
          (song.annotations > 0 ? ` · ${song.annotations} 条注释` : '') +
          (song.variants > 0 ? ` · ${song.variants} 个变体` : '')),
        song.intro === '' ? null : h('div', { class: 'meta' }, song.intro),
      ),
      h('div', { class: 'row' },
        h('button', { type: 'button', disabled: locked, onclick: () => this._openSong(song.id) }, '编辑'),
        h('button', { type: 'button', disabled: locked, onclick: () => this._deleteSong(song.id, song.title) }, '删除'),
      ),
    ))))
    return out
  }

  _renderImport() {
    const state = this._state
    const locked = state.busy !== ''
    const caps = state.caps
    const accept = caps === null ? '' : caps.importers.flatMap((importer) => importer.extensions).join(',')
    const out = [
      h('h3', null, '导入曲谱'),
      h('div', { class: 'row' },
        h('input', {
          type: 'file', accept, disabled: locked,
          onchange: (event) => this._onFile(event),
        }),
        h('span', { class: 'hint' }, caps === null ? '' : `支持：${caps.importers.map((importer) => importer.label).join('、')}`),
      ),
    ]

    const analysis = state.analysis
    if (analysis === null) return out

    out.push(h('div', { class: 'hint' },
      `${analysis.name}  ·  ${analysis.importerLabel}  ·  ${analysis.meta.bpm} bpm  ·  ` +
      `${analysis.meta.meter[0]}/${analysis.meta.meter[1]}  ·  ${fmt(analysis.meta.durationSec, 1)}s  ·  ` +
      `${analysis.candidates.length} 条候选`))
    out.push(h('div', { class: 'candidate-table' }, h('table', null,
      h('thead', null, h('tr', null,
        ['候选', '音符', '单声部', '和弦', '音域', '中位', '音/秒', '均长', '时段', '停顿', '歌词'].map((label) => h('th', null, label)),
      )),
      h('tbody', null, analysis.candidates.map((row) => h('tr', {
        key: row.id, class: state.candidateId === row.id ? 'on' : undefined,
      },
        h('td', null, h('button', {
          type: 'button', disabled: locked, 'aria-pressed': state.candidateId === row.id ? 'true' : 'false',
          title: candidateTitle(row),
          onclick: () => this._pickCandidate(row.id),
        }, row.label)),
        h('td', null, String(row.notes)),
        h('td', null, `${Math.round(row.monophonicRatio * 100)}%`),
        h('td', null, typeof row.chordShare === 'number' ? `${Math.round(row.chordShare * 100)}%` : '—'),
        h('td', null, `${row.low}–${row.high}`),
        h('td', null, typeof row.medianPitch === 'string' ? row.medianPitch : '—'),
        h('td', null, fmt(row.density, 1)),
        h('td', null, typeof row.meanBeats === 'number' ? `${fmt(row.meanBeats, 1)}拍` : '—'),
        h('td', null, typeof row.startBeat === 'number' && typeof row.endBeat === 'number' ? `${row.startBeat}–${row.endBeat}` : '—'),
        h('td', null, typeof row.longestGapBeats === 'number' ? `${fmt(row.longestGapBeats, 1)}拍` : '—'),
        h('td', null, row.lyrics > 0 ? String(row.lyrics) : '—'),
      ))),
    )))
    return out
  }

  _editorLines() {
    return this._state.editor === null ? [] : linesFromBreaks(this._state.editor)
  }

  _renderEditor() {
    const state = this._state
    const editor = state.editor
    const lines = linesFromBreaks(editor)
    const active = this._activeLine(lines)
    const filled = lines.reduce((sum, line) => sum + line.filled, 0)
    const locked = state.busy !== ''
    const button = (label, onclick, props = {}) => h('button', { type: 'button', disabled: locked, onclick, ...props }, label)
    const gapBreaks = breaksAtGaps(editor.notes, Number(editor.gapBeats))
    const syllables = splitSyllables(state.batch ?? '')

    const titleEl = h('h2', { class: 'editor-title', id: 'svs-editor-title', tabIndex: -1 }, editor.title || '未命名曲目')
    const headHint = h('div', { class: 'hint', style: { marginTop: '4px' } }, editorHeadHint(editor, lines))
    const filledEl = h('div', { class: 'hint' }, `已填歌词 ${filled} / ${editor.notes.length} 音`)
    const lineList = h('div', { class: 'line-list' },
      lines.map((line) => this._lineButton(line, active, locked)))
    const activeHeading = h('h4', { tabIndex: -1 }, `第 ${active === undefined ? 1 : active.i} 行`)
    const footerStatus = h('span', { class: 'hint', role: 'status' }, this._status(editor))

    const closeButton = button(this._dirty() ? '取消' : '关闭', () => this._closeEditor())
    const saveButton = button(editor.mode === 'create' ? '保存到曲库' : '保存修改', () => this._save(), { class: 'primary' })
    saveButton.disabled = locked || active === undefined || !editor.title.trim()
      || Boolean(state.batch?.trim()) || (editor.mode === 'edit' && !this._dirty())

    const lineTools = h('div', { class: 'row line-tools' },
      h('div', null,
        activeHeading,
        h('div', { class: 'hint' }, active === undefined ? '' : `${active.notes} 音 · 音符 ${active.first + 1}–${active.last + 1}`),
      ),
      h('div', { class: 'row', 'aria-label': '分行操作', role: 'group' },
        active !== undefined && active.i > 1 ? button('合并到上一行', () => this._mergeLine(active)) : null,
        active !== undefined && active.i > 1 ? button('行首前移', () => this._shiftBoundary(-1), { disabled: locked || lines[active.i - 2].notes <= 1 }) : null,
        active !== undefined && active.i > 1 ? button('行首后移', () => this._shiftBoundary(1), { disabled: locked || active.notes <= 1 }) : null,
      ),
    )

    let composerOrFill
    let composerInput = null
    let composerStatus = null
    let applyBatchButton = null
    if (state.batch === null) {
      composerOrFill = h('div', { class: 'row' }, button('整行填词', () => this._beginBatch()),
        h('span', { class: 'hint' }, '也可逐音填写；点「从此拆行」让该音成为下一行的开头。'))
    } else {
      composerInput = h('input', {
        type: 'text', disabled: locked, value: state.batch,
        placeholder: '例如：晚风吹过 / la la la la',
        oninput: (event) => this._onBatchInput(event.target.value),
        onkeydown: (event) => {
          if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return
          const current = this._activeLine(this._editorLines())
          if (current !== undefined && splitSyllables(this._state.batch ?? '').length === current.notes) this._applyBatch()
        },
      })
      composerStatus = h('div', { class: 'hint', role: 'status' },
        `${syllables.length} / ${active === undefined ? 0 : active.notes} 个音节 · 汉字逐字分配，其他音节用空格分隔；标点也会参与计数。`)
      applyBatchButton = button('套用到这一行', () => this._applyBatch(), {
        disabled: locked || active === undefined || syllables.length !== active.notes,
      })
      composerOrFill = h('div', { class: 'composer' },
        h('label', { class: 'field' }, '整行歌词', composerInput),
        composerStatus,
        h('div', { class: 'row' }, applyBatchButton, button('取消填词', () => this._cancelBatch())),
      )
    }

    const noteCells = active === undefined ? [] : editor.notes.slice(active.first, active.last + 1).map((note, offset) => {
      const index = active.first + offset
      const gap = index === 0 ? 0 : note.start - (editor.notes[index - 1].start + editor.notes[index - 1].dur)
      return h('div', { class: 'note-cell', key: String(index) },
        h('div', {
          class: 'note-meta',
          title: `起始 ${note.start} 拍 · 时值 ${note.dur} 拍${gap > 0 ? ` · 前方静音 ${fmt(gap, 2)} 拍` : ''}`,
        },
          h('span', { class: 'hint' }, `#${index + 1}`), h('strong', null, note.pitch)),
        h('input', {
          type: 'text', value: noteLyric(editor, index), placeholder: '—',
          disabled: locked || state.batch !== null,
          'aria-label': `音符 ${index + 1}（${note.pitch}）歌词`,
          oninput: (event) => this._onNoteInput(index, event.target.value),
        }),
        offset === 0
          ? h('span', { class: 'hint line-start' }, '行首')
          : button('从此拆行', () => this._splitNote(index), { class: 'split', 'aria-label': `从音符 ${index + 1} 拆行` }),
      )
    })

    const activeAnnotations = active === undefined
      ? []
      : (editor.annotations ?? []).filter((annotation) => Number(annotation.line) === active.i)
    const annotationRows = activeAnnotations.map((annotation) => h('div', { class: 'annotation-row', key: annotation.id },
      h('select', {
        disabled: locked, value: annotation.kind,
        'aria-label': `注释 ${annotation.id} 类型`,
        onchange: (event) => this._setAnnotationKind(annotation.id, event.target.value),
      }, ANNOTATION_KINDS.map((entry) => h('option', { value: entry.value }, entry.label))),
      h('input', {
        type: 'text', maxLength: MAX_ANNOTATION_TEXT, disabled: locked, value: annotation.text,
        placeholder: '例如：副歌加强气息，句尾渐弱',
        'aria-label': `注释 ${annotation.id} 内容`,
        oninput: (event) => this._setAnnotationText(annotation.id, event.target.value),
      }),
      button('删除', () => this._removeAnnotation(annotation.id), {
        class: 'split', 'aria-label': `删除注释 ${annotation.id}`,
      }),
    ))
    const annotationSection = active === undefined ? null : h('div', { class: 'annotations' },
      h('div', { class: 'annotations-head' },
        h('strong', null, '行内注释'),
        h('span', { class: 'hint' }, '给 LLM 的演唱 / 段落提示；保存在曲目里，不参与合成。'),
      ),
      ...annotationRows,
      annotationRows.length === 0 ? h('div', { class: 'annotation-empty' }, '这一行还没有注释。') : null,
      h('div', { class: 'row' }, button('添加注释', () => this._addAnnotation(active))),
    )

    const gapInput = h('input', {
      type: 'number', min: '0.01', step: 'any', style: { width: '76px' }, disabled: locked,
      value: String(editor.gapBeats), oninput: (event) => this._onGapInput(event.target.value),
    })
    const gapPreview = h('span', { class: 'hint' }, `预计 ${gapBreaks.length + 1} 行`)
    const applyGapButton = button('应用分行', () => this._changeBreaks(breaksAtGaps(editor.notes, Number(editor.gapBeats))), {
      disabled: locked || !Number.isFinite(Number(editor.gapBeats)) || Number(editor.gapBeats) <= 0 || sameBreaks(gapBreaks, editor.breaks),
    })

    const undoButton = state.previousBreaks === null ? null : button('撤销上次分行', () => this._undoBreaks())

    const section = h('section', { class: 'editor', 'aria-labelledby': 'svs-editor-title' },
      h('header', { class: 'editor-head' },
        h('div', null,
          h('div', { class: 'eyebrow' }, editor.mode === 'create' ? '导入新曲目' : '编辑曲目'),
          titleEl,
          headHint,
        ),
        filledEl,
      ),
      h('details', { class: 'song-fields' },
        h('summary', { class: 'hint' }, editor.mode === 'create' ? '曲目信息与移调' : '曲目信息'),
        h('div', { class: 'row' },
          h('label', { class: 'field grow' }, '歌曲标题',
            h('input', {
              type: 'text', maxLength: MAX_TITLE, disabled: locked, value: editor.title,
              oninput: (event) => this._onTitleInput(event.target.value),
            })),
          h('label', { class: 'field grow' }, '简介（可选）',
            h('input', {
              type: 'text', maxLength: MAX_INTRO, disabled: locked, value: editor.intro,
              oninput: (event) => this._onIntroInput(event.target.value),
            })),
          editor.mode === 'create' ? h('label', { class: 'field' }, '移调（半音）',
            h('select', {
              disabled: locked, value: String(editor.transpose),
              onchange: (event) => this._changeTranspose(Number(event.target.value)),
            }, Array.from({ length: TRANSPOSE_MAX - TRANSPOSE_MIN + 1 }, (_, index) => TRANSPOSE_MIN + index)
              .map((value) => h('option', { value: String(value) }, value > 0 ? `+${value}` : String(value))))) : null,
        ),
      ),
      active === undefined
        ? h('div', { class: 'line-work' }, '这条旋律没有可编辑的音符。')
        : h('div', { class: 'workspace' },
          h('nav', { class: 'line-nav', 'aria-label': '歌词行' },
            h('div', { class: 'eyebrow' }, '歌词行'),
            lineList,
          ),
          h('div', { class: 'line-work' },
            lineTools,
            composerOrFill,
            h('div', { class: 'notes-grid', role: 'group', 'aria-label': `第 ${active.i} 行的音符与歌词` }, noteCells),
            annotationSection,
            h('div', { class: 'row' }, undoButton),
            h('details', { class: 'auto-tools' },
              h('summary', { class: 'hint' }, '按静音自动分行'),
              h('div', { class: 'row' },
                h('label', null, '静音阈值（拍） ', gapInput),
                gapPreview,
                applyGapButton,
              ),
              h('div', { class: 'hint' }, '应用后会替换当前断点，但不会移动或清除任何歌词。'),
            ),
          ),
        ),
      state.error === '' ? null : h('div', { class: 'err editor-error', role: 'alert' }, state.error),
      h('footer', { class: 'editor-foot' },
        footerStatus,
        h('div', { class: 'row' }, closeButton, saveButton),
      ),
    )

    this._editorEl = section
    this._editorTitle = titleEl
    this._headHint = headHint
    this._filledEl = filledEl
    this._lineList = lineList
    this._activeHeading = activeHeading
    this._footerStatus = footerStatus
    this._closeButton = closeButton
    this._saveButton = saveButton
    this._composerInput = composerInput
    this._composerStatus = composerStatus
    this._applyBatchButton = applyBatchButton
    this._gapInput = gapInput
    this._gapPreview = gapPreview
    this._applyGapButton = applyGapButton
    this._annotationSection = annotationSection
    return section
  }

  _lineButton(line, active, locked) {
    return h('button', {
      type: 'button', class: 'line-choice', disabled: locked,
      'aria-current': active !== undefined && active.first === line.first ? 'true' : undefined,
      'aria-label': `第 ${line.i} 行，${line.filled} / ${line.notes} 音已填，${line.lyric || '未填歌词'}${line.annotationCount > 0 ? `，${line.annotationCount} 条注释` : ''}`,
      onclick: () => {
        if (active === undefined || active.first === line.first) return
        this._selectLine(line.first)
      },
    },
      h('span', null, String(line.i).padStart(2, '0')),
      h('span', { class: 'line-preview', title: line.lyric }, line.lyric || '未填歌词'),
      h('span', { class: 'hint line-count' },
        `${line.filled}/${line.notes} 音 · ${fmt(line.start * 60 / this._state.editor.bpm, 1)} 秒` +
        (line.annotationCount > 0 ? ` · ${line.annotationCount} 注` : '')),
    )
  }

  _renderSettings() {
    const state = this._state
    const config = state.config
    const locked = state.busy !== ''
    const synths = state.caps === null ? [] : state.caps.synths
    const voicebanks = state.voicebanks
    const singers = voicebanks
    const selected = singers.find((bank) => bank.id === config.dcsynthSinger)
    const speakers = selected?.speakers ?? []

    const details = h('details', { class: 'settings' },
      h('summary', null, '合成服务设置'),
      h('div', { class: 'row' },
        h('select', {
          disabled: locked, value: config.synthProvider ?? '',
          onchange: (event) => { state.config = { ...config, synthProvider: event.target.value }; this._render() },
        },
          h('option', { value: '' }, synths.length === 1 ? `自动：${synths[0].label}` : '自动（仅注册一个时可用）'),
          ...synths.map((synth) => h('option', { value: synth.id }, synth.label))),
        h('input', {
          type: 'text', class: 'grow', placeholder: 'https://your-svs-api/synthesize',
          disabled: locked, value: config.synthUrl ?? '',
          oninput: (event) => { state.config = { ...state.config, synthUrl: event.target.value } },
        }),
        h('button', { type: 'button', disabled: locked, onclick: () => this._saveConfig() }, '保存'),
      ),
      h('div', { class: 'row' },
        h('input', {
          type: 'password', autocomplete: 'new-password', class: 'grow', disabled: locked,
          placeholder: config.dcsynthTokenConfigured ? 'Token 已保存；输入新值可替换' : 'DCsynth API Token',
          value: state.tokenInput,
          oninput: (event) => { state.tokenInput = event.target.value },
        }),
        config.dcsynthTokenConfigured
          ? h('button', { type: 'button', disabled: locked, onclick: () => this._clearToken() }, '清除凭证')
          : null,
        h('span', { class: 'hint' }, config.dcsynthTokenConfigured
          ? '凭证已在本机配置文件保存（不会回传到浏览器）。'
          : '填写 DCsynth Bearer Token 后保存。'),
      ),
      h('div', { class: 'row' },
        h('input', {
          type: 'text', class: 'grow', placeholder: 'DCsynth API 基础地址',
          disabled: locked, value: config.dcsynthBaseUrl ?? '',
          oninput: (event) => { state.config = { ...state.config, dcsynthBaseUrl: event.target.value } },
        }),
        h('select', {
          disabled: locked, value: config.dcsynthSinger ?? '',
          onchange: (event) => {
            const bank = voicebanks.find((entry) => entry.id === event.target.value)
            state.config = {
              ...state.config,
              dcsynthSinger: event.target.value,
              dcsynthEngine: bank?.arch ?? 'diffsinger',
              dcsynthSpeaker: '',
            }
            this._render()
          },
        },
          h('option', { value: '' }, '选择 DCsynth 声库'),
          ...singers.map((bank) => h('option', { value: bank.id }, `${bank.name} · ${bank.arch}`))),
        speakers.length === 0 ? null : h('select', {
          disabled: locked, value: config.dcsynthSpeaker ?? '',
          onchange: (event) => { state.config = { ...state.config, dcsynthSpeaker: event.target.value } },
        },
          h('option', { value: '' }, '默认音色'),
          ...speakers.map((speaker) => h('option', { value: String(speaker) }, String(speaker)))),
        h('button', { type: 'button', disabled: locked, onclick: () => this._saveConfig() }, '保存'),
      ),
      h('div', { class: 'row' },
        h('label', { class: 'hint' }, '并发送出的句数'),
        h('input', {
          type: 'number', min: '1', max: '16', class: 'narrow', disabled: locked,
          value: String(config.synthConcurrency ?? 3),
          oninput: (event) => { state.config = { ...state.config, synthConcurrency: Number(event.target.value) } },
        }),
        h('label', { class: 'hint' }, '每句重试次数'),
        h('input', {
          type: 'number', min: '0', max: '5', class: 'narrow', disabled: locked,
          value: String(config.synthRetries ?? 2),
          oninput: (event) => { state.config = { ...state.config, synthRetries: Number(event.target.value) } },
        }),
        h('button', { type: 'button', disabled: locked, onclick: () => this._saveConfig() }, '保存'),
        h('span', { class: 'hint' }, '并发越大整曲越快；只有限流、超时、5xx 这类失败才会重试。'),
      ),
      h('div', { class: 'hint' },
        state.voicebankError !== ''
          ? `声库目录不可用：${state.voicebankError}`
          : voicebanks.length > 0
            ? `已加载 ${voicebanks.length} 个可用声库；Token 保存在本机 dclilt 配置文件中，API 不会回传凭证。`
            : '声库目录不可用或当前没有可用声库。'),
    )
    details.open = this._settingsOpen
    details.addEventListener('toggle', () => { this._settingsOpen = details.open })
    return details
  }

  /* -------------------------------------------------------------- mutations */

  _focusEditor() {
    setTimeout(() => {
      try {
        this._editorEl?.scrollIntoView({ block: 'nearest' })
        this._editorTitle?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _focusLineHeading() {
    setTimeout(() => {
      try {
        this._activeHeading?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _focusComposer() {
    setTimeout(() => {
      try {
        this._composerInput?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _refreshChrome() {
    const state = this._state
    const editor = state.editor
    if (editor === null || !this._editorEl) return
    const lines = linesFromBreaks(editor)
    const active = this._activeLine(lines)
    const locked = state.busy !== ''
    const filled = lines.reduce((sum, line) => sum + line.filled, 0)
    if (this._editorTitle) this._editorTitle.textContent = editor.title || '未命名曲目'
    if (this._headHint) this._headHint.textContent = editorHeadHint(editor, lines)
    if (this._filledEl) this._filledEl.textContent = `已填歌词 ${filled} / ${editor.notes.length} 音`
    if (this._lineList) this._lineList.replaceChildren(...lines.map((line) => this._lineButton(line, active, locked)))
    this._refreshFooter(editor, active)
    this._refreshComposer(active)
  }

  _refreshFooter(editor = this._state.editor, active = this._activeLine(this._editorLines())) {
    if (editor === null) return
    if (this._footerStatus) this._footerStatus.textContent = this._status(editor)
    if (this._closeButton) this._closeButton.textContent = this._dirty() ? '取消' : '关闭'
    if (this._saveButton) {
      this._saveButton.disabled = this._state.busy !== '' || active === undefined || !editor.title.trim()
        || Boolean(this._state.batch?.trim()) || (editor.mode === 'edit' && !this._dirty())
    }
  }

  _refreshComposer(active = this._activeLine(this._editorLines())) {
    const state = this._state
    if (state.batch === null || !this._composerStatus) return
    const syllables = splitSyllables(state.batch)
    const notes = active === undefined ? 0 : active.notes
    this._composerStatus.textContent = `${syllables.length} / ${notes} 个音节 · 汉字逐字分配，其他音节用空格分隔；标点也会参与计数。`
    if (this._applyBatchButton) this._applyBatchButton.disabled = state.busy !== '' || active === undefined || syllables.length !== notes
    this._refreshFooter(state.editor, active)
  }

  _refreshGap() {
    const editor = this._state.editor
    if (editor === null || !this._gapInput) return
    const gap = Number(editor.gapBeats)
    const valid = Number.isFinite(gap) && gap > 0
    const breaks = valid ? breaksAtGaps(editor.notes, gap) : []
    if (this._gapPreview) this._gapPreview.textContent = `预计 ${breaks.length + 1} 行`
    if (this._applyGapButton) {
      this._applyGapButton.disabled = this._state.busy !== '' || !valid || sameBreaks(breaks, editor.breaks)
    }
  }

  _onTitleInput(value) {
    if (this._state.editor === null) return
    this._state.editor = { ...this._state.editor, title: value }
    this._refreshChrome()
  }

  _onIntroInput(value) {
    if (this._state.editor === null) return
    this._state.editor = { ...this._state.editor, intro: value }
    this._refreshChrome()
  }

  _onNoteInput(index, value) {
    if (this._state.editor === null) return
    this._state.editor = editedLyrics(this._state.editor, [[index, value]])
    this._refreshChrome()
  }

  _onBatchInput(value) {
    this._state.batch = value
    this._refreshComposer()
  }

  _onGapInput(value) {
    if (this._state.editor === null) return
    this._state.editor = { ...this._state.editor, gapBeats: value }
    this._refreshGap()
  }

  _addAnnotation(active) {
    const editor = this._state.editor
    if (editor === null || active === undefined) return
    const annotation = { id: newAnnotationId(), line: active.i, kind: 'sing', text: '' }
    this._state.editor = { ...editor, annotations: [...(editor.annotations ?? []), annotation] }
    this._render()
    setTimeout(() => {
      try {
        this._annotationSection?.querySelector(`input[aria-label="注释 ${annotation.id} 内容"]`)?.focus({ preventScroll: true })
      } catch {
        /* focus is best-effort */
      }
    }, 0)
  }

  _setAnnotationText(id, value) {
    const editor = this._state.editor
    if (editor === null) return
    const annotations = (editor.annotations ?? []).map((annotation) => (
      annotation.id === id ? { ...annotation, text: value } : annotation
    ))
    this._state.editor = { ...editor, annotations }
    this._refreshChrome()
  }

  _setAnnotationKind(id, kind) {
    const editor = this._state.editor
    if (editor === null || !ANNOTATION_KINDS.some((entry) => entry.value === kind)) return
    const annotations = (editor.annotations ?? []).map((annotation) => (
      annotation.id === id ? { ...annotation, kind } : annotation
    ))
    this._state.editor = { ...editor, annotations }
    this._refreshChrome()
  }

  _removeAnnotation(id) {
    const editor = this._state.editor
    if (editor === null) return
    this._state.editor = {
      ...editor,
      annotations: (editor.annotations ?? []).filter((annotation) => annotation.id !== id),
    }
    this._render()
    this._focusLineHeading()
  }

  async _selectLine(first) {
    if (!(await this._canLeaveBatch())) return
    this._state.selectedNote = first
    this._state.batch = null
    this._render()
    this._focusLineHeading()
  }

  async _changeBreaks(breaks, anchor = this._state.selectedNote) {
    if (!(await this._canLeaveBatch()) || this._state.editor === null) return
    const editor = this._state.editor
    const oldLines = lineBounds(editor.notes, editor.breaks)
    const newLines = lineBounds(editor.notes, breaks)
    const annotations = remapDraftAnnotations(editor.annotations, oldLines, newLines)
    this._state.previousBreaks = editor.breaks
    this._state.editor = { ...editor, breaks, annotations }
    this._state.selectedNote = anchor
    this._state.batch = null
    this._render()
    this._focusLineHeading()
  }

  _splitNote(index) {
    const editor = this._state.editor
    if (editor === null) return
    const breaks = [...editor.breaks, index].sort((a, b) => a - b)
    this._changeBreaks(breaks, index)
  }

  _mergeLine(active) {
    const editor = this._state.editor
    if (editor === null) return
    this._changeBreaks(editor.breaks.filter((index) => index !== active.first))
  }

  _shiftBoundary(amount) {
    const editor = this._state.editor
    if (editor === null) return
    const active = this._activeLine(linesFromBreaks(editor))
    if (active === undefined) return
    const first = active.first + amount
    this._changeBreaks(editor.breaks.map((index) => (index === active.first ? first : index)), first)
  }

  async _undoBreaks() {
    if (!(await this._canLeaveBatch()) || this._state.editor === null || this._state.previousBreaks === null) return
    const editor = this._state.editor
    const previous = this._state.previousBreaks
    const oldLines = lineBounds(editor.notes, editor.breaks)
    const newLines = lineBounds(editor.notes, previous)
    const annotations = remapDraftAnnotations(editor.annotations, oldLines, newLines)
    this._state.editor = { ...editor, breaks: previous, annotations }
    this._state.previousBreaks = null
    this._state.batch = null
    this._render()
    this._focusLineHeading()
  }

  _beginBatch() {
    this._state.batch = ''
    this._render()
    this._focusComposer()
  }

  async _cancelBatch() {
    if (!(await this._canLeaveBatch())) return
    this._state.batch = null
    this._render()
    this._focusLineHeading()
  }

  _applyBatch() {
    const state = this._state
    const editor = state.editor
    if (editor === null) return
    const active = this._activeLine(linesFromBreaks(editor))
    if (active === undefined) return
    const syllables = splitSyllables(state.batch ?? '')
    if (syllables.length !== active.notes) return
    state.editor = editedLyrics(editor, syllables.map((value, index) => [active.first + index, value]))
    state.batch = null
    this._render()
    this._focusLineHeading()
  }

  async _changeTranspose(value) {
    const state = this._state
    const editor = state.editor
    if (editor === null || editor.mode !== 'create' || state.analysis === null || state.candidateId === null || value === editor.transpose) return
    state.busy = 'preview'
    state.error = ''
    this._render()
    try {
      const body = await this._transportUsed.preview({
        sha256: state.analysis.sha256,
        importer: state.analysis.importer,
        name: state.fileName,
        candidateId: state.candidateId,
        transpose: value,
        gapBeats: state.config.phraseGapBeats,
      })
      if (editor.notes.length !== body.notes.length || body.notes.some((note, index) => (
        note.start !== editor.notes[index].start || note.dur !== editor.notes[index].dur
      ))) throw new Error('移调后音符位置发生变化，未替换当前草稿。')
      state.editor = { ...editor, notes: body.notes, transpose: value }
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  /* ---------------------------------------------------------------- actions */

  async _openSong(id) {
    const state = this._state
    if (state.editor?.songId === id || !(await this._canLeaveEditor())) return
    state.busy = 'open'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      const body = await this._transportUsed.getSong(id)
      const song = body.song
      const breaks = song.lines.slice(1).map((line) => line.first)
      const intro = song.intro ?? ''
      const annotations = Array.isArray(song.annotations) ? song.annotations.map((annotation) => ({ ...annotation })) : []
      this._resetLineTools()
      state.analysis = null
      state.candidateId = null
      state.editor = {
        mode: 'edit', songId: song.id, updatedAt: song.updatedAt, notes: song.notes, lyrics: {},
        breaks, originalBreaks: breaks, gapBeats: song.segmentation?.gapBeats ?? state.config.phraseGapBeats,
        title: song.title, originalTitle: song.title, intro, originalIntro: intro, bpm: song.bpm,
        annotations, originalAnnotations: annotations.map((annotation) => ({ ...annotation })),
      }
      state.busy = ''
      this._render()
      this._focusEditor()
    } catch (error) {
      state.busy = ''
      state.error = messageOf(error)
      this._render()
    }
  }

  async _preview(analysis, name, candidateId, transpose, keep) {
    const state = this._state
    state.busy = 'preview'
    state.error = ''
    this._render()
    try {
      const body = await this._transportUsed.preview({
        sha256: analysis.sha256,
        importer: analysis.importer,
        name,
        candidateId,
        transpose,
        gapBeats: state.config.phraseGapBeats,
      })
      if (keep !== undefined) {
        // Keep note-indexed edits only if this importer preserved the note sequence.
        if (keep.notes.length !== body.notes.length || body.notes.some((note, index) => (
          note.start !== keep.notes[index].start || note.dur !== keep.notes[index].dur
        ))) throw new Error('移调后音符位置发生变化，未替换当前草稿。')
        state.editor = { ...keep, notes: body.notes, transpose }
        this._state.busy = ''
        this._render()
        return
      }
      const breaks = body.lines.slice(1).map((line) => line.first)
      const title = name.replace(/\.[^.]+$/, '') || '未命名曲目'
      this._resetLineTools()
      state.editor = {
        mode: 'create', songId: null, candidateId, notes: body.notes, lyrics: {},
        breaks, originalBreaks: breaks, gapBeats: body.gapBeats,
        title, originalTitle: title, intro: '', originalIntro: '', transpose, bpm: body.meta.bpm,
        annotations: [], originalAnnotations: [],
      }
      state.candidateId = candidateId
      state.busy = ''
      this._render()
      this._focusEditor()
    } catch (error) {
      state.busy = ''
      state.error = messageOf(error)
      this._render()
    }
  }

  async _onFile(event) {
    const file = event?.target?.files?.[0]
    if (!file) return
    if (!(await this._canLeaveEditor())) {
      event.target.value = ''
      return
    }
    const state = this._state
    this._resetLineTools()
    state.busy = 'analyze'
    state.error = ''
    state.notice = ''
    state.analysis = null
    state.candidateId = null
    state.editor = null
    state.fileName = file.name
    this._render()
    try {
      const body = await this._transportUsed.analyze(file, file.name)
      state.analysis = body
      if ((body.candidates ?? []).length === 1) {
        await this._preview(body, file.name, body.candidates[0].id, 0)
      }
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
      if (event.target) event.target.value = ''
    }
  }

  async _pickCandidate(id) {
    const state = this._state
    if (state.analysis === null) return
    if (state.editor?.mode === 'create' && id === state.candidateId) return
    if (!(await this._canLeaveEditor())) return
    state.notice = ''
    await this._preview(state.analysis, state.fileName, id, 0)
  }

  async _save() {
    const state = this._state
    const editor = state.editor
    if (editor === null || !editor.title.trim() || state.batch?.trim()) return
    const syllableEdits = Object.entries(editor.lyrics).map(([index, syllable]) => ({ index: Number(index), syllable }))
    if (syllableEdits.length > 0 && state.caps?.songEditor?.syllableEdits !== true) {
      state.error = '当前服务尚未加载歌词保存功能。本次没有写入曲库，修改仍在当前草稿中。'
      this._render()
      return
    }
    const annotations = cleanAnnotations(editor.annotations)
    const annotationsChanged = !sameAnnotations(editor.originalAnnotations, annotations)
    if (annotationsChanged && state.caps?.songEditor?.annotations !== true) {
      state.error = '当前服务尚未加载行内注释功能。本次没有写入曲库，修改仍在当前草稿中。'
      this._render()
      return
    }
    state.busy = 'save'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      if (editor.mode === 'create') {
        const body = await this._transportUsed.createSong({
          sha256: state.analysis.sha256,
          importer: state.analysis.importer,
          candidateId: state.candidateId,
          name: state.fileName,
          title: editor.title,
          intro: editor.intro,
          transpose: editor.transpose,
          breaks: editor.breaks,
          syllableEdits,
          annotations,
        })
        state.notice = `已入库：${body.song.title}（${body.song.notes} 个音，${body.song.lines} 行）`
        state.analysis = null
        state.candidateId = null
        state.editor = null
      } else {
        const patch = {
          ...(editor.title !== editor.originalTitle ? { title: editor.title } : {}),
          ...(editor.intro !== editor.originalIntro ? { intro: editor.intro } : {}),
          ...(!sameBreaks(editor.originalBreaks, editor.breaks) ? { breaks: editor.breaks } : {}),
          ...(annotationsChanged ? { annotations } : {}),
          expectedUpdatedAt: editor.updatedAt,
          syllableEdits,
        }
        const body = await this._transportUsed.updateSong(editor.songId, patch)
        state.notice = `已保存：${body.song.title}（${body.song.lines} 行）`
        state.editor = null
      }
      this._resetLineTools()
      await this._refreshSongs()
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  async _refreshSongs() {
    try {
      const body = await this._transportUsed.listSongs()
      this._state.songs = body.songs ?? []
    } catch (error) {
      this._state.error = messageOf(error)
    }
  }

  async _deleteSong(id, label) {
    const state = this._state
    const dirtyEdit = state.editor?.songId === id && this._dirty()
    const question = dirtyEdit
      ? `删除《${label}》？这首曲目未保存的修改也会丢失。`
      : `删除《${label}》？`
    if (!(await this._confirm(question, { confirmLabel: '删除', danger: true }))) return
    state.busy = `rm:${id}`
    state.error = ''
    state.notice = ''
    this._render()
    try {
      await this._transportUsed.deleteSong(id)
      if (state.editor?.songId === id) {
        state.editor = null
        this._resetLineTools()
      }
      await this._refreshSongs()
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  async _closeEditor() {
    if (!(await this._canLeaveEditor())) return
    this._state.editor = null
    this._state.candidateId = null
    this._resetLineTools()
    this._state.error = ''
    this._render()
  }

  async _refreshCaps() {
    try {
      this._state.caps = await this._transportUsed.capabilities()
    } catch {
      /* a saved config is still a success; capabilities are advisory */
    }
  }

  async _saveConfig(extra = {}) {
    const state = this._state
    const config = state.config
    const token = state.tokenInput.trim()
    const patch = {
      synthProvider: config.synthProvider,
      synthUrl: config.synthUrl,
      synthKeyEnv: config.synthKeyEnv,
      defaultVoice: config.defaultVoice,
      dcsynthBaseUrl: config.dcsynthBaseUrl,
      dcsynthSinger: config.dcsynthSinger,
      dcsynthEngine: config.dcsynthEngine,
      dcsynthSpeaker: config.dcsynthSpeaker,
      phraseGapBeats: config.phraseGapBeats,
      synthConcurrency: config.synthConcurrency,
      synthRetries: config.synthRetries,
      ...(token === '' ? {} : { dcsynthToken: token }),
      ...extra,
    }
    state.busy = 'config'
    state.error = ''
    state.notice = ''
    this._render()
    try {
      state.config = await this._transportUsed.saveConfig(patch)
      state.tokenInput = ''
      state.notice = extra.clearDcsynthToken === true ? '已清除 DCsynth Token。' : '已保存。'
      await this._refreshCaps()
    } catch (error) {
      state.error = messageOf(error)
    } finally {
      state.busy = ''
      this._render()
    }
  }

  async _clearToken() {
    if (!(await this._confirm('确定清除本机保存的 DCsynth Token？', { confirmLabel: '清除', danger: true }))) return
    await this._saveConfig({ clearDcsynthToken: true })
  }
}

if (typeof customElements !== 'undefined' && customElements.get('svs-panel') === undefined) {
  customElements.define('svs-panel', SvsPanel)
}
