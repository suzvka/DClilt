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
    apply({ notes, range, op, language }) {
      const text = String(op.text ?? '')
      if (text.trim() === '') throw new Error('setLyrics: "text" must not be empty')
      const effectiveLanguage = normalizeLanguage(notes[range.first]?.language)
        || normalizeLanguage(language)
        || 'zh'
      const syllables = splitSyllables(text, effectiveLanguage)
      const count = range.last - range.first + 1
      if (syllables.length !== count) {
        throw new Error(`setLyrics: expected ${count} syllable(s) for ${count} note(s), got ${syllables.length}`)
      }
      const next = notes.map((note) => ({ ...note }))
      for (let i = range.first; i <= range.last; i++) {
        const syllable = syllables[i - range.first]
        const patch = { syllable }
        if (next[i].syllable !== syllable) patch.pinyin = ''
        next[i] = { ...next[i], ...patch }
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
        if (source === undefined) {
          next.syllable = defaultLyricFor(anchorLanguage || 'zh')
          next.pinyin = ''
        }
        replacement.push(next)
        cursor = round6(cursor + event.beats)
      }

      const delta = round6(cursor - (notes[last].start + notes[last].dur))
      const tail = notes.slice(last + 1).map((note) => ({ ...note, start: round6(Math.max(0, note.start + delta)) }))
      return [...notes.slice(0, first), ...replacement, ...tail]
    },
  },
  {
    kind: 'patchNotes',
    summary: 'Change only pitches at positions within the range ("4:F4 9:G4", 1-based inside range); keeps timing, rests and melisma untouched.',
    fields: ['range', 'changes'],
    apply({ notes, range, op }) {
      const text = typeof op.changes === 'string' ? op.changes.trim() : ''
      if (text === '') throw new Error('patchNotes: "changes" must be like "4:F4 9:G4" (1-based position within range : pitch)')
      const count = range.last - range.first + 1
      const next = notes.map((note) => ({ ...note }))
      const seen = new Set()
      for (const part of text.split(/[\s,，;；]+/).filter(Boolean)) {
        const match = /^(\d+):([^\s:]+)$/.exec(part)
        if (match === null) throw new Error(`patchNotes: invalid item ${JSON.stringify(part)}; expected "位置:音高" like "4:F4"`)
        const pos = Number(match[1])
        if (!Number.isInteger(pos) || pos < 1 || pos > count) throw new Error(`patchNotes: position ${pos} is outside the range (1..${count})`)
        if (seen.has(pos)) throw new Error(`patchNotes: position ${pos} given twice`)
        seen.add(pos)
        const events = parseNoteTokens(`${match[2]}:1`, 'patchNotes')
        if (events.length !== 1 || events[0].kind !== 'note') {
          throw new Error(`patchNotes: ${JSON.stringify(match[2])} is not a pitch (to change rests or rhythm, use setNotes on one line)`)
        }
        const index = range.first + pos - 1
        const midi = events[0].midi
        next[index] = { ...next[index], midi, pitch: pitchName(midi) }
      }
      return next
    },
  },
  {
    kind: 'setText',
    summary: 'Replace the lyric text of a range (zh: characters; other languages: whitespace-separated tokens); no "-" in input, melisma continuations stay "-" automatically.',
    fields: ['range', 'text'],
    apply({ notes, range, op, language }) {
      const text = typeof op.text === 'string' ? op.text.trim() : ''
      if (text === '') throw new Error('setText: "text" must be a non-empty string of characters/tokens (without "-")')
      if (text.includes('-')) throw new Error('setText: write only the characters/tokens without "-" — melisma positions are filled automatically')
      const effectiveLanguage = normalizeLanguage(notes[range.first]?.language)
        || normalizeLanguage(language)
        || 'zh'
      const chars = splitSyllables(text, effectiveLanguage)
      const first = range.first
      const count = range.last - range.first + 1
      const slots = []
      for (let i = 0; i < count; i++) if (notes[first + i].syllable !== '-') slots.push(first + i)
      if (chars.length !== slots.length) {
        throw new Error(`setText: range has ${slots.length} slot(s) plus ${count - slots.length} melisma note(s) (auto-kept as "-"), but "text" has ${chars.length} token(s); give exactly ${slots.length} token(s)`)
      }
      const next = notes.map((note) => ({ ...note }))
      slots.forEach((noteIndex, k) => {
        next[noteIndex] = { ...next[noteIndex], syllable: chars[k], pinyin: '' }
      })
      return next
    },
  },
]