/**
 * Built-in edit operations.
 *
 * Each one is an ordinary object satisfying {@link import('./contracts.js').EditOperation}:
 * it validates its own parameters, throws a message the model can act on, and
 * returns a new note array. Registering another operation elsewhere (a plugin
 * calling `ctx.svs.registerOperation(...)`) makes it available to `svs edit`
 * with no change here.
 *
 * @module svs/core/ops
 */

import { splitSyllables } from './score.js'
import { parseNoteTokens } from './compose.js'
import { defaultLyricFor, normalizeLanguage } from './languages.js'
import { pitchName } from './midi.js'

/** @param {number} value @returns {number} */
function round6(value) {
  return Math.round(value * 1_000_000) / 1_000_000
}

/** Largest transposition accepted from the model. */
const MAX_TRANSPOSE = 24
/** Largest timing nudge accepted from the model, in beats. */
const MAX_SHIFT = 64

/**
 * @param {object} op
 * @param {string} field
 * @param {number} limit
 * @param {string} kind
 * @returns {number}
 */
function finiteNumber(op, field, limit, kind) {
  const value = Number(op[field])
  if (!Number.isFinite(value) || Math.abs(value) > limit) {
    throw new Error(`${kind}: "${field}" must be a number within ±${limit}`)
  }
  return value
}

/** @type {import('./contracts.js').EditOperation[]} */
export const builtinOperations = [
  {
    kind: 'transpose',
    summary: 'Move a range by semitones (negative lowers).',
    fields: ['range', 'semitones'],
    apply({ notes, range, op }) {
      const semitones = finiteNumber(op, 'semitones', MAX_TRANSPOSE, 'transpose')
      if (!Number.isInteger(semitones)) throw new Error('transpose: "semitones" must be a whole number')
      const next = notes.map((note) => ({ ...note }))
      for (let i = range.first; i <= range.last; i++) {
        const midi = next[i].midi + semitones
        next[i] = { ...next[i], midi, pitch: pitchName(midi) }
      }
      return next
    },
  },
  {
    kind: 'shift',
    summary: 'Move a range earlier or later in beats (negative is earlier).',
    fields: ['range', 'beats'],
    apply({ notes, range, op }) {
      const beats = finiteNumber(op, 'beats', MAX_SHIFT, 'shift')
      const next = notes.map((note) => ({ ...note }))
      for (let i = range.first; i <= range.last; i++) {
        next[i] = { ...next[i], start: Math.max(0, Math.round((next[i].start + beats) * 1000) / 1000) }
      }
      return next.sort((a, b) => a.start - b.start || a.midi - b.midi)
    },
  },
  {
    kind: 'drop',
    summary: 'Delete the notes in a range; later ranges renumber accordingly.',
    fields: ['range'],
    apply({ notes, range }) {
      return notes.filter((_note, index) => index < range.first || index > range.last)
    },
  },
  {
    kind: 'setLyrics',
    summary: 'Replace the syllables of a range; requires exactly one syllable per note.',
    fields: ['range', 'text'],
    apply({ notes, range, op }) {
      const text = String(op.text ?? '')
      if (text.trim() === '') throw new Error('setLyrics: "text" must not be empty')
      const syllables = splitSyllables(text)
      const count = range.last - range.first + 1
      if (syllables.length !== count) {
        throw new Error(`setLyrics: expected ${count} syllable(s) for ${count} note(s), got ${syllables.length}`)
      }
      const next = notes.map((note) => ({ ...note }))
      for (let i = range.first; i <= range.last; i++) {
        next[i] = { ...next[i], syllable: syllables[i - range.first] }
      }
      return next
    },
  },
  {
    kind: 'setNotes',
    summary: 'Replace a range with "pitch:beats" tokens (R:beats for rests); keeps syllables by position and shifts later notes so nothing overlaps.',
    fields: ['range', 'notes'],
    apply({ notes, range, op }) {
      const text = typeof op.notes === 'string' ? op.notes.trim() : ''
      if (text === '') throw new Error('setNotes: "notes" must be a non-empty "pitch:beats" string like "C4:1 D4:0.5 R:0.5 E4:1"')
      const events = parseNoteTokens(text, 'setNotes')
      if (!events.some((event) => event.kind === 'note')) {
        throw new Error('setNotes: the replacement must contain at least one note (R is silence only)')
      }

      const first = range.first
      const last = range.last
      const anchor = notes[first]
      const anchorLanguage = normalizeLanguage(anchor.language)
      let cursor = anchor.start
      /** @type {import('./contracts.js').SongNote[]} */
      const replacement = []
      for (const event of events) {
        if (event.kind === 'rest') {
          cursor = round6(cursor + event.beats)
          continue
        }
        const offset = first + replacement.length
        const source = offset <= last ? notes[offset] : undefined
        // Spread copies `syllable`, `language` and `carryLines`'s line tag.
        const next = {
          ...(source ?? anchor),
          midi: event.midi,
          pitch: pitchName(event.midi),
          start: cursor,
          dur: round6(event.beats),
        }
        if (source === undefined) next.syllable = defaultLyricFor(anchorLanguage || 'zh')
        replacement.push(next)
        cursor = round6(cursor + event.beats)
      }

      const delta = round6(cursor - (notes[last].start + notes[last].dur))
      const tail = notes.slice(last + 1).map((note) => ({ ...note, start: round6(Math.max(0, note.start + delta)) }))
      return [...notes.slice(0, first), ...replacement, ...tail]
    },
  },
]