/**
 * Per-session score canvas: a scratch workspace outside the song library.
 *
 * Session is a host-level abstraction (`context.session`, supplied by every bot
 * adapter and never filled by the model). Each session owns one canvas file
 * under `<svsHome>/canvas/<key>.json`, so stateless CLI subprocess calls keep
 * working on the same draft. Melodies land here without `putSong`; all edits
 * happen here; singing reads directly from here. Only an explicit `save`
 * writes a song into the library.
 *
 * The model reads and edits this sheet as source text (`svs_canvas_read` /
 * `svs_canvas_edit`): one numbered line per phrase, `@start [tag] | 音: pitch:beats
 * ... R:beats ... | 词: syllable tokens`, where rests between notes are
 * explicit `R` tokens and lyrics map one-to-one onto the non-rest notes.
 * Edit positions are addressed by content (`oldString`/`newString`), so
 * changing one line never shifts any other line's beats.
 *
 * @module svs/core/canvas
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createHash } from 'node:crypto'
import { freshSongId, svsHome } from './library.js'
import { buildLines, expandSyllables, resolveRange } from './score.js'
import { parseNoteTokens } from './compose.js'
import { MAX_RENDERED_REST_SECONDS, breathSlots } from './compile.js'
import {
  DOC_TICKS_PER_BEAT, createScoreDoc, docNotes, hydrateSong, normalizeBreaks, normalizeScoreDoc, scoreDurationSeconds,
  studioNotesFromBeatNotes, withDocLanguage, withStudioNotes,
} from './document.js'
import { ERROR_CODES, svsError } from './errors.js'
import { withFileLock } from './file-lock.js'
import {
  assertPathSegment, canvasScoreRelativePath, readScoreFile, resolveScoreFilePath, writeJsonAtomic, writeScoreFile,
} from './score-files.js'
import { normalizeLanguage, HANZI, isZhLanguage } from './languages.js'
import { pitchName } from './midi.js'
import { remapAnnotations } from './annotations.js'

export const DEFAULT_SESSION = 'default'
export const CANVAS_VERSION = 2
const MAX_SESSION_LEN = 200
const MAX_SNAPSHOTS = 5
const MAX_TITLE = 120

/** Section intent code -> short Chinese label shown on canvas lines. */
export const SECTION_LABELS = {
  verse: '主歌',
  chorus: '副歌',
  insertion: '间插',
  bridge: '桥段',
  outro: '尾奏',
}

export function sectionLabel(section) {
  return SECTION_LABELS[section] ?? (section || '乐段')
}

/**
 * Normalize a host session identifier. Missing session shares `'default'`
 * (CLI / single-session hosts); AstrBot passes its `unified_msg_origin`.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSession(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_SESSION
  const session = String(value).trim()
  if (session.length > MAX_SESSION_LEN) throw new Error(`session id is too long (max ${MAX_SESSION_LEN} chars)`)
  return session
}

/** @param {string} session @returns {string} */
export function sessionKey(session) {
  const raw = normalizeSession(session)
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 32)
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 10)
  return `${safe || 's'}-${hash}`
}

/** @param {string} session @returns {string} */
export function canvasPath(session) {
  return join(svsHome(), 'canvas', `${sessionKey(session)}.json`)
}

/** @param {string} key */
function canvasFilePathByKey(key) {
  return join(svsHome(), 'canvas', `${assertPathSegment(key, 'canvas key')}.json`)
}

/**
 * Cross-process lock scoped to one canvas key (`key` is the file stem, not a session id).
 * @param {string} key
 * @param {() => any} fn
 */
export function withCanvasLock(key, fn) {
  const safeKey = assertPathSegment(key, 'canvas key')
  return withFileLock(join(svsHome(), 'locks', `canvas-${safeKey}.lock`), fn)
}

/** Strictly monotonic ISO timestamp (same-millisecond saves must still change the token). */
function nextTimestamp(previousIso) {
  const previousMs = typeof previousIso === 'string' ? Date.parse(previousIso) : NaN
  const nowMs = Date.now()
  const ms = Number.isFinite(previousMs) && nowMs <= previousMs ? previousMs + 1 : nowMs
  return new Date(ms).toISOString()
}

/** @param {object} value */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @param {object} value */
function round2(value) {
  return Math.round(value * 100) / 100
}

/** Deep-copy one StudioDoc for snapshots. */
function cloneDoc(doc) {
  return JSON.parse(JSON.stringify(doc))
}

/** Beat-note projection for canvas code (always keeps syllable/pinyin strings). */
function canvasBeatNotes(doc) {
  const ppq = Number(doc?.ticksPerBeat) > 0 ? Number(doc.ticksPerBeat) : DOC_TICKS_PER_BEAT
  return docNotes(doc).map((note) => {
    const beat = {
      midi: note.midi,
      pitch: pitchName(note.midi),
      start: round3(note.start / ppq),
      dur: round3(note.length / ppq),
      syllable: typeof note.lyric === 'string' ? note.lyric : '',
      pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
    }
    if (typeof note.groupId === 'string' && note.groupId !== '') beat.groupId = note.groupId
    const language = normalizeLanguage(note.language)
    if (language !== '') beat.language = language
    return beat
  })
}

/** StudioNote fields owned by the canvas projection; everything else is kept as extension. */
const CORE_NOTE_FIELDS = new Set(['id', 'start', 'length', 'midi', 'lyric', 'pinyin', 'language', 'groupId'])

/**
 * Key matching a canvas beat note to the StudioNote it was projected from:
 * a save of an untouched note has the same start/midi/syllable triple.
 */
function canvasNoteKey(start, midi, lyric) {
  return `${round3(Number(start) || 0)}|${Math.round(Number(midi) || 0)}|${typeof lyric === 'string' ? lyric : ''}`
}

/**
 * Rebuild the primary vocal track from canvas beat notes while preserving each
 * matching StudioNote's id and extension fields so canvas saves never
 * downgrade a StudioDoc.
 */
function withMergedCanvasNotes(doc, beatNotes, options = {}) {
  const base = normalizeScoreDoc(doc, options)
  const ppq = Number(base.ticksPerBeat) > 0 ? Number(base.ticksPerBeat) : DOC_TICKS_PER_BEAT
  const converted = studioNotesFromBeatNotes(beatNotes, { ppq })
  const pool = new Map()
  for (const note of docNotes(base)) {
    const key = canvasNoteKey(note.start / ppq, note.midi, note.lyric)
    const bucket = pool.get(key)
    if (bucket === undefined) pool.set(key, [note])
    else bucket.push(note)
  }
  const merged = converted.map((fresh) => {
    const bucket = pool.get(canvasNoteKey(fresh.start / ppq, fresh.midi, fresh.lyric))
    const old = bucket !== undefined && bucket.length > 0 ? bucket.shift() : undefined
    if (old === undefined) return fresh
    const extras = {}
    for (const [key, value] of Object.entries(old)) {
      if (!CORE_NOTE_FIELDS.has(key)) extras[key] = value
    }
    const oldId = typeof old.id === 'string' && old.id !== '' ? old.id : undefined
    return {
      ...extras, // note extension fields
      ...fresh, // normalized start/length/midi/lyric/pinyin/groupId/language
      ...(oldId === undefined ? {} : { id: oldId }),
    }
  })
  return withStudioNotes(base, merged, options)
}

/**
 * Attach the non-enumerable live beat-note `notes` array to a canvas state.
 * Canvas code may mutate it in place (`push`, index writes) or assign to it;
 * `flushCanvasNotes` rebuilds the primary vocal track from it at save/snapshot
 * boundaries.
 */
function attachCanvasAccessors(state) {
  const descriptor = Object.getOwnPropertyDescriptor(state, 'notes')
  if (descriptor !== undefined && 'get' in descriptor) return state
  const initial = state.score !== null && typeof state.score === 'object'
    ? canvasBeatNotes(state.score)
    : (Array.isArray(state.notes) ? state.notes.map((note) => ({ ...note })) : [])
  Object.defineProperty(state, '_canvasNotes', {
    value: initial,
    writable: true,
    enumerable: false,
    configurable: true,
  })
  Object.defineProperty(state, 'notes', {
    enumerable: false,
    configurable: true,
    get() {
      return state._canvasNotes
    },
    set(notes) {
      const base = state.score !== null && typeof state.score === 'object'
        ? state.score
        : createScoreDoc({
            name: state.title ?? '未命名画布',
            tempo: Number(state.bpm) > 0 ? Number(state.bpm) : 90,
            ticksPerBeat: DOC_TICKS_PER_BEAT,
            language: state.language ?? 'zh',
          })
      state.score = withMergedCanvasNotes(base, notes, {
        name: state.title ?? base.name,
        tempo: Number(state.bpm) > 0 ? Number(state.bpm) : base.tempo,
        ...(state.language === undefined ? {} : { language: state.language }),
      })
      state._canvasNotes = canvasBeatNotes(state.score)
    },
  })
  return state
}

/** Push in-place mutations of the live `notes` array back into the StudioDoc. */
function flushCanvasNotes(state) {
  const descriptor = Object.getOwnPropertyDescriptor(state, 'notes')
  if (descriptor === undefined || !('get' in descriptor)) return
  const base = state.score !== null && typeof state.score === 'object'
    ? state.score
    : createScoreDoc({
        name: state.title ?? '未命名画布',
        tempo: Number(state.bpm) > 0 ? Number(state.bpm) : 90,
        ticksPerBeat: DOC_TICKS_PER_BEAT,
        language: state.language ?? 'zh',
      })
  state.score = withMergedCanvasNotes(base, state._canvasNotes, {
    name: state.title ?? base.name,
    tempo: Number(state.bpm) > 0 ? Number(state.bpm) : base.tempo,
    ...(state.language === undefined ? {} : { language: state.language }),
  })
}

/** Ensure a canvas state has a StudioDoc v2 and beat-note accessors. */
function ensureCanvasState(state) {
  if (state.score === undefined || state.score === null || state.score.version !== 2 || !Array.isArray(state.score.tracks)) {
    state.score = createScoreDoc({
      name: state.title ?? '未命名画布',
      tempo: Number(state.bpm) > 0 ? Number(state.bpm) : 90,
      ticksPerBeat: DOC_TICKS_PER_BEAT,
      notes: Array.isArray(state.notes) ? state.notes : [],
      language: state.language ?? 'zh',
    })
  }
  return attachCanvasAccessors(state)
}

/** Mirror the host title/tempo fields into the canvas StudioDoc. */
function syncCanvasDocMeta(state) {
  flushCanvasNotes(state)
  const doc = ensureCanvasState(state).score
  const title = typeof state.title === 'string' && state.title !== '' ? state.title : (doc.name || '未命名画布')
  const tempo = Number(state.bpm) > 0 ? Number(state.bpm) : (Number(doc.tempo) > 0 ? Number(doc.tempo) : 90)
  state.title = title
  state.bpm = tempo
  if (doc.name !== title || doc.tempo !== tempo || doc.version !== 2) {
    state.score = { ...doc, version: 2, name: title, tempo }
  }
  return state.score
}

/**
 * Fresh empty canvas state (host metadata + in-memory StudioDoc v2).
 * @param {{ session: string, title?: string, bpm?: number, language?: string }} input
 */
export function createCanvas({ session, title = '未命名画布', bpm = 90, language = 'zh' }) {
  const normalizedSession = normalizeSession(session)
  const safeTempo = Number(bpm) > 0 ? Number(bpm) : 90
  const score = createScoreDoc({
    name: title,
    tempo: safeTempo,
    ticksPerBeat: DOC_TICKS_PER_BEAT,
    notes: [],
    language,
  })
  const state = {
    version: CANVAS_VERSION,
    session: normalizedSession,
    scorePath: canvasScoreRelativePath(sessionKey(normalizedSession)),
    score,
    title,
    bpm: safeTempo,
    meter: [4, 4],
    language,
    breaks: [],
    tags: [],
    snapshots: [],
    savedSongId: null,
    sourceNoteOffset: 0,
    updatedAt: new Date().toISOString(),
  }
  return attachCanvasAccessors(state)
}

/**
 * Read a session's canvas from disk, or null when the session has none yet.
 * @param {string} session
 */
export function readCanvas(session) {
  const path = canvasPath(session)
  if (!existsSync(path)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`画布文件无法读取（${sessionKey(normalizeSession(session))}）：${error?.code ?? '读取失败'}`)
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`画布文件格式错误（${sessionKey(normalizeSession(session))}）`)
  }
  const normalizedSession = normalizeSession(session)
  let state
  if (parsed.version >= CANVAS_VERSION && typeof parsed.scorePath === 'string') {
    const file = resolveScoreFilePath(svsHome(), parsed.scorePath, 'canvas')
    const doc = readScoreFile(file, `canvas ${sessionKey(normalizedSession)}`)
    state = {
      ...parsed,
      session: normalizedSession,
      score: doc,
      title: typeof doc.name === 'string' && doc.name !== '' ? doc.name : (parsed.title ?? '未命名画布'),
      bpm: Number(doc.tempo) > 0 ? Number(doc.tempo) : (Number(parsed.bpm) > 0 ? Number(parsed.bpm) : 90),
    }
  } else if (Array.isArray(parsed.notes)) {
    // Legacy canvas fallback: startup migration normally converts old files on
    // disk, but an in-memory conversion keeps reads working while it waits.
    const doc = createScoreDoc({
      name: typeof parsed.title === 'string' && parsed.title !== '' ? parsed.title : '未命名画布',
      tempo: Number(parsed.bpm) > 0 ? Number(parsed.bpm) : 90,
      ticksPerBeat: DOC_TICKS_PER_BEAT,
      notes: parsed.notes,
      language: normalizeLanguage(parsed.language) || 'zh',
    })
    state = {
      ...parsed,
      version: CANVAS_VERSION,
      session: normalizedSession,
      scorePath: canvasScoreRelativePath(sessionKey(normalizedSession)),
      score: doc,
      title: doc.name,
      bpm: doc.tempo,
      snapshots: [],
    }
  } else {
    throw new Error(`画布文件缺少乐谱（${sessionKey(normalizedSession)}）`)
  }
  return finishCanvasState(state, sessionKey(normalizedSession))
}

/** Shared tail normalization for a loaded v2 canvas state. */
function finishCanvasState(state, key) {
  state.breaks = Array.isArray(state.breaks) ? state.breaks : []
  state.snapshots = Array.isArray(state.snapshots) ? state.snapshots : []
  state.sourceNoteOffset = Number.isInteger(state.sourceNoteOffset) && state.sourceNoteOffset > 0 ? state.sourceNoteOffset : 0
  state.language = normalizeLanguage(state.language) || 'zh'
  if (!Array.isArray(state.meter) || state.meter.length !== 2) state.meter = [4, 4]
  const lines = buildLines(canvasBeatNotes(state.score), normalizeBreaks(state.breaks, state.score ? docNotes(state.score).length : 0))
  state.breaks = breaksFromLines(lines)
  if (!Array.isArray(state.tags) || state.tags.length !== lines.length) {
    state.tags = lines.map(() => '')
  }
  state.key = key
  return attachCanvasAccessors(state)
}

function breaksFromLines(lines) {
  return lines.slice(1).map((line) => line.first)
}

/**
 * Read one canvas by its opaque on-disk key (`sessionKey(session)` file stem).
 * Does NOT pass `key` through `sessionKey` a second time.
 * @param {string} key
 * @returns {object | null}
 */
export function readCanvasByKey(key) {
  const safeKey = assertPathSegment(key, 'canvas key')
  const path = canvasFilePathByKey(safeKey)
  if (!existsSync(path)) return null
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`画布文件无法读取（${safeKey}）：${error?.code ?? '读取失败'}`)
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.version < CANVAS_VERSION || typeof parsed.scorePath !== 'string') {
    throw svsError(ERROR_CODES.INVALID, `画布 ${safeKey} 尚未迁移到当前格式；请重启 DClilt 完成启动迁移`)
  }
  if (parsed.scorePath !== canvasScoreRelativePath(safeKey)) {
    throw svsError(ERROR_CODES.INVALID, `画布 ${safeKey} 的 scorePath 与 key 不匹配`)
  }
  const file = resolveScoreFilePath(svsHome(), parsed.scorePath, 'canvas')
  const doc = readScoreFile(file, `canvas ${safeKey}`)
  const session = normalizeSession(parsed.session ?? safeKey)
  const state = {
    ...parsed,
    session,
    score: doc,
    title: typeof doc.name === 'string' && doc.name !== '' ? doc.name : (parsed.title ?? '未命名画布'),
    bpm: Number(doc.tempo) > 0 ? Number(doc.tempo) : (Number(parsed.bpm) > 0 ? Number(parsed.bpm) : 90),
  }
  return finishCanvasState(state, safeKey)
}

/**
 * Panel-safe summary of a canvas state: never leaks raw `session`, `snapshots` or `score`.
 * @param {object} state
 * @param {string} [key]
 */
export function canvasSummary(state, key = sessionKey(normalizeSession(state.session))) {
  const notes = docNotes(state.score)
  const breaks = normalizeBreaks(state.breaks, notes.length)
  return {
    key,
    title: state.title,
    bpm: state.bpm,
    meter: Array.isArray(state.meter) ? [...state.meter] : [4, 4],
    language: state.language || 'zh',
    noteCount: notes.length,
    durationSec: scoreDurationSeconds(state.score),
    lineCount: buildLines(canvasBeatNotes(state.score), breaks).length,
    breaks,
    tags: Array.isArray(state.tags) ? [...state.tags] : [],
    savedSongId: state.savedSongId ?? null,
    sourceNoteOffset: Number.isInteger(state.sourceNoteOffset) ? state.sourceNoteOffset : 0,
    updatedAt: state.updatedAt,
  }
}

/** Strip host absolute paths from a message surfaced to panel clients. */
function withoutHostPaths(message) {
  return String(message).replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\s）)（(；;，,]*/g, '<路径>')
}

/**
 * List every on-disk session canvas summary (newest edit first). Unreadable
 * files are surfaced with an `error` field instead of hiding them or failing the list.
 */
export function listCanvases() {
  const dir = join(svsHome(), 'canvas')
  if (!existsSync(dir)) return []
  let names
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort()
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    const key = basename(name, '.json')
    try {
      assertPathSegment(key, 'canvas key')
      const state = readCanvasByKey(key)
      if (state !== null) out.push(canvasSummary(state, key))
    } catch (error) {
      out.push({
        key,
        title: key,
        bpm: 0,
        meter: [4, 4],
        language: 'zh',
        noteCount: 0,
        durationSec: 0,
        lineCount: 0,
        breaks: [],
        tags: [],
        savedSongId: null,
        sourceNoteOffset: 0,
        updatedAt: '',
        error: withoutHostPaths(error instanceof Error ? error.message : String(error)),
      })
    }
  }
  return out.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
}

/** @param {object} state */
export function requireCanvas(session) {
  const state = readCanvas(session)
  if (state === null) {
    throw new Error('当前会话的画布还是空的。先用 svs_melody 生成乐段（自动写入画布），或用 svs_canvas({ action: "load", songId }) 载入已有曲目再改。')
  }
  return state
}

/** @param {object} state */
export function writeCanvas(state) {
  const normalizedSession = normalizeSession(state.session)
  return withCanvasLock(sessionKey(normalizedSession), () => {
    syncCanvasDocMeta(state)
    return commitCanvasFiles(state)
  })
}

/**
 * Write an already-populated `state.score` to disk WITHOUT flushing `_canvasNotes`
 * back over it (used by full-document StudioDoc editors).
 * Caller must hold `withCanvasLock` (via `writeCanvas` or `updateCanvasByKey`).
 */
function commitCanvasFiles(state) {
  const normalizedSession = normalizeSession(state.session)
  const key = typeof state.key === 'string' && state.key !== ''
    ? assertPathSegment(state.key, 'canvas key')
    : sessionKey(normalizedSession)
  state.key = key
  state.session = normalizedSession
  state.version = CANVAS_VERSION
  state.scorePath = canvasScoreRelativePath(key)
  const title = typeof state.title === 'string' && state.title.trim() !== ''
    ? state.title.trim().slice(0, MAX_TITLE)
    : (typeof state.score?.name === 'string' && state.score.name.trim() !== '' ? state.score.name.trim() : '未命名画布')
  const tempo = Number(state.bpm) > 0 ? Number(state.bpm) : (Number(state.score?.tempo) > 0 ? Number(state.score.tempo) : 90)
  const language = normalizeLanguage(state.language) || 'zh'
  state.title = title
  state.bpm = tempo
  state.language = language
  state.score = withDocLanguage({ ...state.score, name: title, tempo }, language)
  state.updatedAt = nextTimestamp(state.updatedAt)
  const scoreFile = resolveScoreFilePath(svsHome(), state.scorePath, 'canvas')
  writeScoreFile(scoreFile, state.score, `canvas ${normalizedSession}`)
  const path = canvasPath(normalizedSession)
  const manifest = {
    version: CANVAS_VERSION,
    session: normalizedSession,
    scorePath: state.scorePath,
    title: state.title,
    bpm: state.bpm,
    meter: Array.isArray(state.meter) ? state.meter : [4, 4],
    language: state.language || 'zh',
    breaks: Array.isArray(state.breaks) ? state.breaks : [],
    tags: Array.isArray(state.tags) ? state.tags : [],
    snapshots: Array.isArray(state.snapshots) ? state.snapshots : [],
    savedSongId: state.savedSongId ?? null,
    sourceNoteOffset: Number.isInteger(state.sourceNoteOffset) && state.sourceNoteOffset > 0 ? state.sourceNoteOffset : 0,
    updatedAt: state.updatedAt,
  }
  writeJsonAtomic(path, manifest)
  if (Object.getOwnPropertyDescriptor(state, 'notes') !== undefined) {
    state._canvasNotes = canvasBeatNotes(state.score)
  }
  return state
}

/**
 * Atomic canvas transaction by on-disk `key`: reads fresh state under the
 * per-canvas cross-process lock, applies `mutator` in memory (which may throw
 * to abort with zero writes), then persists `state.score` directly.
 *
 * @param {string} key
 * @param {(state: object) => void} mutator
 * @returns {object} The committed state.
 */
export function updateCanvasByKey(key, mutator) {
  const safeKey = assertPathSegment(key, 'canvas key')
  return withCanvasLock(safeKey, () => {
    const state = readCanvasByKey(safeKey)
    if (state === null) {
      throw svsError(ERROR_CODES.NOT_FOUND, `画布 ${safeKey} 不存在`)
    }
    mutator(state)
    return commitCanvasFiles(state)
  })
}

/**
 * Snapshot the current content before a mutation (keep the latest 5).
 * @param {object} state
 * @param {string} label
 */
export function pushSnapshot(state, label) {
  ensureCanvasState(state)
  flushCanvasNotes(state)
  state.snapshots = Array.isArray(state.snapshots) ? state.snapshots : []
  state.snapshots.push({
    label: String(label ?? 'edit'),
    at: new Date().toISOString(),
    title: state.title,
    bpm: state.bpm,
    language: state.language || 'zh',
    meter: Array.isArray(state.meter) ? [...state.meter] : [4, 4],
    savedSongId: state.savedSongId || null,
    sourceNoteOffset: Number.isInteger(state.sourceNoteOffset) && state.sourceNoteOffset > 0 ? state.sourceNoteOffset : 0,
    breaks: [...(state.breaks ?? [])],
    tags: [...(state.tags ?? [])],
    score: cloneDoc(state.score),
  })
  while (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift()
}

/** Restore the most recent snapshot; returns its label. */
export function undoCanvas(state) {
  if (!Array.isArray(state.snapshots) || state.snapshots.length === 0) {
    throw new Error('画布没有可回退的快照（新写入或空画布无可撤销操作）。')
  }
  const snap = state.snapshots.pop()
  state.title = snap.title
  state.bpm = snap.bpm
  state.language = snap.language ?? state.language ?? 'zh'
  state.meter = Array.isArray(snap.meter) && snap.meter.length === 2
    ? [...snap.meter]
    : (Array.isArray(state.meter) ? [...state.meter] : [4, 4])
  state.savedSongId = snap.savedSongId ?? null
  state.sourceNoteOffset = Number.isInteger(snap.sourceNoteOffset) && snap.sourceNoteOffset > 0 ? snap.sourceNoteOffset : 0
  if (snap.score !== null && typeof snap.score === 'object') {
    state.score = cloneDoc(snap.score)
  } else if (Array.isArray(snap.notes)) {
    state.score = createScoreDoc({
      name: state.title ?? '未命名画布',
      tempo: Number(state.bpm) > 0 ? Number(state.bpm) : 90,
      ticksPerBeat: DOC_TICKS_PER_BEAT,
      notes: snap.notes,
      language: state.language,
    })
  }
  attachCanvasAccessors(state)
  if (state.score !== null && typeof state.score === 'object') {
    state._canvasNotes = canvasBeatNotes(state.score)
  }
  state.breaks = [...(snap.breaks ?? [])]
  state.tags = [...(snap.tags ?? [])]
  return snap.label
}

/** Line summaries derived from a canvas's notes and breaks. */
export function canvasLines(state) {
  return buildLines(state.notes, state.breaks)
}

/** End beat of a run of notes (max onset + duration). */
function runEndBeats(notes) {
  return notes.reduce((max, note) => Math.max(max, note.start + note.dur), 0)
}

/** Next bar line at or after a position, leaving at least one beat of room if already on the bar. */
function nextBarBeats(endBeats, beatsPerBar) {
  const bar = Math.max(1, Number(beatsPerBar) || 4)
  const onBar = Math.abs(endBeats / bar - Math.round(endBeats / bar)) < 1e-6
  return onBar ? endBeats + bar : Math.ceil(endBeats / bar - 1e-9) * bar
}

/** Rebuild `breaks` from per-line note counts and `tags` parallel to lines. */
function breaksFromLineCounts(counts) {
  const breaks = []
  let cursor = 0
  for (let index = 0; index < counts.length; index++) {
    cursor += counts[index]
    if (index + 1 < counts.length) breaks.push(cursor)
  }
  return breaks
}

/** Pad or trim tags to match a line count. */
function alignLineTags(tags, lineCount) {
  const raw = Array.isArray(tags) ? tags : []
  return Array.from({ length: lineCount }, (_unused, index) => String(raw[index] ?? ''))
}

/**
 * Place a block of beat notes onto a canvas (append by default, or replace
 * `range`). The block's notes are copied, never mutated; group ids get a
 * per-destination prefix so two placed blocks cannot share a group id.
 * Returns the new/updated state plus the 1-based range of written lines.
 * Does not write the library and does not touch disk by itself.
 */
export function placeNotesOnCanvas(state, { session, title, bpm, language, notes, breaks, tags, range }) {
  if (!Array.isArray(notes) || notes.length === 0) throw new Error('没有可写入画布的音符')
  const partInput = notes.map((note) => ({ ...note }))
  const partBreaks = Array.isArray(breaks) ? [...breaks] : []
  const partLineObjs = buildLines(partInput, partBreaks)
  const partCounts = partLineObjs.map((line) => line.last - line.first + 1)
  const partTags = alignLineTags(tags, partCounts.length)

  if (state === null) {
    const partTempo = Number(bpm)
    state = createCanvas({
      session,
      title: title || '未命名画布',
      bpm: Number.isFinite(partTempo) && partTempo > 0 ? Math.round(partTempo) : 90,
      language: normalizeLanguage(language) || 'zh',
    })
  } else {
    ensureCanvasState(state)
    pushSnapshot(state, range === undefined ? `生成追加「${title}」` : `生成替换 ${range}`)
    // An empty canvas left by clear still carries the default 90 BPM; adopt the
    // first section's tempo with its title so intent.tempo survives clear -> melody.
    if (state.notes.length === 0) {
      if (title) state.title = title
      const partTempo = Number(bpm)
      if (Number.isFinite(partTempo) && partTempo > 0) state.bpm = Math.round(partTempo)
      if (normalizeLanguage(language) !== '') state.language = normalizeLanguage(language)
    }
  }

  const baseBeatsPerBar = state.meter?.[0] ?? 4
  // A section placed on a canvas whose default language differs names that
  // language on its notes (unless a note already declares one), so later
  // zero-arg singing reads each line's pronunciation in the right language.
  const partLanguage = normalizeLanguage(language)
  const canvasBaseLanguage = normalizeLanguage(state.language) || 'zh'
  const tagPartLanguage = partLanguage !== '' && partLanguage !== canvasBaseLanguage
  // Shift part so its first note sits at local beat 0 before anchoring on the canvas.
  const partShift0 = partInput[0].start
  const zeroPart = partInput.map((note) => ({
    ...note,
    ...(tagPartLanguage && normalizeLanguage(note.language) === '' ? { language: partLanguage } : {}),
    start: round3(Math.max(0, note.start - partShift0)),
  }))
  const existingLines = buildLines(state.notes, state.breaks)
  const existingCounts = existingLines.map((line) => line.last - line.first + 1)
  const existingTags = alignLineTags(state.tags, existingLines.length)

  let combinedNotes = []
  let lineCounts = []
  let nextTags = []
  let writtenFrom = 1

  if (range === undefined || range === '') {
    const anchor = state.notes.length === 0 ? 0 : nextBarBeats(runEndBeats(state.notes), baseBeatsPerBar)
    writtenFrom = existingLines.length + 1
    const placed = zeroPart.map((note) => ({
      ...note,
      start: round3(note.start + anchor),
      groupId: note.groupId ? `p${writtenFrom}_${note.groupId}` : '',
    }))
    combinedNotes = [...state.notes.map((note) => ({ ...note })), ...placed]
    lineCounts = [...existingCounts, ...partCounts]
    nextTags = [...existingTags, ...partTags]
  } else {
    const sel = resolveRange(range, existingLines)
    const prefixNotes = state.notes.slice(0, sel.first).map((note) => ({ ...note }))
    const suffixNotes = state.notes.slice(sel.last + 1).map((note) => ({ ...note }))
    const prefixAnchor = prefixNotes.length === 0 ? 0 : nextBarBeats(runEndBeats(prefixNotes), baseBeatsPerBar)
    writtenFrom = sel.from
    const placedPart = zeroPart.map((note) => ({
      ...note,
      start: round3(note.start + prefixAnchor),
      groupId: note.groupId ? `p${writtenFrom}_${note.groupId}` : '',
    }))

    let placedSuffix = suffixNotes
    if (suffixNotes.length > 0) {
      const suffixShift = nextBarBeats(runEndBeats(placedPart), baseBeatsPerBar) - suffixNotes[0].start
      placedSuffix = suffixNotes.map((note) => ({ ...note, start: round3(Math.max(0, note.start + suffixShift)) }))
    }

    const prefixLines = existingLines.slice(0, sel.from - 1)
    const suffixLines = existingLines.slice(sel.to)
    combinedNotes = [...prefixNotes, ...placedPart, ...placedSuffix]
    lineCounts = [
      ...prefixLines.map((line) => line.last - line.first + 1),
      ...partCounts,
      ...suffixLines.map((line) => line.last - line.first + 1),
    ]
    nextTags = [...existingTags.slice(0, sel.from - 1), ...partTags, ...existingTags.slice(sel.to)]
  }

  state.notes = combinedNotes
  state.breaks = breaksFromLineCounts(lineCounts)
  state.tags = nextTags
  const writtenTo = writtenFrom + partCounts.length - 1
  return { state, writtenFrom, writtenTo }
}

/**
 * Replace the canvas content with notes/lines from a stored library song
 * (never mutates the library song; previous canvas is snapshotted for undo).
 */
export function loadSongIntoCanvas(state, song, range, session, title) {
  const allLines = song.lines
  const sel = resolveRange(range, allLines)
  const slice = song.notes.slice(sel.first, sel.last + 1).map((note) => ({
    midi: note.midi,
    pitch: note.pitch || pitchName(note.midi),
    start: round3(note.start - song.notes[sel.first].start),
    dur: round3(note.dur),
    syllable: typeof note.syllable === 'string' && note.syllable !== '' ? note.syllable : '呐',
    pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
    groupId: '',
    ...(normalizeLanguage(note.language) !== '' ? { language: normalizeLanguage(note.language) } : {}),
  }))
  let groupSerial = 0
  for (let i = 0; i < slice.length; i++) {
    if (slice[i].syllable !== '-' || i === 0) groupSerial += 1
    slice[i].groupId = `g${groupSerial}`
  }
  const selectedLines = allLines.slice(sel.from - 1, sel.to)
  const counts = selectedLines.map((l) => l.last - l.first + 1)

  const baseSession = normalizeSession(session ?? state?.session)
  const fresh = createCanvas({
    session: baseSession,
    title: (title && title.trim()) || (typeof song.title === 'string' && song.title !== '' ? song.title : '画布草稿'),
    bpm: Math.min(300, Math.max(1, Math.round(song.bpm || 90))),
    language: song.language || 'zh',
  })
  fresh.meter = Array.isArray(song.meter) && song.meter.length === 2 ? [...song.meter] : [4, 4]
  if (state !== null && state.notes.length > 0) {
    pushSnapshot(state, `载入库曲「${song.title}」前`)
    fresh.snapshots = state.snapshots
  }
  fresh.notes = slice
  fresh.breaks = breaksFromLineCounts(counts)
  fresh.tags = counts.map(() => '库曲')
  // The slice is re-indexed from note 0; remember where it starts in the source
  // song so overwriting that song can anchor its annotations back to this music.
  fresh.sourceNoteOffset = sel.first
  return { state: fresh, loadedFrom: sel.from, loadedTo: sel.to }
}

/* ----------------------------------------------------------- source editor */

/** Normalize a line range ("p3", "3", "p1..p4", "1..4", "all") for canvas tools. */
export function resolveCanvasRange(range, lines) {
  if (range === undefined || range === null) return resolveRange(undefined, lines)
  const raw = String(range).trim()
  if (raw === '' || raw === 'all') return resolveRange(undefined, lines)
  const match = /^p?(\d+)(?:\.\.p?(\d+))?$/.exec(raw)
  if (match === null) throw new Error(`range ${JSON.stringify(range)} is not "all", "3", "p3", "3..7" or "p3..p7"`)
  const normalized = match[2] === undefined ? `p${match[1]}` : `p${match[1]}..p${match[2]}`
  return resolveRange(normalized, lines)
}

/** Canonical source text for one phrase line: "@start [tag] | 音: ... | 词: ...". */
export function serializeCanvasLine(tag, notes) {
  const tokens = []
  for (let i = 0; i < notes.length; i++) {
    if (i > 0) {
      const prev = notes[i - 1]
      const gap = round3(notes[i].start - (prev.start + prev.dur))
      if (gap > 0.0005) tokens.push(`R:${round3(gap)}`)
    }
    tokens.push(`${notes[i].pitch || pitchName(notes[i].midi)}:${round3(notes[i].dur)}`)
  }
  const label = String(tag ?? '').trim()
  const header = label === '' ? `@${round3(notes[0].start)}` : `@${round3(notes[0].start)} [${label}]`
  const syllables = notes.map((note) => note.syllable || '?').join(' ')
  return `${header} | 音: ${tokens.join(' ')} | 词: ${syllables}`
}

/** All phrase lines of a canvas as canonical editable source strings (no line-number gutter). */
export function canvasSourceLines(state) {
  const lines = buildLines(state.notes, state.breaks)
  return lines.map((line, index) => serializeCanvasLine(state.tags[index], state.notes.slice(line.first, line.last + 1)))
}

const SOURCE_LINE_RE = /^(@\d+(?:\.\d+)?)(?:\s+\[([^\]]*)\])?\s*\|\s*音:\s*(.+?)\s*\|\s*词:\s*(.+)$/
const SOURCE_GUTTER_RE = /^[ \t]*\d+→[ \t]*/gm

/** Remove "<digits>→" line-number gutters models may copy from svs_canvas_read. */
function stripGutter(text) {
  return String(text).replace(SOURCE_GUTTER_RE, '')
}

/** Parse one canonical source line into events plus its extracted notes (no metadata yet). */
function parseSourceLine(rawLine, lineNo) {
  const text = rawLine.trim()
  const match = SOURCE_LINE_RE.exec(text)
  if (match === null) {
    throw new Error(`第 ${lineNo} 行不是合法的画布源行：${text.slice(0, 80)}${text.length > 80 ? '…' : ''}。每行格式应为 "@起拍 [标签] | 音: C4:0.5 D4:1 R:0.5 | 词: 词1 词2"（起拍是第一个音的位置，R 是音间休止，词与去掉 R 后的音符一一对应，拖音写 "-"）。`)
  }
  const start = Number(match[1].slice(1))
  if (!Number.isFinite(start) || start < 0) throw new Error(`第 ${lineNo} 行起拍 ${match[1]} 不合法（应为 @ 加非负拍数）`)
  const tag = (match[2] ?? '').trim()
  const events = parseNoteTokens(match[3], `第 ${lineNo} 行「音」`)
  if (!events.some((event) => event.kind === 'note')) {
    throw new Error(`第 ${lineNo} 行「音」里至少需要一个音符（R 只是休止）`)
  }
  const syllables = match[4].trim().split(/\s+/).filter(Boolean)
  const bareNotes = []
  let cursor = round3(start)
  for (const event of events) {
    if (event.kind === 'rest') {
      cursor = round3(cursor + event.beats)
      continue
    }
    bareNotes.push({ midi: event.midi, start: cursor, dur: round3(event.beats) })
    cursor = round3(cursor + event.beats)
  }
  if (syllables.length !== bareNotes.length) {
    throw new Error(`第 ${lineNo} 行有 ${bareNotes.length} 个音符（R 休止不占词位），但「词」有 ${syllables.length} 个 token；「词」需与每个非 R 音符一一对应（拖音位写 "-"，休止不占词位）。`)
  }
  return { start, tag, events, syllables, bareNotes }
}

/** Canonical source text rebuilt from parsed tokens (used to match untouched lines). */
function canonicalSourceFromParsed(parsed) {
  const tokens = parsed.events.map((event) => (event.kind === 'rest' ? `R:${round3(event.beats)}` : `${pitchName(event.midi)}:${round3(event.beats)}`))
  const header = parsed.tag === '' ? `@${round3(parsed.start)}` : `@${round3(parsed.start)} [${parsed.tag}]`
  return `${header} | 音: ${tokens.join(' ')} | 词: ${parsed.syllables.join(' ')}`
}

/**
 * Map unchanged non-melisma lyric tokens to old positions via LCS, so deleting
 * or inserting a `'-'` continuation note does not shift every later syllable's
 * cached pinyin off its character. Matching stays inside the same old line:
 * never borrow pronunciations across lines (polyphonic characters are
 * context-dependent and this layer never guesses G2P).
 */
function lcsPinyinSources(syllables, hint) {
  const newSlots = []
  const oldSlots = []
  syllables.forEach((token, index) => { if (token !== '-') newSlots.push(index) })
  hint.forEach((note, index) => { if ((note?.syllable ?? '') !== '-') oldSlots.push(index) })
  const n = newSlots.length
  const m = oldSlots.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = syllables[newSlots[i]] === hint[oldSlots[j]].syllable
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const matched = new Map()
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (syllables[newSlots[i]] === hint[oldSlots[j]].syllable) {
      matched.set(newSlots[i], hint[oldSlots[j]])
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1
    else j += 1
  }
  return matched
}

/** Build canvas notes for one parsed line, reusing pinyin/language hints from an old line. */
function notesFromParsedLine(parsed, hintNotes, groupPrefix) {
  const hint = Array.isArray(hintNotes) ? hintNotes : []
  const hintLanguage = hint.map((note) => normalizeLanguage(note?.language)).find(Boolean) ?? ''
  const pinyinSources = lcsPinyinSources(parsed.syllables, hint)
  const notes = []
  let groupSerial = 0
  parsed.bareNotes.forEach((bare, index) => {
    const syllable = parsed.syllables[index]
    const old = hint[index]
    const language = normalizeLanguage(old?.language)
    const source = pinyinSources.get(index)
    const sourceLanguage = normalizeLanguage(source?.language)
    const cached = source !== undefined && typeof source.pinyin === 'string' && source.pinyin.trim() !== ''
      && (sourceLanguage === '' || sourceLanguage === hintLanguage || hintLanguage === '')
      ? source.pinyin
      : ''
    const pinyin = syllable === '-' ? '-' : cached
    let groupId
    if (syllable === '-' && index > 0) {
      groupId = notes[index - 1].groupId
    } else {
      groupSerial += 1
      groupId = `${groupPrefix}${groupSerial}`
    }
    notes.push({
      midi: bare.midi,
      pitch: pitchName(bare.midi),
      start: bare.start,
      dur: bare.dur,
      syllable,
      pinyin,
      groupId,
      ...(language !== '' ? { language } : {}),
    })
  })
  return notes
}

/** Rebuild notes/breaks/tags from edited source text; throws before any mutation on invalid input. */
function rebuildFromSource(state, text) {
  const rawLines = String(text).replace(/\r\n/g, '\n').split('\n')
  while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') rawLines.pop()
  if (rawLines.length === 0) {
    throw new Error('编辑后画布没有任何乐句行；要清空画布请用 svs_canvas({ action: "clear" })。')
  }
  const oldNotes = state.notes
  const oldLines = buildLines(oldNotes, state.breaks)
  const oldSources = oldLines.map((line, index) => ({
    source: serializeCanvasLine(state.tags[index], oldNotes.slice(line.first, line.last + 1)),
    notes: oldNotes.slice(line.first, line.last + 1),
  }))
  /** @type {Map<string, object[]>} */
  const untouched = new Map()
  for (const entry of oldSources) {
    const bucket = untouched.get(entry.source) ?? []
    bucket.push(entry)
    untouched.set(entry.source, bucket)
  }

  const parsed = rawLines.map((raw, index) => parseSourceLine(raw, index + 1))
  const allNotes = []
  const breaks = []
  const tags = []
  parsed.forEach((line, index) => {
    const canonical = canonicalSourceFromParsed(line)
    const bucket = untouched.get(canonical)
    let lineNotes
    if (bucket !== undefined && bucket.length > 0) {
      lineNotes = bucket.shift().notes.map((note) => ({ ...note }))
    } else {
      const hint = oldLines[index] === undefined ? [] : oldNotes.slice(oldLines[index].first, oldLines[index].last + 1)
      lineNotes = notesFromParsedLine(line, hint, `g${index + 1}_`)
    }
    if (index > 0) breaks.push(allNotes.length)
    allNotes.push(...lineNotes)
    tags.push(line.tag)
  })
  assertLinesDoNotOverlap(allNotes, breaks)
  return { notes: allNotes, breaks, tags }
}

/** Throw when some line's last note ends after the next line's first note starts. */
function assertLinesDoNotOverlap(notes, breaks) {
  const lines = buildLines(notes, breaks)
  for (let index = 0; index + 1 < lines.length; index++) {
    const line = lines[index]
    const nextLine = lines[index + 1]
    let end = 0
    for (let i = line.first; i <= line.last; i++) end = Math.max(end, notes[i].start + notes[i].dur)
    const nextStart = notes[nextLine.first].start
    if (round3(end) > round3(nextStart)) {
      throw new Error(`第 ${index + 1} 行末音结束于拍 ${round3(end)}，越过第 ${index + 2} 行起拍 @${round3(nextStart)}；本次编辑未写入。请缩短第 ${index + 1} 行末音时值，或调大第 ${index + 2} 行的 @ 起拍。`)
    }
  }
}

/** LCS-based changed-line numbers in the post-edit numbering (for edit echo). */
function changedSourceLineNumbers(before, after) {
  const n = before.length
  const m = after.length
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = before[i] === after[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const changed = new Set()
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (before[i] === after[j]) { i += 1; j += 1; continue }
    if (dp[i + 1][j] >= dp[i][j + 1]) { i += 1 } else { changed.add(j + 1); j += 1 }
  }
  while (j < m) { changed.add(j + 1); j += 1 }
  if (changed.size === 0 && n > m && m > 0) changed.add(Math.min(n, m))
  return [...changed].filter((lineNo) => lineNo >= 1 && lineNo <= m).sort((a, b) => a - b)
}

/** Apply {oldString, newString, replaceAll?} replacements to source text. */
function applyTextReplacements(text, edits, replaceAllDefault) {
  let next = text
  edits.forEach((edit, index) => {
    if (edit === null || typeof edit !== 'object') throw new Error(`第 ${index + 1} 条编辑必须是 {oldString, newString} 对象。`)
    const oldRaw = edit.oldString
    const newRaw = edit.newString
    if (typeof oldRaw !== 'string' || typeof newRaw !== 'string') {
      throw new Error(`第 ${index + 1} 条编辑需要字符串 oldString 和 newString。`)
    }
    if (oldRaw === '') throw new Error(`第 ${index + 1} 条编辑的 oldString 不能为空。`)
    const oldText = stripGutter(oldRaw.replace(/\r\n/g, '\n'))
    const newText = stripGutter(newRaw.replace(/\r\n/g, '\n'))
    const replaceAll = edit.replaceAll === true || replaceAllDefault === true
    const positions = []
    let at = next.indexOf(oldText)
    while (at !== -1) {
      positions.push(at)
      at = next.indexOf(oldText, at + oldText.length)
    }
    const preview = oldText.replace(/\n/g, '\\n').slice(0, 60)
    if (positions.length === 0) {
      throw new Error(`第 ${index + 1} 条编辑未找到 oldString（本次未做任何修改）：${JSON.stringify(preview)}。请先用 svs_canvas_read 核对当前源文本。`)
    }
    if (positions.length > 1 && !replaceAll) {
      throw new Error(`第 ${index + 1} 条编辑的 oldString 在画布中出现 ${positions.length} 次（本次未做任何修改）：${JSON.stringify(preview)}。请多带相邻音符/词作上下文使其唯一，或设 replaceAll: true 全部替换。`)
    }
    if (replaceAll) {
      next = next.split(oldText).join(newText)
    } else {
      next = next.slice(0, positions[0]) + newText + next.slice(positions[0] + oldText.length)
    }
  })
  return next
}

/**
 * Apply a canvas edit call: text replacements (oldString/newString or edits)
 * and/or numeric transforms (transpose/shift on a line range), plus optional
 * bpm/title. Everything is validated before pushSnapshot/state mutation, so
 * failures leave the canvas file and undo snapshots untouched.
 * @returns {{ changedLines: number[] }}
 */
export function applyCanvasTextEdits(state, { edits = [], replaceAll = false, syllableLines, range, transpose, shift, bpm, title } = {}) {
  const textEdits = Array.isArray(edits) ? edits : []
  const hasText = textEdits.length > 0
  const syllableEdits = syllableLines === undefined ? [] : syllableLines
  if (!Array.isArray(syllableEdits)) throw new Error('svs_canvas_edit 的 syllableLines 必须是数组，每项 { line, syllables, language? }。')
  if (syllableLines !== undefined && syllableEdits.length === 0) throw new Error('svs_canvas_edit 的 syllableLines 不能是空数组。')
  const hasSyllables = syllableEdits.length > 0
  const hasTranspose = transpose !== undefined
  const hasShift = shift !== undefined
  const hasTitle = title !== undefined && String(title).trim() !== ''
  if (hasSyllables && (hasText || hasTranspose || hasShift)) {
    throw new Error('svs_canvas_edit 不能在同一次调用里混用 syllableLines 与 oldString/edits/transpose/shift；请分两次调用。')
  }
  if (hasText && (hasTranspose || hasShift)) {
    throw new Error('svs_canvas_edit 不能在同一次调用里混用 oldString/edits 与 transpose/shift；请分两次调用。')
  }
  if (!hasText && !hasTranspose && !hasShift && !hasSyllables && bpm === undefined && !hasTitle) {
    throw new Error('svs_canvas_edit 需要 oldString/newString（或 edits）、syllableLines、transpose/shift、bpm、title 至少一项。')
  }
  let nextBpm
  if (bpm !== undefined) {
    const value = Number(bpm)
    if (!Number.isFinite(value) || value < 30 || value > 300) throw new Error(`bpm must be a number between 30 and 300 (got ${JSON.stringify(bpm)})`)
    nextBpm = Math.round(value)
  }
  let nextTitle
  if (hasTitle) {
    nextTitle = String(title).trim()
    if (nextTitle.length > MAX_TITLE) throw new Error(`title must be at most ${MAX_TITLE} characters`)
  }

  ensureCanvasState(state)
  const beforeLines = canvasSourceLines(state)
  let changedLines = []
  let snapshotLabel = '画布编辑'
  let nextNotes
  let nextBreaks
  let nextTags

  if (hasSyllables) {
    const lines = buildLines(state.notes, state.breaks)
    const notes = state.notes.map((note) => ({ ...note }))
    const seen = new Set()
    for (const [index, entry] of syllableEdits.entries()) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`syllableLines 第 ${index + 1} 项必须是 { line, syllables, language? } 对象。`)
      }
      const lineNo = Number(entry.line)
      if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > lines.length) {
        throw new Error(`syllableLines 第 ${index + 1} 项的 line 必须是 1..${lines.length} 的整数行号（收到 ${JSON.stringify(entry.line)}）；本次编辑未写入。`)
      }
      if (seen.has(lineNo)) throw new Error(`syllableLines 里第 ${lineNo} 行重复了，每行最多给一项。`)
      seen.add(lineNo)
      const raw = typeof entry.syllables === 'string' ? entry.syllables.trim() : ''
      if (raw === '') throw new Error(`syllableLines 第 ${lineNo} 行的 syllables 必须是非空字符串。`)
      if (entry.language !== undefined && entry.language !== null && typeof entry.language !== 'string') {
        throw new Error(`syllableLines 第 ${lineNo} 行的 language 必须是语言短码字符串（如 "zh"、"en"）。`)
      }
      const sel = resolveRange(`p${lineNo}`, lines)
      const lineNotes = notes.slice(sel.first, sel.last + 1)
      const template = lineNotes.map((note) => note.syllable ?? '')
      const tokens = raw.split(/\s+/).filter(Boolean)
      const expanded = expandSyllables(tokens, template)
      if (expanded === null) {
        const count = lineNotes.length
        const slots = template.filter((syllable) => syllable !== '-').length
        const choices = slots < count && slots > 0
          ? `每音一个（含 "-"）共 ${count} 个，或只写 ${slots} 个发声位（系统按「词」原位补 "-"）`
          : `每音一个（含 "-"）共 ${count} 个`
        throw new Error(`syllableLines 第 ${lineNo} 行有 ${count} 个音符，但给了 ${tokens.length} 个音节；须一音符一个（${choices}）。本次编辑未写入。`)
      }
      const overrideLanguage = normalizeLanguage(entry.language)
      const lineLanguage = overrideLanguage
        || lineNotes.map((note) => normalizeLanguage(note.language)).find(Boolean)
        || normalizeLanguage(state.language)
        || 'zh'
      for (const [k, token] of expanded.entries()) {
        if (isZhLanguage(lineLanguage) && HANZI.test(token)) {
          throw new Error(`syllableLines 第 ${lineNo} 行第 ${k + 1} 个音节是汉字 ${JSON.stringify(token)}；zh 须写无声调拼音（例如 "hang"），其它语言写对应演唱音节。本次编辑未写入。`)
        }
        notes[sel.first + k] = { ...notes[sel.first + k], pinyin: token }
      }
      // An explicitly named line language persists on the line's notes (and a
      // language equal to the canvas default drops any stored override), so a
      // later zero-arg canvas sing replays this line in the confirmed language.
      if (overrideLanguage !== '') {
        const baseLanguage = normalizeLanguage(state.language) || 'zh'
        for (let k = 0; k < lineNotes.length; k++) {
          const noteIndex = sel.first + k
          if (overrideLanguage !== baseLanguage) notes[noteIndex] = { ...notes[noteIndex], language: overrideLanguage }
          else {
            const { language: _dropped, ...rest } = notes[noteIndex]
            notes[noteIndex] = rest
          }
        }
      }
    }
    nextNotes = notes
    nextBreaks = state.breaks
    nextTags = state.tags
    snapshotLabel = '修改行音节'
    changedLines = [...seen].sort((a, b) => a - b)
  } else if (hasText) {
    const text = applyTextReplacements(beforeLines.join('\n'), textEdits, replaceAll === true)
    const rebuilt = rebuildFromSource(state, text)
    nextNotes = rebuilt.notes
    nextBreaks = rebuilt.breaks
    nextTags = rebuilt.tags
    changedLines = changedSourceLineNumbers(beforeLines, canvasSourceLines({ notes: nextNotes, breaks: nextBreaks, tags: nextTags }))
  } else if (hasTranspose || hasShift) {
    const lines = buildLines(state.notes, state.breaks)
    const sel = resolveCanvasRange(range, lines)
    const notes = state.notes.map((note) => ({ ...note }))
    let semitones = 0
    if (hasTranspose) {
      semitones = Number(transpose)
      if (!Number.isInteger(semitones) || Math.abs(semitones) > 24) throw new Error('transpose must be an integer within ±24 semitones')
    }
    let beats = 0
    if (hasShift) {
      beats = Number(shift)
      if (!Number.isFinite(beats) || Math.abs(beats) > 64) throw new Error('shift must be a number within ±64 beats')
    }
    for (let i = sel.first; i <= sel.last; i++) {
      if (semitones !== 0) {
        const midi = notes[i].midi + semitones
        if (midi < 0 || midi > 127) throw new Error(`transpose 后 ${notes[i].pitch} 超出 MIDI 范围 0–127`)
        notes[i] = { ...notes[i], midi, pitch: pitchName(midi) }
      }
      if (beats !== 0) {
        const start = round3(notes[i].start + beats)
        if (start < 0) {
          throw new Error(`shift ${beats} 拍会让选中行的音符起点小于 0 拍；本次编辑未写入。请减小平移拍数或缩小 range。`)
        }
        notes[i] = { ...notes[i], start }
      }
    }
    assertLinesDoNotOverlap(notes, state.breaks)
    nextNotes = notes
    nextBreaks = state.breaks
    nextTags = state.tags
    snapshotLabel = '画布变换'
    changedLines = changedSourceLineNumbers(beforeLines, canvasSourceLines({ notes, breaks: state.breaks, tags: state.tags }))
  }

  pushSnapshot(state, snapshotLabel)
  if (nextTitle !== undefined) state.title = nextTitle
  if (nextBpm !== undefined) state.bpm = nextBpm
  if (nextNotes !== undefined) {
    state.notes = nextNotes
    state.breaks = nextBreaks
    state.tags = nextTags
  }
  return { changedLines }
}

/**
 * Write verified syllables back onto canvas notes' `pinyin` cache. When the
 * caller declared the line's language, persist it on the line's notes too (or
 * drop it when it matches the canvas default), so a later zero-arg sing replays
 * the line in the confirmed language. Never touches `syllable` lyrics.
 * @param {object} state
 * @param {Map<number, { syllable: string, language: string }>} updates
 */
export function applySyllableCache(state, updates) {
  ensureCanvasState(state)
  const baseLanguage = normalizeLanguage(state.language) || 'zh'
  const notes = state.notes.map((note) => ({ ...note }))
  for (const [index, update] of updates.entries()) {
    if (index < 0 || index >= notes.length) continue
    if (update === null || typeof update !== 'object') continue
    const note = { ...notes[index], pinyin: update.syllable }
    const language = normalizeLanguage(update.language)
    if (language !== '') {
      if (language !== baseLanguage) note.language = language
      else delete note.language
    }
    notes[index] = note
  }
  state.notes = notes
}

/**
 * Render the canvas view as numbered editable source lines (no derived fields
 * inside a line): each phrase is one `N→ @start [tag] | 音: ... | 词: ...` line
 * that can be copied straight into `svs_canvas_edit` oldString.
 * `onlyLines` restricts the view to those 1-based line numbers — used to echo
 * every line touched by an edit instead of the first screen.
 */
export function renderCanvasView(state, { range, maxLines, onlyLines } = {}) {
  const bpm = state.bpm
  const lines = buildLines(state.notes, state.breaks)
  const totalNotes = state.notes.length
  const lastNote = lines.length === 0 ? null : state.notes[lines[lines.length - 1].last]
  const lastEnd = lastNote === null ? 0 : lastNote.start + lastNote.dur
  const durationSec = round2(lastEnd * 60 / Math.max(1, bpm))
  const head = `画布《${state.title}》· ${lines.length} 行 · ${totalNotes} 音 · ${durationSec}s · ${bpm} BPM · ${state.meter[0]}/${state.meter[1]}${state.savedSongId ? ` · 已存曲库 ${state.savedSongId}` : ''}`
  if (lines.length === 0) {
    return {
      text: `${head}\n画布当前为空：用 svs_melody 生成第一段旋律（自动追加进画布），或用 svs_canvas({ action: "load", songId }) 载入已有曲目。`,
      totalLines: 0, totalNotes: 0, durationSec, breathe: [],
    }
  }

  const sel = resolveCanvasRange(range, lines)
  const picked = Array.isArray(onlyLines)
    ? [...new Set(onlyLines.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= lines.length))].sort((a, b) => a - b)
    : []
  // A picked line list (multi-range edit echo) may be non-contiguous; otherwise walk the range.
  const targets = picked.length > 0 ? picked : Array.from({ length: sel.to - sel.from + 1 }, (_unused, index) => sel.from + index)
  const limit = maxLines ?? 20

  const breathe = breathSlots(state.notes, {
    first: 1,
    cuts: lines.slice(1).map((l) => l.first),
    maxRestBeats: (MAX_RENDERED_REST_SECONDS * bpm) / 60,
    bpm,
  })
  const globalBreathe = `换气位(breatheAfter可填): ${breathe.length > 0 ? breathe.join(',') : '（无可用行末静音）'}`

  const selectedLineNumbers = targets.slice(0, limit)
  const rows = []
  let prevLineNo = 0
  for (const lineNo of selectedLineNumbers) {
    if (prevLineNo !== 0 && lineNo > prevLineNo + 1) rows.push('  …')
    prevLineNo = lineNo
    const line = lines[lineNo - 1]
    const rowNotes = state.notes.slice(line.first, line.last + 1)
    rows.push(`${lineNo}→ ${serializeCanvasLine(state.tags[lineNo - 1], rowNotes)}`)
  }
  const tail = []
  const omitted = targets.length - selectedLineNumbers.length
  if (omitted > 0) {
    const lastShown = selectedLineNumbers[selectedLineNumbers.length - 1]
    tail.push(picked.length > 0
      ? `（另有 ${omitted} 个改动行未显示；用 svs_canvas_read 传 range 分段查看）`
      : `（其余 ${omitted} 行省略；用 range "p${lastShown + 1}..p${sel.to}" 分段查看）`)
  }
  const beatsPerBar = beatsPerBarOf(state)
  tail.push(globalBreathe)
  tail.push(barlineSummary(state, lines, beatsPerBar))
  tail.push(...lineBeatSummaries(state, lines, selectedLineNumbers, beatsPerBar))
  tail.push(...lineNoteOnsets(state, lines, selectedLineNumbers))
  tail.push(groupRangeSummary(state, lines))
  const melodyHint = identicalMelodyHint(state, lines)
  if (melodyHint !== '') tail.push(melodyHint)
  return {
    text: [head, ...rows, ...tail].join('\n'),
    totalLines: lines.length,
    totalNotes,
    durationSec,
    shownFrom: selectedLineNumbers[0],
    shownTo: selectedLineNumbers[selectedLineNumbers.length - 1],
    breathe,
  }
}

/** Compact 1-based line numbers like "p1–p4,p9". */
function formatLineNumberRanges(nums) {
  const parts = []
  let start = nums[0]
  let prev = nums[0]
  for (let i = 1; i <= nums.length; i++) {
    const n = nums[i]
    if (n === prev + 1) { prev = n; continue }
    parts.push(start === prev ? `p${start}` : `p${start}–p${prev}`)
    start = n
    prev = n
  }
  return parts.join(',')
}

function beatsPerBarOf(state) {
  const beats = Number(state?.meter?.[0])
  return Number.isFinite(beats) && beats > 0 ? beats : 4
}

/**
 * Explicit bar-line grid (in beats) outside the copyable source rows, so the
 * model can check whether line starts / accents land on barlines without
 * summing durations in its head.
 */
function barlineSummary(state, lines, beatsPerBar) {
  if (lines.length === 0) return ''
  const meter = Array.isArray(state.meter) && state.meter.length === 2 ? state.meter : [4, 4]
  const lastEnd = round3(runEndBeats(state.notes))
  const barCount = Math.max(1, Math.ceil(lastEnd / beatsPerBar - 1e-9))
  const marks = []
  for (let i = 0; i <= barCount; i++) marks.push(round3(i * beatsPerBar))
  return `小节分界(${meter[0]}/${meter[1]}，每${beatsPerBar}拍一条): ${marks.join(', ')}`
}

/**
 * Derived timing footer kept outside the copyable source rows: exact end beat,
 * silence before the next phrase and whether the line starts on a barline,
 * so the model never has to sum decimals (and mis-sum them) to check bar
 * alignment and breath room.
 */
function lineBeatSummaries(state, lines, lineNumbers, beatsPerBar) {
  if (lineNumbers.length === 0) return []
  const items = lineNumbers.map((lineNo) => {
    const line = lines[lineNo - 1]
    const start = round3(state.notes[line.first].start)
    const end = round3(runEndBeats(state.notes.slice(line.first, line.last + 1)))
    const nextStart = lineNo < lines.length ? round3(state.notes[lines[lineNo].first].start) : null
    const gap = nextStart === null ? '末' : round3(Math.max(0, nextStart - end))
    const offset = round3(start - Math.round(start / beatsPerBar) * beatsPerBar)
    const align = Math.abs(offset) < 1e-6 ? '小节线' : `偏离小节线${offset > 0 ? '+' : ''}${offset}拍`
    return `p${lineNo} ${start}–${end}/${gap}(${align})`
  })
  const linesOut = []
  for (let i = 0; i < items.length; i += 6) {
    linesOut.push(`${i === 0 ? '行拍区间(起拍–末音尾/后静音拍，末=无下一行): ' : '  '}${items.slice(i, i + 6).join('  ')}`)
  }
  return linesOut
}

/**
 * Per-note absolute onset beats for the shown lines (rests omitted) so accents
 * and barline crossings can be checked against 小节分界 without mental math.
 */
function lineNoteOnsets(state, lines, lineNumbers) {
  if (lineNumbers.length === 0) return []
  const items = lineNumbers.map((lineNo) => {
    const line = lines[lineNo - 1]
    const onsets = []
    for (let i = line.first; i <= line.last; i++) onsets.push(round3(state.notes[i].start))
    return `p${lineNo}: ${onsets.join(' ')}`
  })
  const rows = []
  for (let i = 0; i < items.length; i += 4) {
    rows.push(`${i === 0 ? '音起始拍(逐音绝对拍，对照小节分界): ' : '  '}${items.slice(i, i + 4).join('  ')}`)
  }
  return rows
}

/** Per-tag pitch span across the whole canvas (labels compressed to line ranges). */
function groupRangeSummary(state, lines) {
  if (lines.length === 0) return ''
  let totalLow = Infinity
  let totalHigh = -Infinity
  for (const note of state.notes) {
    totalLow = Math.min(totalLow, note.midi)
    totalHigh = Math.max(totalHigh, note.midi)
  }
  const groups = new Map()
  lines.forEach((line, index) => {
    const tag = String(state.tags[index] ?? '').trim() || '未分段'
    if (!groups.has(tag)) groups.set(tag, { nums: [], notes: [] })
    const group = groups.get(tag)
    group.nums.push(index + 1)
    for (let i = line.first; i <= line.last; i++) group.notes.push(state.notes[i])
  })
  const parts = []
  for (const [tag, group] of groups.entries()) {
    let low = Infinity
    let high = -Infinity
    for (const note of group.notes) {
      low = Math.min(low, note.midi)
      high = Math.max(high, note.midi)
    }
    parts.push(`${tag}[${formatLineNumberRanges(group.nums)}] ${pitchName(low)}–${pitchName(high)}(${low}–${high})`)
  }
  return `音域分布(按标签统计全画布): 总 ${pitchName(totalLow)}–${pitchName(totalHigh)}(${totalLow}–${totalHigh}) · ${parts.join(' · ')}`
}

/**
 * Deterministic repetition signal: groups of >= 3 lines whose pitch AND
 * duration sequences match exactly. Two-line repetition can be a deliberate
 * motif, so it stays unflagged, and nothing is emitted when no such group
 * exists (a warning shown on every view just gets ignored).
 */
function identicalMelodyHint(state, lines) {
  const groups = new Map()
  lines.forEach((line, index) => {
    let sig = ''
    for (let i = line.first; i <= line.last; i++) {
      const note = state.notes[i]
      sig += `${note.midi}:${round3(note.dur)},`
    }
    if (!groups.has(sig)) groups.set(sig, [])
    groups.get(sig).push(index + 1)
  })
  const repeated = [...groups.values()].filter((nums) => nums.length >= 3)
  if (repeated.length === 0) return ''
  const spans = repeated.map((nums) => {
    const parts = []
    let start = nums[0]
    let prev = nums[0]
    for (let i = 1; i <= nums.length; i++) {
      const n = nums[i]
      if (n === prev + 1) { prev = n; continue }
      parts.push(start === prev ? `${start}` : `${start}–${prev}`)
      if (n === undefined) break
      start = n
      prev = n
    }
    return `第 ${parts.join('、')} 行`
  }).join('；')
  return `提示：${spans}旋律完全相同。如果这是你的本意，可安全忽略，否则考虑调整音符消除此警告`
}

/**
 * Convert a canvas into a library song record (not yet stored; pass to `putSong`).
 * `base` is an existing library record to overwrite (explicit save target or
 * this canvas's previously saved song); its id, intro, createdAt, variants and
 * annotations (remapped to the new lines by their line's first note) are kept
 * so overwriting never destroys unrelated song metadata. A partial load
 * re-indexes its slice from note 0, so the new lines are shifted back by
 * `sourceNoteOffset` into `base`'s note numbering before remapping. Annotations
 * on lines outside a partial load have no anchor left on this canvas and are dropped.
 */
export function canvasToSongRecord(state, base = null) {
  const beatNotes = state.notes.map((note) => ({
    midi: Math.round(note.midi),
    start: note.start,
    dur: note.dur,
    syllable: note.syllable || '呐',
    pinyin: note.pinyin || '',
    groupId: note.groupId || '',
    ...(normalizeLanguage(note.language) !== '' ? { language: normalizeLanguage(note.language) } : {}),
  }))
  const tempo = Number(state.bpm) > 0 ? Number(state.bpm) : 90
  const scoreDoc = withMergedCanvasNotes(
    state.score ?? createScoreDoc({
      name: state.title,
      tempo,
      ticksPerBeat: DOC_TICKS_PER_BEAT,
      notes: beatNotes,
      language: state.language || 'zh',
    }),
    beatNotes,
    { name: state.title, tempo, language: state.language || 'zh' },
  )
  const now = new Date().toISOString()
  const id = base?.id || state.savedSongId || freshSongId()
  const lines = buildLines(state.notes, state.breaks)
  const offset = Number.isInteger(state.sourceNoteOffset) && state.sourceNoteOffset > 0 ? state.sourceNoteOffset : 0
  const anchoredLines = offset === 0
    ? lines
    : lines.map((line) => ({ first: line.first + offset, last: line.last + offset }))
  const annotations = base === null
    ? []
    : remapAnnotations(base.annotations ?? [], base.lines ?? [], anchoredLines)
  return hydrateSong({
    id,
    title: state.title,
    intro: typeof base?.intro === 'string' ? base.intro : '由 DClilt 画布创作保存',
    language: state.language || 'zh',
    source: { format: 'canvas', name: state.title, bytes: 0, importer: 'dclilt-canvas' },
    candidate: { id: 'canvas', label: 'canvas' },
    score: scoreDoc,
    meter: state.meter,
    durationSec: scoreDurationSeconds(scoreDoc),
    breaks: [...state.breaks],
    annotations,
    segmentation: { mode: 'composed', gapBeats: 1.5, at: now },
    ingest: { pipelineVersion: 2, phraseGapBeats: 1.5, createdAt: base?.createdAt || now },
    createdAt: base?.createdAt || now,
    updatedAt: now,
    manual: { ...(base?.manual ?? {}), lines: true, lyrics: true },
    diagnostics: [],
    variants: Array.isArray(base?.variants) ? base.variants : [],
  })
}
