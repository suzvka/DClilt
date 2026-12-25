/**
 * Canonical score document layer.
 *
 * A stored song keeps its musical content in a neutral `ScoreDoc` from
 * `@yungui/omni-score` (tick positions, per-note lyric/pinyin/groupId/phonemes)
 * and its line breaks as a plain list of note indices (`breaks`, 0-based).
 * Everything else on the record — title, intro, annotations, variants, source,
 * voice, segmentation — stays DClilt host metadata.
 *
 * Every other representation is a read-only projection computed here:
 *
 * - `lines` rebuilds the line summaries from `score` + `breaks` on access;
 * - `notes` projects beat positions from `score`;
 * - `bpm` reads `score.tempo`;
 *
 * so none of them is persisted or can go stale when the document changes.
 * `persistedSong()` and `songView()` are the two explicit output shapes: the
 * on-disk record (no derived fields) and the API view (derived fields added).
 *
 * @module svs/core/document
 */

import { emptyDoc, noteId, tickToSec } from '@yungui/omni-score'
import { pitchName } from './midi.js'
import { buildLines } from './lines.js'
import { DEFAULT_LANGUAGE, normalizeLanguage } from './languages.js'

/**
 * Ticks per quarter used for stored documents. The importer stores beat
 * positions to three decimals, so 1000 ticks per beat round-trips exactly.
 */
export const DOC_TICKS_PER_BEAT = 1000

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
 * missing property. Used to tell a raw/legacy record from a hydrated one.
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

/**
 * Build a ScoreDoc from legacy beat notes (importer output, tests, old records).
 *
 * @param {{ name?: string, tempo?: number, ticksPerBeat?: number, notes?: object[] }} [input]
 * @returns {import('@yungui/omni-score').ScoreDoc}
 */
export function createScoreDoc({ name = 'Untitled', tempo = 120, ticksPerBeat = DOC_TICKS_PER_BEAT, notes = [] } = {}) {
  const ppq = positive(ticksPerBeat, DOC_TICKS_PER_BEAT)
  const bpm = positive(tempo, 120)
  let serial = 0
  const docNotes = notes.map((note) => {
    serial += 1
    const id = `n${serial}`
    const language = normalizeLanguage(note.language)
    return {
      id,
      start: Math.max(0, Math.round(Number(note.start ?? 0) * ppq)),
      length: Math.max(1, Math.round(Number(note.dur ?? 0) * ppq)),
      midi: Math.round(Number(note.midi ?? 0)),
      lyric: typeof note.syllable === 'string' ? note.syllable : '',
      pinyin: '',
      ...(language === '' ? {} : { language }),
      groupId: id,
    }
  })
  return { ...emptyDoc(name), tempo: bpm, ticksPerBeat: ppq, notes: docNotes }
}

/**
 * Project one stored document into the beat-note view used by the compile and
 * compatibility surfaces. Order and values match the old `song.notes` list.
 *
 * @param {import('@yungui/omni-score').ScoreDoc} doc
 * @returns {import('./contracts.js').SongNote[]}
 */
export function beatNotesOfDoc(doc) {
  const ppq = positive(doc?.ticksPerBeat, DOC_TICKS_PER_BEAT)
  return (doc?.notes ?? []).map((note) => {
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
 * @param {import('@yungui/omni-score').ScoreDoc} doc
 * @returns {number} Seconds to one decimal.
 */
export function scoreDurationSeconds(doc) {
  const ppq = positive(doc?.ticksPerBeat, DOC_TICKS_PER_BEAT)
  const tempo = positive(doc?.tempo, 120)
  const endTick = (doc?.notes ?? []).reduce((max, note) => Math.max(max, note.start + note.length), 0)
  return Math.round(tickToSec(endTick, tempo, ppq) * 10) / 10
}

/**
 * Normalize a song record in place for version 6 storage: make sure it has a
 * well-formed `score` and `breaks`, drop legacy persisted `notes`/`bpm`/`lines`
 * fields, and sync the derived duration.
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
    song.score = createScoreDoc({
      name: song.title ?? 'Untitled',
      tempo: bpmProp.present ? bpmProp.value : 120,
      notes: notesProp.present && Array.isArray(notesProp.value) ? notesProp.value : [],
    })
  }
  if (notesProp.present) delete song.notes
  if (bpmProp.present) delete song.bpm

  const current = song.score ?? {}
  const ppq = positive(current.ticksPerBeat, DOC_TICKS_PER_BEAT)
  const tempo = positive(current.tempo, 120)
  const title = typeof song.title === 'string' && song.title !== '' ? song.title : (current.name || 'Untitled')
  const notes = (Array.isArray(current.notes) ? current.notes : []).map((note, index) => {
    const id = typeof note.id === 'string' && note.id !== '' ? note.id : `n${index + 1}`
    const { language: noteLanguage, ...rest } = note
    const normalizedLanguage = normalizeLanguage(noteLanguage)
    return {
      ...rest,
      id,
      start: Math.max(0, Math.round(Number(note.start ?? 0))),
      length: Math.max(1, Math.round(Number(note.length ?? 0))),
      midi: Math.round(Number(note.midi ?? 0)),
      lyric: typeof note.lyric === 'string' ? note.lyric : '',
      pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
      ...(normalizedLanguage === '' ? {} : { language: normalizedLanguage }),
      groupId: typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : id,
    }
  })
  song.score = {
    version: 1,
    name: title,
    tempo,
    ticksPerBeat: ppq,
    notes,
  }
  const rawBreaks = Array.isArray(song.breaks)
    ? song.breaks
    : (linesProp.present ? breaksOfLines(linesProp.value) : [])
  song.breaks = normalizeBreaks(rawBreaks, notes.length)
  if (linesProp.present) delete song.lines
  song.durationSec = scoreDurationSeconds(song.score)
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
        const noteCount = (song.score?.notes ?? []).length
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
 * A record that can be serialized to disk: canonical fields only, no derived
 * `lines`/`notes`/`bpm`, and line truth as `breaks`.
 *
 * @param {object} song
 * @returns {object}
 */
export function persistedSong(song) {
  const copy = { ...song }
  delete copy.notes
  delete copy.bpm
  delete copy.lines
  const noteCount = (song.score?.notes ?? []).length
  copy.breaks = Array.isArray(song.breaks)
    ? normalizeBreaks(song.breaks, noteCount)
    : normalizeBreaks(breaksOfLines(song.lines), noteCount)
  return copy
}

/**
 * A plain JSON-safe song document for API responses: canonical `score` and
 * host metadata, plus the derived `lines`, `notes` and `bpm` projections the
 * panel and existing clients read.
 *
 * @param {object} song
 * @returns {object}
 */
export function songView(song) {
  return {
    ...persistedSong(song),
    bpm: positive(song.score?.tempo, 120),
    notes: beatNotesOfDoc(song.score),
    lines: linesOfSong(song),
  }
}
