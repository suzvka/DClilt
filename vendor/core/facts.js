/**
 * Note-level measurements shared by importers.
 *
 * These are measurements, never judgements: a caller decides what to do with
 * them. Keeping them here means every future importer reports the same columns.
 *
 * @module svs/core/facts
 */

import { pitchName } from './midi.js'

/**
 * Fraction of the sounding time during which exactly one note sounds.
 *
 * Silence is excluded on purpose: a melody with rests is still a single line,
 * and counting rests as "not monophonic" would rank it below a busy pad.
 *
 * @param {{ start: number, end: number }[]} notes Tick-based notes.
 * @returns {number} 0-1.
 */
export function monophonicRatio(notes) {
  /** @type {{ tick: number, delta: number }[]} */
  const edges = []
  for (const note of notes) {
    edges.push({ tick: note.start, delta: 1 })
    edges.push({ tick: note.end, delta: -1 })
  }
  edges.sort((a, b) => a.tick - b.tick || a.delta - b.delta)
  let active = 0
  let cursor = 0
  let mono = 0
  let total = 0
  for (const edge of edges) {
    const span = edge.tick - cursor
    if (span > 0 && active > 0) {
      total += span
      if (active === 1) mono += span
    }
    active += edge.delta
    cursor = edge.tick
  }
  return total === 0 ? 0 : mono / total
}

/**
 * Share of note onsets that belong to a simultaneous chord.
 *
 * Time-based {@link monophonicRatio} drops whenever notes merely overlap
 * (legato), while this counts onset groups: a line where notes start together
 * is chordal even if half of it is single notes.
 *
 * @param {{ start: number }[]} notes Tick-based notes sorted by start.
 * @param {number} ppq Ticks per quarter note.
 * @returns {number} 0-1.
 */
export function onsetChordShare(notes, ppq) {
  if (notes.length === 0) return 0
  const tolerance = Math.max(1, ppq / 16)
  let groups = 0
  let chordGroups = 0
  let groupStart = 0
  let groupSize = 0
  const flush = () => {
    if (groupSize === 0) return
    groups++
    if (groupSize > 1) chordGroups++
  }
  for (const note of notes) {
    if (groupSize > 0 && note.start - groupStart > tolerance) {
      flush()
      groupSize = 0
    }
    if (groupSize === 0) groupStart = note.start
    groupSize++
  }
  flush()
  return groups === 0 ? 0 : chordGroups / groups
}

/**
 * Largest number of notes sounding at the same tick.
 * @param {{ start: number, end: number }[]} notes Tick-based notes.
 * @returns {number}
 */
export function peakPolyphony(notes) {
  /** @type {{ tick: number, delta: number }[]} */
  const edges = []
  for (const note of notes) {
    edges.push({ tick: note.start, delta: 1 })
    edges.push({ tick: note.end, delta: -1 })
  }
  // Ends sort before starts at the same tick, so back-to-back notes do not overlap.
  edges.sort((a, b) => a.tick - b.tick || a.delta - b.delta)
  let active = 0
  let peak = 0
  for (const edge of edges) {
    active += edge.delta
    if (active > peak) peak = active
  }
  return peak
}

/**
 * Longest silence between consecutive notes.
 * @param {{ start: number, end: number }[]} notes Tick-based notes sorted by start.
 * @param {number} ppq Ticks per quarter note.
 * @returns {number} Beats, rounded to two decimals.
 */
export function longestGapBeats(notes, ppq) {
  if (notes.length < 2) return 0
  let cursor = notes[0].end
  let longest = 0
  for (let index = 1; index < notes.length; index++) {
    const note = notes[index]
    if (note.start > cursor) longest = Math.max(longest, note.start - cursor)
    if (note.end > cursor) cursor = note.end
  }
  return Math.round((longest / ppq) * 100) / 100
}

/**
 * Measure one tick-based note list against its file's tick resolution.
 *
 * @param {{ start: number, end: number, pitch: number }[]} notes
 * @param {number} ppq Ticks per quarter note.
 * @returns {{ low: string, high: string, lowMidi: number, highMidi: number, semitones: number, medianPitch: string, monophonicRatio: number, chordShare: number, maxPolyphony: number, density: number, meanBeats: number, longestGapBeats: number, startBeat: number, endBeat: number }} Facts.
 */
export function measure(notes, ppq) {
  let low = 127
  let high = 0
  let sumDuration = 0
  for (const note of notes) {
    low = Math.min(low, note.pitch)
    high = Math.max(high, note.pitch)
    sumDuration += note.end - note.start
  }
  const first = notes[0].start
  const last = notes.reduce((max, note) => Math.max(max, note.end), 0)
  const span = Math.max(1, last - first)
  const pitches = notes.map((note) => note.pitch).sort((a, b) => a - b)
  const middle = pitches.length >> 1
  const median = pitches.length % 2 === 1 ? pitches[middle] : (pitches[middle - 1] + pitches[middle]) / 2
  return {
    low: pitchName(low),
    high: pitchName(high),
    lowMidi: low,
    highMidi: high,
    semitones: high - low,
    medianPitch: pitchName(Math.round(median)),
    monophonicRatio: Math.round(monophonicRatio(notes) * 100) / 100,
    chordShare: Math.round(onsetChordShare(notes, ppq) * 100) / 100,
    maxPolyphony: peakPolyphony(notes),
    density: Math.round((notes.length / (span / ppq)) * 100) / 100,
    meanBeats: Math.round((sumDuration / notes.length / ppq) * 100) / 100,
    longestGapBeats: longestGapBeats(notes, ppq),
    startBeat: Math.round((first / ppq) * 100) / 100,
    endBeat: Math.round((last / ppq) * 100) / 100,
  }
}