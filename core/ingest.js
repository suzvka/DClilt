import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getSong, putSong, readConfig, svsHome, MAX_TITLE, MAX_INTRO } from './library.js'
import { buildLines, breaksOf, buildSong, segmentLines, withDefaultLyrics } from './score.js'
import { beatNotesOfDoc, docNotes, withStudioNotes } from './document.js'
import { annotationCount, normalizeAnnotations } from './annotations.js'
import { ERROR_CODES, svsError } from './errors.js'
import { DEFAULT_LANGUAGE, defaultLyricFor, normalizeLanguage, parseLanguageCode } from './languages.js'

function songIdOf(sha256, candidateId, transpose) {
  return `sq_${createHash('sha256').update(`${sha256}:${candidateId}:${transpose}`).digest('hex').slice(0, 10)}`
}

// Transient upload cache for the two-step analyze -> preview/learn handshake.
// Songs never reference these files: an entry only needs to outlive the user's
// choice of candidate, not the imported song. Idle entries expire after a day
// and the cache is capped, oldest-last-used first.
const IMPORT_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const IMPORT_CACHE_LIMIT_BYTES = 256 * 1024 * 1024
const IMPORT_CACHE_FILE = /^[0-9a-f]{64}\.bin$/

function importCacheDir() {
  return join(svsHome(), 'import-cache')
}

function pruneImportCache(dir, now = Date.now()) {
  let entries
  try {
    entries = readdirSync(dir)
      .filter((name) => IMPORT_CACHE_FILE.test(name))
      .map((name) => {
        const path = join(dir, name)
        try {
          const stat = statSync(path)
          return { path, mtimeMs: stat.mtimeMs, size: stat.size }
        } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
  } catch { return }
  let total = entries.reduce((sum, entry) => sum + entry.size, 0)
  for (const entry of entries) {
    if (now - entry.mtimeMs <= IMPORT_CACHE_TTL_MS && total <= IMPORT_CACHE_LIMIT_BYTES) continue
    try {
      rmSync(entry.path, { force: true })
      total -= entry.size
    } catch { /* best-effort cache cleanup */ }
  }
}

function cacheImportBytes(bytes) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const dir = importCacheDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${sha256}.bin`)
  if (existsSync(file)) {
    try { const now = new Date(); utimesSync(file, now, now) } catch { writeFileSync(file, bytes) }
  } else {
    writeFileSync(file, bytes)
  }
  pruneImportCache(dir)
  return sha256
}

/**
 * Read transient upload bytes by the `sha256` handle returned from `analyze`.
 * Returns `undefined` once the entry has been evicted or never existed.
 *
 * @param {string} sha256
 * @returns {Uint8Array | undefined}
 */
export function readCachedImport(sha256) {
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return undefined
  const file = join(importCacheDir(), `${sha256}.bin`)
  try {
    const now = Date.now()
    const stat = statSync(file)
    if (now - stat.mtimeMs > IMPORT_CACHE_TTL_MS) {
      try { rmSync(file, { force: true }) } catch { /* best-effort cleanup */ }
      return undefined
    }
    const bytes = readFileSync(file)
    try { const date = new Date(now); utimesSync(file, date, date) } catch { /* best-effort LRU touch */ }
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  } catch {
    return undefined
  }
}

export function analyze(service, bytes, name, importerId, cache = true) {
  // One cap for every byte-based caller: the panel upload, the bridge and the
  // model-facing verb all end up here, and no importer may face unbounded input.
  const limit = readConfig().maxMidiBytes
  if (bytes.byteLength > limit) {
    throw svsError(ERROR_CODES.TOO_LARGE, `a score file is at most ${limit} bytes, but this one is ${bytes.byteLength}`)
  }
  const { importer, imported } = service.import(bytes, { name, ...(importerId === undefined ? {} : { importerId }) })
  const sha256 = cache
    ? cacheImportBytes(bytes)
    : createHash('sha256').update(bytes).digest('hex')
  return {
    sha256,
    bytes: bytes.byteLength,
    name,
    importer: importer.id,
    importerLabel: importer.label,
    meta: imported.meta,
    candidates: imported.candidates,
  }
}

export function preview(service, body) {
  const { sha256, candidateId } = body
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) { throw svsError(ERROR_CODES.INVALID, 'sha256 must be the hash returned by analyze') }
  if (typeof candidateId !== 'string' || candidateId === '') { throw svsError(ERROR_CODES.INVALID, 'candidateId is required') }
  const bytes = readCachedImport(sha256)
  if (bytes === undefined) { throw svsError(ERROR_CODES.NOT_FOUND, 'that upload is no longer in the transient import cache; upload the file again') }
  const config = readConfig()
  const { imported } = service.import(bytes, {
    name: typeof body.name === 'string' ? body.name : 'preview',
    ...(typeof body.importer === 'string' && body.importer !== '' ? { importerId: body.importer } : {}),
  })
  let songLanguage = DEFAULT_LANGUAGE
  if (body.language !== undefined && body.language !== null && body.language !== '') {
    try {
      songLanguage = parseLanguageCode(body.language, { where: 'language' })
    } catch (error) {
      throw svsError(ERROR_CODES.INVALID, error instanceof Error ? error.message : String(error))
    }
  }
  const transpose = Number(body.transpose) || 0
  const requested = Number(body.gapBeats)
  const gapBeats = Number.isFinite(requested) && requested > 0 ? requested : config.phraseGapBeats
  const { notes: rawNotes } = imported.materialize(candidateId, { transpose })
  const notes = withDefaultLyrics(rawNotes, (note) => defaultLyricFor(note.language || songLanguage))
  const lines = Array.isArray(body.breaks)
    ? buildLines(notes, body.breaks)
    : segmentLines(notes, gapBeats)
  return {
    notes: notes.map((note) => ({
      pitch: note.pitch,
      midi: note.midi,
      start: note.start,
      dur: note.dur,
      ...(note.syllable === undefined ? {} : { syllable: note.syllable }),
      ...(normalizeLanguage(note.language) === '' ? {} : { language: normalizeLanguage(note.language) }),
    })),
    lines: lines.map(publicLine),
    gapBeats,
    meta: imported.meta,
  }
}

export function learn(service, body) {
  const config = readConfig()
  const { sha256, candidateId, title, transpose } = body
  if (body.tempo !== undefined) {
    const value = Number(body.tempo)
    if (!Number.isFinite(value) || value < 1 || value > 300) {
      throw svsError(ERROR_CODES.INVALID, 'tempo must be a number within 1..300')
    }
  }
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) { throw svsError(ERROR_CODES.INVALID, 'sha256 must be the hash returned by analyze') }
  if (typeof candidateId !== 'string' || candidateId === '') { throw svsError(ERROR_CODES.INVALID, 'candidateId is required') }
  const bytes = readCachedImport(sha256)
  if (bytes === undefined) { throw svsError(ERROR_CODES.NOT_FOUND, 'that upload is no longer in the transient import cache; upload the file again') }
  let songLanguage
  if (body.language !== undefined && body.language !== null && body.language !== '') {
    try {
      songLanguage = parseLanguageCode(body.language, { where: 'language' })
    } catch (error) {
      throw svsError(ERROR_CODES.INVALID, error instanceof Error ? error.message : String(error))
    }
  }
  const importerId = typeof body.importer === 'string' && body.importer !== '' ? body.importer : undefined
  const { importer, imported } = service.import(bytes, { name: typeof body.name === 'string' ? body.name : 'upload', ...(importerId === undefined ? {} : { importerId }) })
  if (songLanguage === undefined) {
    const candidateLanguage = imported.candidates.find((entry) => entry.id === candidateId)?.language
    if (typeof candidateLanguage === 'string' && candidateLanguage !== '') {
      try {
        songLanguage = parseLanguageCode(candidateLanguage, { where: 'language' })
      } catch { /* non-standard clip tag: keep the default song language */ }
    }
  }
  const id = songIdOf(sha256, candidateId, Number(transpose) || 0)
  const existing = getSong(id)
  if (existing !== undefined) {
    // There is no re-learn: a learned line is edited, never re-imported over.
    throw svsError(ERROR_CODES.CONFLICT, 'this line is already learned; edit the existing song instead', { song: publicSong(existing) })
  }
  const built = buildSong({
    id,
    title: typeof title === 'string' && title.trim() !== '' ? title.trim().slice(0, MAX_TITLE) : 'Untitled',
    intro: typeof body.intro === 'string' ? body.intro.slice(0, MAX_INTRO) : '',
    ...(songLanguage === undefined ? {} : { language: songLanguage }),
    source: { name: typeof body.name === 'string' ? body.name : '', importer: importer.id },
    imported,
    candidateId,
    transpose: Number(transpose) || 0,
    ...(body.tempo === undefined ? {} : { tempo: Number(body.tempo) }),
    ...(Array.isArray(body.breaks) ? { breaks: body.breaks } : Array.isArray(body.lines) ? { lines: body.lines } : {}),
    phraseGapBeats: config.phraseGapBeats,
  })
  applySyllableEdits(built.song, body.syllableEdits)
  applyLanguageEdits(built.song, body.languageEdits)
  if (body.annotations !== undefined) {
    built.song.annotations = normalizeAnnotations(body.annotations, built.song.lines.length)
    built.song.manual = { ...(built.song.manual ?? {}), annotations: true }
  }
  putSong(built.song)
  return { song: publicSong(built.song), diagnostics: built.diagnostics }
}

/** Apply a sparse, note-indexed lyric patch to the canonical document and rebuild the derived line text. */
export function applySyllableEdits(song, edits) {
  if (edits === undefined) return
  const doc = song.score
  const currentNotes = docNotes(doc)
  if (!Array.isArray(edits) || edits.length > currentNotes.length) throw new Error('歌词修改必须是有效的音符列表。')
  if (edits.length === 0) return
  const seen = new Set()
  /** @type {Map<number, string>} */
  const changes = new Map()
  for (const edit of edits) {
    const { index, syllable } = edit ?? {}
    if (!Number.isInteger(index) || index < 0 || index >= currentNotes.length || seen.has(index)) {
      throw new Error('歌词修改的音符编号无效或重复。')
    }
    if (typeof syllable !== 'string' || /[\r\n]/.test(syllable)) throw new Error(`音符 ${index + 1} 的歌词必须是单行文本。`)
    seen.add(index)
    changes.set(index, syllable.trim())
  }
  const notes = currentNotes.map((note, index) => {
    if (!changes.has(index)) return note
    const lyric = changes.get(index) ?? ''
    if (lyric === note.lyric) return note
    const { syllable: _staleSyllable, ...rest } = note
    return { ...rest, lyric, pinyin: '' }
  })
  const breaks = Array.isArray(song.breaks)
    ? song.breaks
    : (Array.isArray(song.lines) ? breaksOf(song.lines) : [])
  song.score = withStudioNotes(doc, notes)
  song.breaks = [...breaks]
  // Hydrated records expose `lines` as a derived accessor; plain copies get the
  // projected list so a caller can read the result of this call.
  song.lines = buildLines(beatNotesOfDoc(song.score), song.breaks)
  song.manual = { ...song.manual, lyrics: true }
}

/** Apply a sparse, note-indexed language patch; an empty code clears the override. */
export function applyLanguageEdits(song, edits) {
  if (edits === undefined) return
  const doc = song.score
  const currentNotes = docNotes(doc)
  if (!Array.isArray(edits) || edits.length > currentNotes.length) throw new Error('语言修改必须是有效的音符列表。')
  if (edits.length === 0) return
  const seen = new Set()
  /** @type {Map<number, string>} */
  const changes = new Map()
  for (const edit of edits) {
    const { index, language } = edit ?? {}
    if (!Number.isInteger(index) || index < 0 || index >= currentNotes.length || seen.has(index)) {
      throw new Error('语言修改的音符编号无效或重复。')
    }
    if (typeof language !== 'string') throw new Error(`音符 ${index + 1} 的语言必须是语言代码。`)
    seen.add(index)
    changes.set(index, parseLanguageCode(language, { where: `note ${index + 1} language`, optional: true }))
  }
  const songLanguage = normalizeLanguage(song.language) || DEFAULT_LANGUAGE
  const notes = currentNotes.map((note, index) => {
    if (!changes.has(index)) return note
    const language = changes.get(index)
    if (!language || language === songLanguage) {
      if (note.language === undefined) return note
      const { language: _dropped, ...rest } = note
      return rest
    }
    if (note.language === language) return note
    return { ...note, language }
  })
  const breaks = Array.isArray(song.breaks)
    ? song.breaks
    : (Array.isArray(song.lines) ? breaksOf(song.lines) : [])
  song.score = withStudioNotes(doc, notes)
  song.breaks = [...breaks]
  song.lines = buildLines(beatNotesOfDoc(song.score), song.breaks)
  song.manual = { ...song.manual, languages: true }
}

/**
 * @param {any} song
 * @returns {object} Panel-facing summary without the note list.
 */
export function publicSong(song) {
  const hasScore = song.score !== undefined && song.score !== null
  const noteCount = hasScore
    ? docNotes(song.score).length
    : (Number.isInteger(song.noteCount) ? song.noteCount : (song.notes?.length ?? 0))
  const lineCount = hasScore && Array.isArray(song.lines)
    ? song.lines.length
    : (noteCount === 0 ? 0 : (Array.isArray(song.breaks) ? song.breaks.length + 1 : 0))
  return {
    id: song.id,
    title: song.title,
    intro: song.intro ?? '',
    language: normalizeLanguage(song.language) || DEFAULT_LANGUAGE,
    line: song.candidate?.label ?? '',
    format: song.source?.format ?? '',
    notes: noteCount,
    lines: lineCount,
    annotations: annotationCount(song),
    segmentation: song.segmentation?.mode ?? 'gap',
    durationSec: song.durationSec,
    variants: (song.variants ?? []).length,
    createdAt: song.createdAt ?? song.ingest?.createdAt,
    updatedAt: song.updatedAt,
  }
}

/**
 * @param {any} line
 * @returns {object} One line as the panel renders it.
 */
function publicLine(line) {
  return {
    i: line.i,
    first: line.first,
    last: line.last,
    start: line.start,
    beats: line.beats,
    notes: line.notes,
    low: line.low,
    high: line.high,
    lyric: line.lyric,
  }
}
