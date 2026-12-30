/**
 * Canonical score document layer.
 *
 * A stored song keeps its musical content in a neutral `StudioDoc` v2 from
 * `@yungui/omni-score` (multi-track document with one primary vocal track) in
 * an external `.osr` file, and its line breaks as a plain list of note indices
 * (`breaks`, 0-based) in the song manifest. Everything else on the record —
 * title, intro, annotations, variants, source, voice, segmentation — stays
 * DClilt host metadata.
 *
 * Every other representation is a read-only projection computed here:
 *
 * - `lines` rebuilds the line summaries from `score` + `breaks` on access;
 * - `notes` projects beat positions from the primary vocal track;
 * - `bpm` reads `score.tempo`;
 *
 * so none of them is persisted or can go stale when the document changes.
 * `persistedSong()` and `songView()` are the two explicit output shapes: the
 * on-disk manifest record (no derived fields, no inline score) and the API
 * view (derived fields added).
 *
 * @module svs/core/document
 */

import { defaultCurveStep, emptyCurves, tickToSec } from '@yungui/omni-score'
import { pitchName } from './midi.js'
import { buildLines } from './lines.js'
import { DEFAULT_LANGUAGE, normalizeLanguage } from './languages.js'
import { STORAGE_VERSION, songScoreRelativePath } from './score-files.js'

/**
 * Ticks per quarter used for stored documents. The importer stores beat
 * positions to three decimals, so 1000 ticks per beat round-trips exactly.
 */
export const DOC_TICKS_PER_BEAT = 1000

/** Stable id / name of the single primary vocal track DClilt edits and sings. */
export const PRIMARY_TRACK_ID = 'vt_main'
export const PRIMARY_TRACK_NAME = '主唱'

/** @param {number} value @returns {number} */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/**
 * The value of an own data property, or undefined for an accessor or a
 * missing property.
 * @param {object} object
 * @param {string} key
 * @returns {{ present: boolean, value: unknown }}
 */
function ownData(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  return descriptor !== undefined && 'value' in descriptor
    ? { present: true, value: descriptor.value }
    : { present: false, value: undefined }
}

/* ------------------------------------------------------------- track helpers */

/** The single primary vocal track (first `kind: 'vocal'` track). */
export function primaryVocalTrack(doc) {
  if (doc === null || typeof doc !== 'object' || !Array.isArray(doc.tracks)) return undefined
  return doc.tracks.find((track) => track !== null && typeof track === 'object' && track.kind === 'vocal')
}

/** Studio notes of the primary vocal track (empty when the doc has no track). */
export function docNotes(doc) {
  const track = primaryVocalTrack(doc)
  if (track !== undefined && Array.isArray(track.notes)) return track.notes
  if (doc !== null && typeof doc === 'object' && Array.isArray(doc.notes)) return doc.notes
  return []
}

/** Whether `doc` already has the StudioDoc v2 multi-track shape. */
export function isStudioDocV2(doc) {
  return doc !== null
    && typeof doc === 'object'
    && doc.version === 2
    && Array.isArray(doc.tracks)
    && doc.tracks.length > 0
}

/**
 * A group id no earlier syllable group claimed. Old scores reused per-line ids
 * (`g1`, `g2`, …) across sections; omni-score groups notes by `groupId` for
 * the whole track, so a reused id would turn later syllables into melisma
 * members of the first group. Falls back to the note id, which is already unique.
 * @param {string} base
 * @param {Set<string>} used
 * @returns {string}
 */
function freshGroupId(base, used) {
  let candidate = base
  let serial = 1
  while (candidate === '' || used.has(candidate)) {
    candidate = `${base}~${serial}`
    serial += 1
  }
  return candidate
}

/** Normalize a studio note array in place-free fashion, preserving extensions. */
function normalizeStudioNotes(notes, { ppq = DOC_TICKS_PER_BEAT } = {}) {
  const safePpq = positive(ppq, DOC_TICKS_PER_BEAT)
  const usedIds = new Set()
  const usedGroups = new Set()
  const out = []
  for (const [index, raw] of (Array.isArray(notes) ? notes : []).entries()) {
    if (raw === null || typeof raw !== 'object') {
      throw new Error(`note ${index + 1} must be an object`)
    }
    let id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : ''
    if (id === '' || usedIds.has(id)) {
      let serial = index + 1
      do {
        id = `n${serial}`
        serial += 1
      } while (usedIds.has(id))
    }
    usedIds.add(id)

    const startNumber = Number(raw.start)
    const lengthNumber = Number(raw.length)
    const midiNumber = Number(raw.midi)
    if (!Number.isFinite(startNumber)) throw new Error(`note ${id}: start must be a finite number`)
    if (!Number.isFinite(lengthNumber) || lengthNumber <= 0) throw new Error(`note ${id}: length must be a positive number`)
    if (!Number.isFinite(midiNumber) || Math.round(midiNumber) < 0 || Math.round(midiNumber) > 127) {
      throw new Error(`note ${id}: midi must be within 0..127`)
    }
    const start = Math.max(0, Math.round(startNumber))
    const length = Math.max(1, Math.round(lengthNumber))
    const midi = Math.round(midiNumber)
    const lyric = typeof raw.lyric === 'string'
      ? raw.lyric
      : (typeof raw.syllable === 'string' ? raw.syllable : '')
    const pinyin = typeof raw.pinyin === 'string' ? raw.pinyin : ''
    const { language: rawLanguage, ...rest } = raw
    const language = normalizeLanguage(rawLanguage)
    const lyricTrimmed = lyric.trim()
    let groupId = typeof raw.groupId === 'string' && raw.groupId !== '' ? raw.groupId : id
    if (lyricTrimmed === '-' && out.length > 0) {
      groupId = out[out.length - 1].groupId
    } else if (lyricTrimmed !== '') {
      if (usedGroups.has(groupId)) groupId = freshGroupId(id, usedGroups)
      usedGroups.add(groupId)
    }
    out.push({
      ...rest,
      id,
      start,
      length,
      midi,
      lyric,
      pinyin,
      ...(language === '' ? {} : { language }),
      groupId,
    })
  }
  return out
}

/** Convert legacy beat notes (`start/dur` in beats, `syllable`) to StudioNotes. */
export function studioNotesFromBeatNotes(beatNotes, { ppq = DOC_TICKS_PER_BEAT } = {}) {
  const safePpq = positive(ppq, DOC_TICKS_PER_BEAT)
  const out = []
  let serial = 0
  for (const raw of (Array.isArray(beatNotes) ? beatNotes : [])) {
    if (raw === null || typeof raw !== 'object') throw new Error('beat note must be an object')
    serial += 1
    const id = `n${serial}`
    const startNumber = Number(raw.start ?? 0)
    const durNumber = Number(raw.dur ?? 0)
    const midiNumber = Number(raw.midi ?? 0)
    if (!Number.isFinite(startNumber)) throw new Error(`note ${serial}: start must be a finite number`)
    if (!Number.isFinite(durNumber)) throw new Error(`note ${serial}: dur must be a finite number`)
    if (!Number.isFinite(midiNumber) || Math.round(midiNumber) < 0 || Math.round(midiNumber) > 127) {
      throw new Error(`note ${serial}: midi must be within 0..127`)
    }
    const start = Math.max(0, Math.round(startNumber * safePpq))
    const length = Math.max(1, Math.round(durNumber * safePpq))
    const midi = Math.round(midiNumber)
    const lyric = typeof raw.syllable === 'string'
      ? raw.syllable
      : (typeof raw.lyric === 'string' ? raw.lyric : '')
    const pinyin = typeof raw.pinyin === 'string' ? raw.pinyin : ''
    const language = normalizeLanguage(raw.language)
    let groupId = typeof raw.groupId === 'string' && raw.groupId !== '' ? raw.groupId : id
    if (lyric.trim() === '-' && out.length > 0) groupId = out[out.length - 1].groupId
    out.push({
      id,
      start,
      length,
      midi,
      lyric,
      pinyin,
      ...(language === '' ? {} : { language }),
      groupId,
    })
  }
  return out
}

/**
 * Build a StudioDoc v2 with one primary vocal track from StudioNote-shaped
 * notes (already in ticks).
 */
export function studioDocFromNotes(notes, {
  name = 'Untitled',
  tempo = 120,
  ticksPerBeat = DOC_TICKS_PER_BEAT,
  language = '',
} = {}) {
  const ppq = positive(ticksPerBeat, DOC_TICKS_PER_BEAT)
  const bpm = positive(tempo, 120)
  const cleanName = typeof name === 'string' && name.trim() !== '' ? name : 'Untitled'
  const lang = normalizeLanguage(language)
  return {
    version: 2,
    name: cleanName,
    tempo: bpm,
    ticksPerBeat: ppq,
    tracks: [{
      id: PRIMARY_TRACK_ID,
      kind: 'vocal',
      name: PRIMARY_TRACK_NAME,
      ...(lang === '' ? {} : { language: lang }),
      notes: normalizeStudioNotes(notes, { ppq }),
      curves: emptyCurves(defaultCurveStep(ppq)),
    }],
  }
}

/**
 * Build a StudioDoc v2 from legacy beat notes (importer output, tests, old
 * beat-note records).
 *
 * @param {{ name?: string, tempo?: number, ticksPerBeat?: number, notes?: object[], language?: string }} [input]
 * @returns {import('@yungui/omni-score').StudioDoc}
 */
export function createScoreDoc({
  name = 'Untitled',
  tempo = 120,
  ticksPerBeat = DOC_TICKS_PER_BEAT,
  notes = [],
  language = '',
} = {}) {
  const ppq = positive(ticksPerBeat, DOC_TICKS_PER_BEAT)
  return studioDocFromNotes(studioNotesFromBeatNotes(notes, { ppq }), {
    name,
    tempo,
    ticksPerBeat: ppq,
    language,
  })
}

/**
 * Normalize an existing StudioDoc v2 (or convert a legacy v1 flat score doc)
 * without losing unknown extension fields.
 *
 * @param {object} doc
 * @param {{ name?: string, tempo?: number, language?: string }} [options]
 */
export function normalizeScoreDoc(doc, options = {}) {
  if (doc === null || typeof doc !== 'object') {
    throw new Error('score document must be an object')
  }
  if (!isStudioDocV2(doc)) {
    if (doc.version === 1 || Array.isArray(doc.notes)) {
      const notes = Array.isArray(doc.notes) ? doc.notes : []
      const looksLikeBeatNotes = notes.length > 0
        && notes.every((note) => note !== null && typeof note === 'object')
        && notes.some((note) => typeof note.dur === 'number' && typeof note.length !== 'number')
      const converted = looksLikeBeatNotes
        ? studioNotesFromBeatNotes(notes, { ppq: positive(doc.ticksPerBeat, DOC_TICKS_PER_BEAT) })
        : notes
      return studioDocFromNotes(converted, {
        name: options.name ?? doc.name,
        tempo: options.tempo ?? doc.tempo,
        ticksPerBeat: positive(doc.ticksPerBeat, DOC_TICKS_PER_BEAT),
        language: options.language ?? doc.language ?? '',
      })
    }
    throw new Error('score must be a StudioDoc v2 with tracks')
  }
  const ppq = positive(doc.ticksPerBeat, DOC_TICKS_PER_BEAT)
  const bpm = positive(options.tempo ?? doc.tempo, 120)
  const name = typeof options.name === 'string' && options.name.trim() !== ''
    ? options.name
    : (typeof doc.name === 'string' && doc.name.trim() !== '' ? doc.name : 'Untitled')
  const tracks = Array.isArray(doc.tracks) ? doc.tracks.slice() : []
  let trackIndex = tracks.findIndex((track) => track !== null && typeof track === 'object' && track.kind === 'vocal')
  if (trackIndex === -1) {
    tracks.unshift({
      id: PRIMARY_TRACK_ID,
      kind: 'vocal',
      name: PRIMARY_TRACK_NAME,
      notes: [],
      curves: emptyCurves(defaultCurveStep(ppq)),
    })
    trackIndex = 0
  }
  const currentTrack = tracks[trackIndex]
  const notes = normalizeStudioNotes(currentTrack.notes, { ppq })
  const rawLanguage = options.language !== undefined ? options.language : currentTrack.language
  const language = normalizeLanguage(rawLanguage)
  const curves = currentTrack.curves !== null
    && typeof currentTrack.curves === 'object'
    && Number.isFinite(currentTrack.curves.stepTick)
    && currentTrack.curves.stepTick > 0
    && Array.isArray(currentTrack.curves.curves)
    ? currentTrack.curves
    : emptyCurves(defaultCurveStep(ppq))
  const { language: _oldLanguage, ...trackRest } = currentTrack
  tracks[trackIndex] = {
    ...trackRest,
    id: typeof currentTrack.id === 'string' && currentTrack.id !== '' ? currentTrack.id : PRIMARY_TRACK_ID,
    kind: 'vocal',
    name: typeof currentTrack.name === 'string' && currentTrack.name !== '' ? currentTrack.name : PRIMARY_TRACK_NAME,
    ...(language === '' ? {} : { language }),
    notes,
    curves,
  }
  return { ...doc, version: 2, name, tempo: bpm, ticksPerBeat: ppq, tracks }
}

/**
 * Replace the primary vocal track's notes with StudioNote-shaped notes.
 *
 * Host/lyric-layer batch replacements invalidate a stored structured
 * `syllable` spec (phoneme tokens and duration layers) whenever its note's
 * pronunciation-bearing fields (`lyric`, `pinyin` or `language`) changed (or the
 * note id is new). Piano-roll full-document saves go through
 * `normalizeSingleTrackDoc` instead, which preserves edited syllable specs.
 */
export function withStudioNotes(doc, notes, options = {}) {
  const base = normalizeScoreDoc(doc, options)
  const ppq = base.ticksPerBeat
  const track = primaryVocalTrack(base)
  const oldById = new Map(track.notes.map((note) => [note.id, note]))
  const normalized = normalizeStudioNotes(notes, { ppq }).map((note) => {
    const old = oldById.get(note.id)
    const unchanged = old !== undefined
      && note.lyric === old.lyric
      && (note.pinyin ?? '') === (old.pinyin ?? '')
      && normalizeLanguage(note.language) === normalizeLanguage(old.language)
    if (unchanged || !('syllable' in note)) return note
    const { syllable: _staleSyllable, ...rest } = note
    return rest
  })
  return {
    ...base,
    tracks: base.tracks.map((item) => (item === track ? { ...item, notes: normalized } : item)),
  }
}

/**
 * Replace the primary vocal track's notes from beat notes (`start/dur` in
 * beats, `syllable`), preserving the document's other tracks and curves.
 */
export function withBeatNotes(doc, beatNotes, options = {}) {
  const base = normalizeScoreDoc(doc, options)
  const ppq = base.ticksPerBeat
  const notes = normalizeStudioNotes(studioNotesFromBeatNotes(beatNotes, { ppq }), { ppq })
  const track = primaryVocalTrack(base)
  return {
    ...base,
    tracks: base.tracks.map((item) => (item === track ? { ...item, notes } : item)),
  }
}

/** Set the primary vocal track's default language (synced from host metadata). */
export function withDocLanguage(doc, language) {
  const base = normalizeScoreDoc(doc)
  const lang = normalizeLanguage(language)
  const track = primaryVocalTrack(base)
  return {
    ...base,
    tracks: base.tracks.map((item) => {
      if (item !== track) return item
      const { language: _old, ...rest } = item
      return lang === '' ? rest : { ...rest, language: lang }
    }),
  }
}

/* ---------------------------------------------------------- song projections */

/**
 * Project one stored document into the beat-note view used by the compile and
 * compatibility surfaces. Order and values match the old `song.notes` list.
 *
 * @param {import('@yungui/omni-score').StudioDoc} doc
 * @returns {import('./contracts.js').SongNote[]}
 */
export function beatNotesOfDoc(doc) {
  const ppq = positive(doc?.ticksPerBeat, DOC_TICKS_PER_BEAT)
  return docNotes(doc).map((note) => {
    const beat = {
      midi: note.midi,
      pitch: pitchName(note.midi),
      start: round3(note.start / ppq),
      dur: round3(note.length / ppq),
    }
    if (typeof note.lyric === 'string' && note.lyric !== '') beat.syllable = note.lyric
    if (typeof note.pinyin === 'string' && note.pinyin !== '') beat.pinyin = note.pinyin
    const language = normalizeLanguage(note.language)
    if (language !== '') beat.language = language
    return beat
  })
}

/**
 * The break positions a line list encodes (legacy records and projections).
 * @param {unknown} lines
 * @returns {number[]}
 */
export function breaksOfLines(lines) {
  if (!Array.isArray(lines) || lines.length <= 1) return []
  /** @type {number[]} */
  const out = []
  for (const line of lines.slice(1)) {
    const value = Number(line?.first)
    if (Number.isInteger(value) && value > 0) out.push(value)
  }
  return out
}

/**
 * Keep whole-note break indices that can start a line on a document of
 * `noteCount` notes: within `1..noteCount-1`, sorted and de-duplicated.
 * @param {unknown} breaks
 * @param {number} noteCount
 * @returns {number[]}
 */
export function normalizeBreaks(breaks, noteCount) {
  const unique = new Set()
  if (Array.isArray(breaks)) {
    for (const raw of breaks) {
      const value = Number(raw)
      if (Number.isInteger(value) && value > 0 && value < noteCount) unique.add(value)
    }
  }
  return [...unique].sort((a, b) => a - b)
}

/**
 * Wall-clock duration of a stored document, rounded like `durationSeconds`.
 *
 * @param {import('@yungui/omni-score').StudioDoc} doc
 * @returns {number} Seconds to one decimal.
 */
export function scoreDurationSeconds(doc) {
  const ppq = positive(doc?.ticksPerBeat, DOC_TICKS_PER_BEAT)
  const tempo = positive(doc?.tempo, 120)
  const endTick = docNotes(doc).reduce((max, note) => Math.max(max, note.start + note.length), 0)
  return Math.round(tickToSec(endTick, tempo, ppq) * 10) / 10
}

/**
 * Normalize a song record in place for library storage version 8: require a
 * StudioDoc v2 in `score`, derive `scorePath` from the song id, drop legacy
 * persisted `notes`/`bpm`/`lines`/`phrases` fields and sync manifest caches
 * (`noteCount`, `breaks`, `durationSec`, `formatVersion`).
 *
 * This never converts a legacy v1–v7 manifest record by itself; startup
 * migration does that before the record reaches a hydrated reader.
 *
 * @template {object} T
 * @param {T} song
 * @returns {T}
 */
export function ensureSongDocument(song) {
  const notesProp = ownData(song, 'notes')
  const bpmProp = ownData(song, 'bpm')
  const linesProp = ownData(song, 'lines')
  const language = normalizeLanguage(song.language)
  song.language = language === '' ? DEFAULT_LANGUAGE : language

  if (song.score === undefined || song.score === null) {
    if (notesProp.present && Array.isArray(notesProp.value)) {
      // Internal callers may hand over plain beat notes; build a fresh doc.
      song.score = createScoreDoc({
        name: song.title ?? 'Untitled',
        tempo: bpmProp.present ? bpmProp.value : 120,
        notes: notesProp.value,
        language: song.language,
      })
    } else {
      throw new Error(`song ${JSON.stringify(song.id ?? '(unknown)')} is missing its score document`)
    }
  }

  const title = typeof song.title === 'string' && song.title !== '' ? song.title : 'Untitled'
  const normalized = normalizeScoreDoc(song.score, {
    name: title,
    tempo: song.score.tempo ?? (bpmProp.present ? bpmProp.value : undefined),
    language: song.language,
  })
  song.score = normalized

  if (notesProp.present) delete song.notes
  if (bpmProp.present) delete song.bpm
  if (linesProp.present) delete song.lines
  if (Object.hasOwn(song, 'phrases')) delete song.phrases

  if (typeof song.intro !== 'string') song.intro = ''
  if (!Array.isArray(song.annotations)) song.annotations = []
  if (typeof song.createdAt !== 'string') song.createdAt = song.ingest?.createdAt ?? new Date(0).toISOString()
  if (typeof song.updatedAt !== 'string') song.updatedAt = song.createdAt
  if (song.manual === undefined || song.manual === null) song.manual = {}

  const noteCount = docNotes(normalized).length
  const rawBreaks = Array.isArray(song.breaks)
    ? song.breaks
    : (linesProp.present ? breaksOfLines(linesProp.value) : [])
  song.scorePath = songScoreRelativePath(song.id)
  song.formatVersion = STORAGE_VERSION
  song.noteCount = noteCount
  song.breaks = normalizeBreaks(rawBreaks, noteCount)
  song.durationSec = scoreDurationSeconds(normalized)
  return song
}

/**
 * Attach the read-only `lines`, `notes` and `bpm` projections.
 *
 * `lines` replaces any data property named `lines` so a stale materialized
 * copy can never shadow the projection; `breaks` stays the only stored line
 * truth.
 *
 * @template {object} T
 * @param {T} song
 * @returns {T}
 */
export function hydrateSong(song) {
  if (song === null || typeof song !== 'object') return song
  if (Object.getOwnPropertyDescriptor(song, 'notes') === undefined) {
    Object.defineProperty(song, 'notes', {
      enumerable: false,
      configurable: true,
      get() {
        return beatNotesOfDoc(song.score)
      },
    })
  }
  if (Object.getOwnPropertyDescriptor(song, 'bpm') === undefined) {
    Object.defineProperty(song, 'bpm', {
      enumerable: false,
      configurable: true,
      get() {
        return positive(song.score?.tempo, 120)
      },
    })
  }
  const linesDescriptor = Object.getOwnPropertyDescriptor(song, 'lines')
  if (linesDescriptor === undefined || !('get' in linesDescriptor)) {
    if (linesDescriptor !== undefined) delete song.lines
    Object.defineProperty(song, 'lines', {
      enumerable: true,
      configurable: true,
      get() {
        const notes = beatNotesOfDoc(song.score)
        const raw = Array.isArray(song.breaks) ? song.breaks : []
        return buildLines(notes, normalizeBreaks(raw, notes.length))
      },
      set(lines) {
        const noteCount = docNotes(song.score).length
        song.breaks = normalizeBreaks(breaksOfLines(lines), noteCount)
      },
    })
  }
  return song
}

/**
 * The line summaries for a record, derived even when a caller holds a plain
 * spread copy that no longer carries the accessor.
 * @param {any} song
 * @returns {object[]}
 */
export function linesOfSong(song) {
  const notes = beatNotesOfDoc(song.score)
  const raw = Array.isArray(song.breaks) ? song.breaks : []
  return buildLines(notes, normalizeBreaks(raw, notes.length))
}

/**
 * A record that can be serialized to disk: canonical manifest fields only, no
 * derived `lines`/`notes`/`bpm`, no inline `score` (it lives in `scorePath`).
 *
 * @param {object} song
 * @returns {object}
 */
export function persistedSong(song) {
  const copy = { ...song }
  delete copy.notes
  delete copy.bpm
  delete copy.lines
  delete copy.phrases
  delete copy.score
  if (copy.source !== null && typeof copy.source === 'object' && 'sha256' in copy.source) {
    const { sha256: _dropped, ...origin } = copy.source
    copy.source = origin
  }
  const hasScore = song.score !== null && typeof song.score === 'object'
  if (hasScore || Number.isInteger(song.noteCount)) {
    copy.noteCount = hasScore ? docNotes(song.score).length : song.noteCount
    copy.breaks = normalizeBreaks(
      Array.isArray(song.breaks) ? song.breaks : breaksOfLines(song.lines),
      copy.noteCount,
    )
  } else {
    // Manifest record without a note count: keep positive stored breaks
    // instead of filtering every entry out against an unknown count.
    copy.noteCount = 0
    copy.breaks = Array.isArray(song.breaks)
      ? [...new Set(song.breaks.map(Number).filter((value) => Number.isInteger(value) && value > 0))].sort((a, b) => a - b)
      : normalizeBreaks(breaksOfLines(song.lines), 0)
  }
  copy.scorePath = typeof song.scorePath === 'string' && song.scorePath !== ''
    ? song.scorePath
    : (typeof song.id === 'string' && song.id !== '' ? songScoreRelativePath(song.id) : undefined)
  if (copy.scorePath === undefined) delete copy.scorePath
  copy.formatVersion = STORAGE_VERSION
  if (hasScore) copy.durationSec = scoreDurationSeconds(song.score)
  return copy
}

/**
 * A plain JSON-safe song document for API responses: canonical manifest fields
 * and host metadata, plus the derived `lines`, `notes` and `bpm` projections
 * the panel and existing clients read.
 *
 * @param {object} song
 * @returns {object}
 */
export function songView(song) {
  return {
    ...persistedSong(song),
    ...(song.score !== undefined ? { score: song.score } : {}),
    bpm: positive(song.score?.tempo ?? song.bpm, 120),
    notes: beatNotesOfDoc(song.score),
    lines: linesOfSong(song),
  }
}
