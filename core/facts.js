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
 * Measure one tick-based note list against its file's tick resolution.
 *
 * @param {{ start: number, end: number, pitch: number }[]} notes
 * @param {number} ppq Ticks per quarter note.
 * @returns {{ low: string, high: string, semitones: number, monophonicRatio: number, density: number, meanBeats: number, startBeat: number }} Facts.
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
  return {
    low: pitchName(low),
    high: pitchName(high),
    semitones: high - low,
    monophonicRatio: Math.round(monophonicRatio(notes) * 100) / 100,
    density: Math.round((notes.length / (span / ppq)) * 100) / 100,
    meanBeats: Math.round((sumDuration / notes.length / ppq) * 100) / 100,
    startBeat: Math.round((first / ppq) * 100) / 100,
  }
}