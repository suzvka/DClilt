/**
 * Built-in edit operations.
 *
 * Each one is an ordinary object satisfying {@link import('./contracts.js').EditOperation}:
 * it validates its own parameters, throws a message the model can act on, and
 * returns a new note array. Registering another operation elsewhere (a plugin
 * calling `ctx.svs.registerOperation(...)`) makes it available to `svs_edit`
 * with no change here.
 *
 * @module svs/core/ops
 */

import { splitSyllables } from './score.js'
import { pitchName } from './midi.js'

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
]