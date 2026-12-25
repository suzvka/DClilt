/**
 * Line segmentation over beat-note lists.
 *
 * A song stores only its breaks (note indices that begin a line); the line
 * summaries (`first`, `last`, `start`, `beats`, `notes`, `low`, `high`,
 * `lyric`, `pitches`) are a projection built here from the canonical score.
 * Keeping the constructor in one module means "what the panel sees" and
 * "what the library stores" cannot diverge.
 *
 * @module svs/core/lines
 */

import { pitchName } from './midi.js'
import { normalizeLanguage } from './languages.js'

/**
 * Propose breaks at silence gaps: the default a human then confirms or moves.
 * @param {import('./contracts.js').SongNote[]} notes
 * @param {number} gapBeats Silence that starts a new line.
 * @returns {number[]} Note indices that begin a new line (ascending, never 0).
 */
export function breakPositionsAtGaps(notes, gapBeats) {
  /** @type {number[]} */
  const breaks = []
  for (let index = 1; index < notes.length; index++) {
    const previousEnd = notes[index - 1].start + notes[index - 1].dur
    if (notes[index].start - previousEnd >= gapBeats) breaks.push(index)
  }
  return breaks
}

/**
 * Split a note list into lines at silence gaps.
 * @param {import('./contracts.js').SongNote[]} notes
 * @param {number} gapBeats Silence that starts a new line.
 * @returns {object[]} Lines with `[first, last]` note index bounds.
 */
export function segmentLines(notes, gapBeats) {
  return buildLines(notes, breakPositionsAtGaps(notes, gapBeats))
}

/**
 * Build lines from explicit break positions.
 *
 * This is the only constructor for stored lines: the panel edits a break set,
 * the importer may suggest one, and both end up here, so "what you see" and
 * "what is stored" cannot diverge.
 *
 * @param {import('./contracts.js').SongNote[]} notes
 * @param {number[]} breaks Note indices that begin a new line.
 * @returns {object[]}
 * @throws {Error} On a break that is out of range or repeated.
 */
export function buildLines(notes, breaks) {
  if (notes.length === 0) return []
  /** @type {number[]} */
  const starts = []
  let previous = -1
  for (const value of [...breaks].sort((a, b) => a - b)) {
    const breakAt = Number(value)
    if (!Number.isInteger(breakAt)) throw new Error(`line breaks must be whole note indices (got ${JSON.stringify(value)})`)
    if (breakAt <= 0 || breakAt >= notes.length) {
      throw new Error(`line break ${breakAt} is outside 1..${notes.length - 1}`)
    }
    if (breakAt === previous) continue
    starts.push(breakAt)
    previous = breakAt
  }
  const bounds = [0, ...starts, notes.length]
  /** @type {object[]} */
  const lines = []
  for (let index = 0; index + 1 < bounds.length; index++) {
    lines.push(makeLine(index + 1, notes, bounds[index], bounds[index + 1] - 1))
  }
  return lines
}

/**
 * The break positions a line list encodes.
 * @param {object[]} lines
 * @returns {number[]}
 */
export function breaksOf(lines) {
  return lines.slice(1).map((line) => line.first)
}

/**
 * @param {number} i 1-based line number.
 * @param {import('./contracts.js').SongNote[]} notes
 * @param {number} first
 * @param {number} last
 */
function makeLine(i, notes, first, last) {
  const slice = notes.slice(first, last + 1)
  const low = slice.reduce((min, note) => Math.min(min, note.midi), 127)
  const high = slice.reduce((max, note) => Math.max(max, note.midi), 0)
  const lineLang = slice.map((note) => normalizeLanguage(note.language)).find(Boolean) ?? ''
  const lyric = lineLang === '' || lineLang === 'zh'
    ? slice.map((note) => note.syllable ?? '').join('')
    : slice.filter((note) => (note.syllable ?? '') !== '-').map((note) => note.syllable ?? '').join(' ')
  return {
    i,
    first,
    last,
    start: slice[0].start,
    beats: round(slice[slice.length - 1].start + slice[slice.length - 1].dur - slice[0].start),
    notes: slice.length,
    low: pitchName(low),
    high: pitchName(high),
    lyric,
    pitches: slice.map((note) => note.midi),
  }
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 1000) / 1000
}
