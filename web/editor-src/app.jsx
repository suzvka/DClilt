/**
 * Piano-roll workbench application (sidebar library + session canvases, top
 * bar with title/language/save state, the omni-score editor and a read-only
 * line/tag summary drawer).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { serializeOsr } from '@yungui/omni-score'
import { getStudioPlayer } from '@yungui/omni-score/react'
import { createEditorBackend } from './backend.js'
import { EditorSession } from './editor-core.jsx'
import {
  PRIMARY_TRACK_ID, prepareEditorDoc, singleTrackSaveDoc, sortByStart, sparseNoteLanguages,
} from './doc-model.js'

const LANGUAGES = [
  { code: 'zh', label: '中文 (zh)' },
  { code: 'en', label: '英文 (en)' },
]
const LANGUAGE_CODE_RE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/

function validLang(value) {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (code === '') return 'zh'
  return code.length <= 24 && LANGUAGE_CODE_RE.test(code) ? code : 'zh'
}

function normalizeMeter(value) {
  if (Array.isArray(value) && value.length === 2) {
    const beats = Number(value[0])
    const unit = Number(value[1])
    if (Number.isFinite(beats) && beats > 0 && Number.isFinite(unit) && unit > 0) return [beats, unit]
  }
  return [4, 4]
}

function isConflict(error) {
  return error?.status === 409
    || error?.code === 'conflict'
    || error?.body?.code === 'conflict'
}

function fmtDuration(sec) {
  const value = Number(sec)
  if (!Number.isFinite(value) || value <= 0) return '0s'
  return value >= 60 ? `${Math.floor(value / 60)}分${Math.round(value % 60)}秒` : `${value.toFixed(1)} 秒`
}

function fmtClock(date) {
  return date instanceof Date ? date.toLocaleTimeString('zh-CN', { hour12: false }) : ''
}

function normalizeBreaks(list, count) {
  const out = new Set()
  for (const value of Array.isArray(list) ? list : []) {
    const index = Number(value)
    if (Number.isInteger(index) && index > 0 && index < count) out.add(index)
  }
  return [...out].sort((a, b) => a - b)
}

function summarizeLines(doc, breaks, tags, annotations) {
  const tracks = Array.isArray(doc?.tracks) ? doc.tracks : []
  const track = tracks.find((item) => item.id === PRIMARY_TRACK_ID) ?? tracks.find((item) => item.kind === 'vocal')
  const notes = track && Array.isArray(track.notes) ? sortByStart(track.notes) : []
  const safeBreaks = normalizeBreaks(breaks, notes.length)
  const bounds = [0, ...safeBreaks, notes.length]
  const ppq = Number(doc?.ticksPerBeat) > 0 ? Number(doc.ticksPerBeat) : 1000
  const out = []
  for (let i = 0; i < bounds.length - 1; i++) {
    const first = bounds[i]
    const last = bounds[i + 1] - 1
    if (last < first) continue
    const slice = notes.slice(first, last + 1)
    const lastNote = slice[slice.length - 1]
    out.push({
      line: i + 1,
      first,
      last,
      startBeat: Math.round((slice[0].start / ppq) * 100) / 100,
      endBeat: Math.round(((lastNote.start + lastNote.length) / ppq) * 100) / 100,
      noteCount: slice.length,
      lyric: slice.map((note) => (note.lyric === '' || note.lyric === undefined ? '-' : note.lyric)).slice(0, 24).join(' '),
      tag: Array.isArray(tags) ? (tags[i] ?? '') : '',
      annotations: (Array.isArray(annotations) ? annotations : []).filter((item) => item.line === i + 1),
    })
  }
  return out
}

function downloadText(filename, text, type) {
  const blob = new Blob([text], { type })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function safeFilename(title) {
  return String(title || 'score').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'score'
}

export function WorkspaceApp({ transport, writable = true, songs, caps, onOpenLineEditor, onBack, onReady }) {
  const canWrite = writable !== false

  const [songsList, setSongsList] = useState(() => (Array.isArray(songs) ? songs : []))
  const [canvases, setCanvases] = useState([])
  const [canvasesLoading, setCanvasesLoading] = useState(false)
  const [canvasesError, setCanvasesError] = useState('')
  const [canvasUnsupported, setCanvasUnsupported] = useState(false)
  const [query, setQuery] = useState('')
  const [sideOpen, setSideOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth >= 900))

  const [active, setActive] = useState(null)
  const [sessionEpoch, setSessionEpoch] = useState(0)
  const [title, setTitle] = useState('')
  const [language, setLanguage] = useState('zh')
  const [meter, setMeter] = useState(() => [4, 4])
  const [baseline, setBaseline] = useState({ updatedAt: '', title: '', language: 'zh' })
  const [docSnapshot, setDocSnapshot] = useState(null)
  const [docDirty, setDocDirty] = useState(false)
  const [breaks, setBreaks] = useState([])
  const [tags, setTags] = useState([])
  const [annotations, setAnnotations] = useState([])
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState(null)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(null)
  const [loadingDoc, setLoadingDoc] = useState(false)
  const [leaveAsk, setLeaveAsk] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [lexiconEpoch, setLexiconEpoch] = useState(0)

  const studioRef = useRef(null)
  const leaveResolveRef = useRef(null)
  const latest = useRef({})
  const dirtyRef = useRef(false)
  /** Bumped on every doc/title/language edit so a save finishing late knows whether it is still current. */
  const editEpochRef = useRef(0)
  /** Bumped whenever another document is loaded so stale save responses never touch the new one. */
  const docEpochRef = useRef(0)
  /** Synchronous guard against double-click saves racing before `saving` state renders. */
  const savingRef = useRef(false)

  const metaDirty = active !== null && (title.trim() !== baseline.title || language !== baseline.language)
  const dirty = active !== null && (docDirty || metaDirty)
  dirtyRef.current = dirty
  latest.current = {
    transport, title, language, baseline, docSnapshot, docDirty, active, saving, conflict, breaks, tags, annotations,
  }

  const refreshCanvases = useCallback(async () => {
    const current = latest.current.transport
    if (typeof current?.listCanvases !== 'function') {
      setCanvasUnsupported(true)
      setCanvases([])
      return
    }
    setCanvasUnsupported(false)
    setCanvasesLoading(true)
    setCanvasesError('')
    try {
      const result = await current.listCanvases()
      const list = Array.isArray(result) ? result : result?.canvases ?? []
      setCanvases(Array.isArray(list) ? list : [])
    } catch (err) {
      setCanvasesError(err?.message || String(err))
    } finally {
      setCanvasesLoading(false)
    }
  }, [])

  useEffect(() => {
    if (Array.isArray(songs)) setSongsList(songs)
  }, [songs])

  useEffect(() => {
    let cancelled = false
    if (typeof transport?.listSongs === 'function') {
      transport.listSongs().then((result) => {
        if (cancelled) return
        const list = Array.isArray(result) ? result : result?.songs ?? []
        if (Array.isArray(list)) setSongsList(list)
      }).catch(() => {})
    }
    void refreshCanvases()
    return () => { cancelled = true }
  }, [transport, refreshCanvases])

  const backend = useMemo(() => createEditorBackend(transport, {
    getLanguage: () => latest.current.language,
    // Lexicon loaded (or degraded) → bump renderConfig so omni-score rebuilds
    // segment payloads with the new phoneme resolver; fingerprints stay stable.
    onVoicePrepared: () => setLexiconEpoch((value) => value + 1),
  }), [transport])

  const docForMeta = docSnapshot ?? active?.initialDoc ?? null
  const noteLanguages = useMemo(() => (docForMeta ? sparseNoteLanguages(docForMeta) : {}), [docForMeta])
  const languagesKey = useMemo(() => JSON.stringify(noteLanguages), [noteLanguages])
  const tempo = docForMeta?.tempo ?? 120
  const ticksPerBeat = docForMeta?.ticksPerBeat ?? 1000
  const renderConfig = useMemo(() => ({
    bpm: tempo,
    ticksPerBeat,
    language,
    meter,
    noteLanguages,
    lexiconEpoch,
  }), [tempo, ticksPerBeat, language, meter, languagesKey, lexiconEpoch])

  const languageOptions = useMemo(() => {
    const extras = []
    for (const code of [baseline.language, language]) {
      if (typeof code === 'string' && code !== ''
        && !LANGUAGES.some((item) => item.code === code) && !extras.includes(code)) {
        extras.push(code)
      }
    }
    return extras.length === 0
      ? LANGUAGES
      : [...LANGUAGES, ...extras.map((code) => ({ code, label: `原语言 (${code})` }))]
  }, [baseline.language, language])

  const requestLeave = useCallback(() => {
    if (!dirtyRef.current) return Promise.resolve(true)
    return new Promise((resolve) => {
      leaveResolveRef.current = resolve
      setLeaveAsk(true)
    })
  }, [])

  const settleLeave = useCallback((answer) => {
    const resolve = leaveResolveRef.current
    leaveResolveRef.current = null
    setLeaveAsk(false)
    if (typeof resolve === 'function') resolve(answer)
  }, [])

  const save = useCallback(async () => {
    const cur = latest.current
    if (cur.active === null || cur.saving || savingRef.current || !cur.transport) return false
    const source = cur.active.source
    const isSong = source.kind === 'song'
    const saveTitle = cur.title.trim() || (isSong ? '未命名乐谱' : '未命名画布')
    const saveLanguage = cur.language
    const languageChanged = saveLanguage !== cur.baseline.language
    const score = singleTrackSaveDoc(cur.docSnapshot ?? cur.active.initialDoc, {
      title: saveTitle,
      language: saveLanguage,
    })
    const epoch = editEpochRef.current
    const docEpoch = docEpochRef.current
    savingRef.current = true
    setSaving(true)
    setError('')
    try {
      let nextUpdatedAt
      let nextTitle
      let savedCanvas = null
      if (isSong) {
        if (typeof cur.transport.saveSongScore !== 'function') throw new Error('当前宿主不支持整谱保存')
        const result = await cur.transport.saveSongScore(source.id, {
          score,
          expectedUpdatedAt: cur.baseline.updatedAt,
          title: saveTitle,
          ...(languageChanged ? { language: saveLanguage } : {}),
        })
        const song = result?.song ?? result
        nextUpdatedAt = song?.updatedAt ?? cur.baseline.updatedAt
        nextTitle = typeof song?.title === 'string' ? song.title : saveTitle
      } else {
        if (typeof cur.transport.saveCanvas !== 'function') throw new Error('当前宿主不支持画布保存')
        const result = await cur.transport.saveCanvas(source.key, {
          score,
          expectedUpdatedAt: cur.baseline.updatedAt,
          title: saveTitle,
          ...(languageChanged ? { language: saveLanguage } : {}),
        })
        savedCanvas = result?.canvas ?? result ?? {}
        nextUpdatedAt = result?.updatedAt ?? savedCanvas.updatedAt ?? cur.baseline.updatedAt
        nextTitle = typeof savedCanvas.title === 'string' ? savedCanvas.title : saveTitle
        setCanvases((list) => list.map((item) => (
          item.key === source.key ? { ...item, ...savedCanvas, key: item.key, updatedAt: nextUpdatedAt } : item
        )))
      }
      // Another document was loaded while this request was in flight: its
      // response must not leak into the new session's baseline or banners.
      if (docEpochRef.current !== docEpoch) return true
      const editedDuringSave = editEpochRef.current !== epoch
      setBaseline({ updatedAt: nextUpdatedAt, title: nextTitle, language: saveLanguage })
      if (!editedDuringSave) {
        setTitle(nextTitle)
        if (savedCanvas !== null) {
          setBreaks((prev) => (Array.isArray(savedCanvas.breaks) ? savedCanvas.breaks : prev))
          setTags((prev) => (Array.isArray(savedCanvas.tags) ? savedCanvas.tags : prev))
        }
        setDocDirty(false)
        setSavedAt(new Date())
      }
      setConflict(null)
      return true
    } catch (err) {
      if (docEpochRef.current === docEpoch) {
        if (isConflict(err)) {
          setConflict({ message: err?.message || '曲目已在别处更新，请重新加载最新版或下载当前乐谱备份。' })
        } else {
          setError(err?.message || String(err))
        }
      }
      return false
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }, [])

  const openDocument = useCallback(async (ref, options = {}) => {
    const cur = latest.current
    if (!ref || !cur.transport) return false
    if (!options.skipConfirm && dirtyRef.current) {
      const ok = await requestLeave()
      if (!ok) return false
    }
    setLoadingDoc(true)
    setError('')
    setConflict(null)
    try {
      try { getStudioPlayer().stop() } catch { /* no audio session yet */ }
      let loaded
      if (ref.kind === 'song') {
        if (typeof cur.transport.getSong !== 'function') throw new Error('当前宿主不支持读取曲目')
        const body = await cur.transport.getSong(ref.id)
        const song = body?.song ?? body
        if (!song || !song.score || !Array.isArray(song.score.tracks)) {
          throw new Error('曲目缺少 StudioDoc v2 数据，无法在钢琴窗中打开')
        }
        const lang = validLang(song.language ?? song.score.tracks?.[0]?.language)
        const songBreaks = Array.isArray(song.lines)
          ? song.lines.slice(1).map((line) => line.first)
          : (Array.isArray(song.breaks) ? song.breaks : [])
        loaded = {
          source: { kind: 'song', id: song.id ?? ref.id },
          title: song.title ?? '',
          language: lang,
          meter: normalizeMeter(song.meter ?? song.score?.meter),
          baseline: { updatedAt: song.updatedAt ?? '', title: song.title ?? '', language: lang },
          score: song.score,
          breaks: songBreaks,
          tags: [],
          annotations: Array.isArray(song.annotations) ? song.annotations : [],
          summary: { noteCount: song.notes?.length ?? 0, durationSec: song.durationSec ?? 0 },
        }
      } else if (ref.kind === 'canvas') {
        if (typeof cur.transport.getCanvas !== 'function') throw new Error('当前宿主不支持读取画布')
        const body = await cur.transport.getCanvas(ref.key)
        const canvas = body?.canvas ?? body ?? {}
        const score = body?.score ?? canvas.score
        if (!score || !Array.isArray(score.tracks)) throw new Error('画布缺少 StudioDoc v2 数据')
        const lang = validLang(canvas.language)
        loaded = {
          source: { kind: 'canvas', key: canvas.key ?? ref.key },
          title: canvas.title ?? '',
          language: lang,
          meter: normalizeMeter(canvas.meter ?? score.meter),
          baseline: { updatedAt: body?.updatedAt ?? canvas.updatedAt ?? '', title: canvas.title ?? '', language: lang },
          score,
          breaks: Array.isArray(canvas.breaks) ? canvas.breaks : [],
          tags: Array.isArray(canvas.tags) ? canvas.tags : [],
          annotations: [],
          summary: {
            noteCount: canvas.noteCount ?? 0,
            durationSec: canvas.durationSec ?? 0,
            savedSongId: canvas.savedSongId ?? null,
          },
        }
      } else {
        throw new Error('未知的资源类型')
      }
      const initialDoc = prepareEditorDoc(loaded.score, { title: loaded.title, language: loaded.language })
      editEpochRef.current += 1
      docEpochRef.current += 1
      setActive({ source: loaded.source, initialDoc, summary: loaded.summary })
      setTitle(loaded.title)
      setLanguage(loaded.language)
      setMeter(loaded.meter)
      setBaseline(loaded.baseline)
      setBreaks(loaded.breaks)
      setTags(loaded.tags)
      setAnnotations(loaded.annotations)
      setDocSnapshot(null)
      setDocDirty(false)
      setSavedAt(null)
      setDrawerOpen(false)
      setSessionEpoch((value) => value + 1)
      return true
    } catch (err) {
      setError(err?.message || String(err))
      return false
    } finally {
      setLoadingDoc(false)
    }
  }, [requestLeave])

  const apiRef = useRef(null)
  apiRef.current = {
    openDocument: (ref) => openDocument(ref),
    confirmLeave: () => requestLeave(),
    hasUnsavedChanges: () => dirtyRef.current,
  }
  useEffect(() => {
    onReady?.({
      openDocument: (ref) => apiRef.current.openDocument(ref),
      confirmLeave: () => apiRef.current.confirmLeave(),
      hasUnsavedChanges: () => apiRef.current.hasUnsavedChanges(),
    })
  }, [onReady])

  const onDocChange = useCallback((next) => {
    editEpochRef.current += 1
    setDocSnapshot(next)
    setDocDirty(true)
    setSavedAt(null)
  }, [])

  const downloadLocalOsr = useCallback(() => {
    const cur = latest.current
    const doc = cur.docSnapshot ?? cur.active?.initialDoc
    if (!doc) return
    try {
      const prepared = singleTrackSaveDoc(doc, { title: cur.title.trim() || '未命名乐谱', language: cur.language })
      downloadText(`${safeFilename(cur.title)}.osr`, serializeOsr(prepared), 'application/json')
    } catch (err) {
      setError(`生成 .osr 失败：${err?.message || err}`)
    }
  }, [])

  const lines = useMemo(
    () => (docForMeta ? summarizeLines(docForMeta, breaks, tags, annotations) : []),
    [docForMeta, breaks, tags, annotations],
  )

  const keyword = query.trim().toLowerCase()
  const filteredSongs = useMemo(() => songsList.filter((item) => (
    keyword === '' || String(item.title ?? '').toLowerCase().includes(keyword)
  )), [songsList, keyword])
  const filteredCanvases = useMemo(() => canvases.filter((item) => (
    keyword === '' || String(item.title ?? '').toLowerCase().includes(keyword) || String(item.key ?? '').toLowerCase().includes(keyword)
  )), [canvases, keyword])

  const migration = caps?.migration ?? null
  const migrationItems = useMemo(() => {
    if (!migration || !(migration.pending > 0)) return []
    const items = []
    for (const entry of Array.isArray(migration.failed) ? migration.failed : []) {
      items.push({ kind: '曲目', label: entry?.title || entry?.id || '未知曲目', reason: entry?.error || entry?.reason || '迁移失败已隔离' })
    }
    for (const entry of Array.isArray(migration.canvas?.failed) ? migration.canvas.failed : []) {
      items.push({ kind: '画布', label: entry?.key || entry?.title || '未知画布', reason: entry?.error || entry?.reason || '迁移失败' })
    }
    if (migration.libraryError) items.push({ kind: '曲库', label: 'library.json', reason: migration.libraryError })
    return items
  }, [migration])

  const saveDisabled = !canWrite || active === null || saving || conflict !== null

  return (
    <div className={`ws${sideOpen ? ' ws-side-open' : ''}`}>
      <aside className="ws-side" aria-label="资源">
        <div className="ws-side-head">
          <input
            type="search"
            className="ws-search"
            placeholder="搜索曲目或画布…"
            aria-label="搜索曲目或画布"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="button" className="ws-icon-btn" onClick={() => setSideOpen(false)} aria-label="收起侧栏" title="收起侧栏">×</button>
        </div>
        <div className="ws-side-scroll">
          <section className="ws-group">
            <h4>曲库曲目 <span className="ws-count">{filteredSongs.length}</span></h4>
            {filteredSongs.length === 0 ? <div className="ws-hint">没有匹配的曲目</div> : filteredSongs.map((song) => {
              const selected = active?.source.kind === 'song' && active.source.id === song.id
              return (
                <button
                  key={song.id}
                  type="button"
                  className={`ws-item${selected ? ' ws-item-active' : ''}`}
                  onClick={() => { void openDocument({ kind: 'song', id: song.id }) }}
                  title={song.title}
                >
                  <strong>{song.title || '未命名曲目'}</strong>
                  <span className="ws-meta">
                    {song.notes ?? 0} 音符 · {fmtDuration(song.durationSec)}
                    {song.segmentation === 'manual' ? ' · 手动分句' : ''}
                  </span>
                </button>
              )
            })}
          </section>

          <section className="ws-group">
            <h4>
              会话画布 <span className="ws-count">{filteredCanvases.length}</span>
              <button
                type="button"
                className="ws-link"
                onClick={() => { void refreshCanvases() }}
                disabled={canvasesLoading || canvasUnsupported}
                title="Agent 在后台写入画布后点击刷新"
              >
                {canvasesLoading ? '刷新中…' : '刷新'}
              </button>
            </h4>
            {canvasUnsupported ? <div className="ws-hint">当前宿主暂不支持画布列表</div> : null}
            {canvasesError !== '' ? <div className="ws-err">{canvasesError}</div> : null}
            {!canvasUnsupported && !canvasesLoading && filteredCanvases.length === 0 && canvasesError === '' ? (
              <div className="ws-hint">暂无会话画布</div>
            ) : null}
            {filteredCanvases.map((canvas) => {
              const selected = active?.source.kind === 'canvas' && active.source.key === canvas.key
              const broken = typeof canvas.error === 'string' && canvas.error !== ''
              return (
                <button
                  key={canvas.key}
                  type="button"
                  className={`ws-item${selected ? ' ws-item-active' : ''}${broken ? ' ws-item-error' : ''}`}
                  onClick={() => { if (!broken) void openDocument({ kind: 'canvas', key: canvas.key }) }}
                  disabled={broken}
                  title={canvas.title}
                >
                  <strong>{canvas.title || canvas.key} {broken ? <span className="ws-tag ws-tag-err">异常</span> : null}</strong>
                  <span className="ws-meta">
                    #{String(canvas.key).slice(-6)}
                    {canvas.bpm ? ` · ${canvas.bpm} BPM` : ''}
                    {canvas.noteCount ? ` · ${canvas.noteCount} 音符` : ''}
                    {canvas.savedSongId ? <span className="ws-tag">已存曲库</span> : null}
                  </span>
                  {broken ? <span className="ws-meta ws-err">{canvas.error}</span> : null}
                  {!broken && canvas.updatedAt ? <span className="ws-meta">{String(canvas.updatedAt).slice(0, 19).replace('T', ' ')}</span> : null}
                </button>
              )
            })}
          </section>

          {migrationItems.length > 0 ? (
            <details className="ws-group ws-quarantine">
              <summary>迁移异常 / 隔离（{migrationItems.length}）</summary>
              <div className="ws-hint">以下条目在启动迁移时失败并被隔离，只读展示。修复文件后重启宿主或重新保存可重试迁移。</div>
              {migrationItems.map((item, index) => (
                <div key={index} className="ws-meta">
                  [{item.kind}] {item.label}：{item.reason}
                </div>
              ))}
            </details>
          ) : null}
        </div>
      </aside>

      <main className="ws-main">
        <header className="ws-top">
          {typeof onBack === 'function' ? (
            <button type="button" className="ws-btn ws-back" onClick={onBack} title="返回曲库" aria-label="返回曲库">← 返回曲库</button>
          ) : null}
          <button type="button" className="ws-icon-btn" onClick={() => setSideOpen((value) => !value)} aria-label="切换侧栏" title="切换侧栏">☰</button>
          <input
            type="text"
            className="ws-title"
            aria-label="乐谱标题"
            placeholder="乐谱标题"
            value={title}
            disabled={active === null || !canWrite}
            onChange={(event) => {
              if (event.target.value !== title) editEpochRef.current += 1
              setTitle(event.target.value)
              setSavedAt(null)
            }}
          />
          {active !== null ? (
            <span className={`ws-badge${active.source.kind === 'canvas' ? ' ws-badge-draft' : ''}`}>
              {active.source.kind === 'song' ? '曲库' : '画布草稿'}
            </span>
          ) : null}
          <select
            className="ws-lang"
            aria-label="默认语言"
            value={language}
            disabled={active === null || !canWrite}
            onChange={(event) => {
              const next = validLang(event.target.value)
              if (next !== language) editEpochRef.current += 1
              setLanguage(next)
              setSavedAt(null)
            }}
          >
            {languageOptions.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}
          </select>
          <span className={`ws-status-text${conflict ? ' ws-status-conflict' : dirty ? ' ws-status-dirty' : ''}`}>
            {active === null ? '未打开乐谱'
              : conflict ? '冲突：磁盘已更新'
                : saving ? '保存中…'
                  : dirty ? '未保存'
                    : savedAt ? `已保存 ${fmtClock(savedAt)}`
                      : '已同步'}
          </span>
          <button type="button" className="ws-btn" onClick={() => setDrawerOpen((value) => !value)} disabled={active === null}>行与标签</button>
          {canWrite ? (
            <button type="button" className="ws-btn ws-primary" onClick={() => { void save() }} disabled={saveDisabled}>
              {saving ? '保存中…' : '保存'}
            </button>
          ) : null}
        </header>

        {conflict !== null ? (
          <div className="ws-banner ws-banner-conflict" role="alert">
            <span>{conflict.message}</span>
            <div className="ws-banner-actions">
              <button
                type="button"
                className="ws-btn ws-primary"
                onClick={() => { if (active) void openDocument(active.source, { skipConfirm: true }) }}
              >
                加载最新版（丢弃本地改动）
              </button>
              <button type="button" className="ws-btn" onClick={downloadLocalOsr}>下载当前 .osr 备份</button>
              <button type="button" className="ws-btn" onClick={() => setConflict(null)}>关闭</button>
            </div>
          </div>
        ) : null}
        {error !== '' ? (
          <div className="ws-banner ws-banner-error" role="alert">
            <span>{error}</span>
            <div className="ws-banner-actions">
              <button type="button" className="ws-btn" onClick={() => setError('')}>关闭</button>
            </div>
          </div>
        ) : null}

        <div className="ws-body">
          <section className="ws-stage">
            {active === null ? (
              <div className="ws-empty">
                <strong>乐谱编辑</strong>
                <span className="ws-hint">
                  {loadingDoc ? '正在加载…' : '从左侧选择曲目或会话画布，在钢琴窗中编辑单条主唱人声轨并逐段试听合成。'}
                </span>
              </div>
            ) : (
              <EditorSession
                key={sessionEpoch}
                initialDoc={active.initialDoc}
                backend={backend}
                language={language}
                renderConfig={renderConfig}
                onDocChange={onDocChange}
                studioRef={studioRef}
                writable={canWrite}
                onDownloadOsr={downloadLocalOsr}
                onReadonlyRenderAttempt={() => {
                  studioRef.current?.setError('只读模式：未登录或当前宿主不允许发起合成试听。')
                }}
              />
            )}
          </section>

          {drawerOpen && active !== null ? (
            <aside className="ws-drawer" aria-label="行与标签">
              <div className="ws-drawer-head">
                <strong>行与标签</strong>
                <button type="button" className="ws-icon-btn" onClick={() => setDrawerOpen(false)} aria-label="关闭行与标签">×</button>
              </div>
              <div className="ws-hint">
                行分界由现有分句编辑器维护；这里只读展示当前行摘要，保存整谱时按音符 id 自动重映射行与注释。
              </div>
              <ol className="ws-lines">
                {lines.length === 0 ? <li className="ws-hint">当前没有音符</li> : null}
                {lines.map((line) => (
                  <li key={line.line}>
                    <div className="ws-line-head">
                      <strong>第 {line.line} 行</strong>
                      <span className="ws-meta">@{line.startBeat}–{line.endBeat} 拍 · {line.noteCount} 音符</span>
                      {line.tag ? <span className="ws-tag">{line.tag}</span> : null}
                    </div>
                    <div className="ws-line-lyric">{line.lyric}</div>
                    {line.annotations.map((note) => (
                      <div key={note.id ?? `${note.kind}-${note.text}`} className="ws-meta">[{note.kind}] {note.text}</div>
                    ))}
                  </li>
                ))}
              </ol>
              {active.source.kind === 'song' && typeof onOpenLineEditor === 'function' ? (
                <button
                  type="button"
                  className="ws-btn"
                  onClick={async () => {
                    const ok = await requestLeave()
                    if (ok) onOpenLineEditor(active.source.id)
                  }}
                >
                  在旧版行编辑器中打开
                </button>
              ) : null}
            </aside>
          ) : null}
        </div>
      </main>

      {leaveAsk ? (
        <div className="ws-modal-backdrop" role="presentation">
          <div className="ws-modal" role="alertdialog" aria-modal="true" aria-label="未保存的修改">
            <p>当前乐谱有未保存的修改。</p>
            <div className="ws-modal-actions">
              <button type="button" className="ws-btn" onClick={() => settleLeave(false)}>取消</button>
              <button type="button" className="ws-btn" onClick={() => settleLeave(true)} disabled={saving}>放弃更改并切换</button>
              {canWrite ? (
                <button
                  type="button"
                  className="ws-btn ws-primary"
                  onClick={async () => {
                    const ok = await save()
                    settleLeave(ok)
                  }}
                  disabled={saving}
                >
                  先保存再切换
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
