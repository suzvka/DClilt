/**
 * Canonical score document layer.
 *
 * A stored song keeps its musical content in a neutral `ScoreDoc` from
 * `@yungui/omni-score` (tick positions, per-note lyric/pinyin/groupId/phonemes)
 * instead of an importer-shaped beat note list. Everything else on the record
 * — title, intro, lines, annotations, variants, source, voice, segmentation —
 * stays DClilt host metadata.
 *
 * The rest of the core (compile, timeline, CLI text, panel API) still talks in
 * beat notes: `hydrateSong()` installs non-enumerable `notes` and `bpm`
 * accessors on an in-memory record, so those readers keep working without the
 * legacy fields reaching `library.json`.
 *
 * @module svs/core/document
 */

import { emptyDoc, noteId, tickToSec } from '@yungui/omni-score'
import { pitchName } from './midi.js'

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
    return {
      id,
      start: Math.max(0, Math.round(Number(note.start ?? 0) * ppq)),
      length: Math.max(1, Math.round(Number(note.dur ?? 0) * ppq)),
      midi: Math.round(Number(note.midi ?? 0)),
      lyric: typeof note.syllable === 'string' ? note.syllable : '',
      pinyin: '',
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
    return beat
  })
}

/**
 * Rebuild an existing document from a replaced beat-note view, preserving each
 * note's id (and pinyin/groupId/phoneme plan) by position where possible.
 *
 * @param {import('@yungui/omni-score').ScoreDoc} source
 * @param {object[]} notes
 * @returns {import('@yungui/omni-score').ScoreDoc}
 */
export function docOfBeatNotes(source, notes) {
  const base = source?.version === 1 ? source : createScoreDoc()
  const ppq = positive(base.ticksPerBeat, DOC_TICKS_PER_BEAT)
  const previous = Array.isArray(base.notes) ? base.notes : []
  const used = new Set(previous.map((note) => note.id))
  const freshId = () => {
    let id = noteId()
    while (used.has(id)) id = noteId()
    used.add(id)
    return id
  }
  const docNotes = notes.map((note, index) => {
    const prev = previous[index]
    const id = prev?.id ?? freshId()
    const lyric = typeof note.syllable === 'string' ? note.syllable : ''
    const rebuilt = {
      id,
      start: Math.max(0, Math.round(Number(note.start ?? 0) * ppq)),
      length: Math.max(1, Math.round(Number(note.dur ?? 0) * ppq)),
      midi: Math.round(Number(note.midi ?? 0)),
      lyric,
      pinyin: prev?.pinyin ?? '',
      groupId: prev?.groupId ?? id,
    }
    if (prev?.phonemes !== undefined && prev.lyric === lyric) rebuilt.phonemes = prev.phonemes
    return rebuilt
  })
  return { ...base, notes: docNotes }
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
 * Normalize a song record in place for version 5 storage: make sure it has a
 * well-formed `score`, drop legacy persisted `notes`/`bpm`, and sync the
 * derived fields.
 *
 * @template {object} T
 * @param {T} song
 * @returns {T}
 */
export function ensureSongDocument(song) {
  const notesDescriptor = Object.getOwnPropertyDescriptor(song, 'notes')
  const bpmDescriptor = Object.getOwnPropertyDescriptor(song, 'bpm')
  if (song.score === undefined || song.score === null) {
    const tempo = bpmDescriptor !== undefined && 'value' in bpmDescriptor ? song.bpm : 120
    const notes = notesDescriptor !== undefined && 'value' in notesDescriptor ? song.notes : []
    song.score = createScoreDoc({ name: song.title ?? 'Untitled', tempo, notes: Array.isArray(notes) ? notes : [] })
  }
  if (notesDescriptor !== undefined && 'value' in notesDescriptor) delete song.notes
  if (bpmDescriptor !== undefined && 'value' in bpmDescriptor) delete song.bpm

  const current = song.score ?? {}
  const ppq = positive(current.ticksPerBeat, DOC_TICKS_PER_BEAT)
  const tempo = positive(current.tempo, 120)
  const title = typeof song.title === 'string' && song.title !== '' ? song.title : (current.name || 'Untitled')
  const notes = (Array.isArray(current.notes) ? current.notes : []).map((note, index) => {
    const id = typeof note.id === 'string' && note.id !== '' ? note.id : `n${index + 1}`
    return {
      ...note,
      id,
      start: Math.max(0, Math.round(Number(note.start ?? 0))),
      length: Math.max(1, Math.round(Number(note.length ?? 0))),
      midi: Math.round(Number(note.midi ?? 0)),
      lyric: typeof note.lyric === 'string' ? note.lyric : '',
      pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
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
  song.durationSec = scoreDurationSeconds(song.score)
  return song
}

/**
 * Attach the compatibility `notes`/`bpm` views without persisting them.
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
      set(notes) {
        song.score = docOfBeatNotes(song.score, notes)
      },
    })
  }
  if (Object.getOwnPropertyDescriptor(song, 'bpm') === undefined) {
    Object.defineProperty(song, 'bpm', {
      enumerable: false,
      configurable: true,
      get() {
        return song.score.tempo
      },
      set(tempo) {
        song.score = { ...song.score, tempo: positive(tempo, 120) }
      },
    })
  }
  return song
}

/**
 * A record that can be serialized to disk: canonical fields only, no legacy
 * `notes`/`bpm` duplicates.
 *
 * @param {object} song
 * @returns {object}
 */
export function persistedSong(song) {
  const copy = { ...song }
  delete copy.notes
  delete copy.bpm
  return copy
}

/**
 * A plain JSON-safe song document for API responses: canonical `score` plus
 * the beat-note and bpm views the panel and existing clients read.
 *
 * @param {object} song
 * @returns {object}
 */
export function songView(song) {
  return {
    ...persistedSong(song),
    bpm: song.score.tempo,
    notes: beatNotesOfDoc(song.score),
  }
}
