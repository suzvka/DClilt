/**
 * Standard MIDI File export for a stored song.
 *
 * The inverse of the MIDI importer's front half: the stored `score` is already
 * tick-based, so export is a pure projection — no synth, no network. Title,
 * tempo and every note's pitch, timing and lyric are written; the bytes parse
 * back through `parseMidi` with the same notes and syllables.
 *
 * @module svs/core/export/midi-exporter
 */

import { DOC_TICKS_PER_BEAT } from '../document.js'
import { writeMidi } from '../midi.js'

/**
 * @param {object} song A stored library record (hydrated or plain).
 * @returns {Uint8Array} Standard MIDI File bytes.
 */
export function songMidi(song) {
  const score = song?.score ?? {}
  const rawTitle = typeof song?.title === 'string' && song.title.trim() !== '' ? song.title : score.name
  const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : 'Untitled'
  const ppq = Number.isInteger(score.ticksPerBeat) && score.ticksPerBeat > 0 ? score.ticksPerBeat : DOC_TICKS_PER_BEAT
  const tempo = Number(score.tempo) > 0 ? Number(score.tempo) : 120
  const notes = (Array.isArray(score.notes) ? score.notes : []).map((note) => ({
    midi: note.midi,
    start: note.start,
    length: note.length,
    lyric: typeof note.lyric === 'string' ? note.lyric : '',
  }))
  return writeMidi({ title, tempo, ppq, notes })
}

/**
 * Suggested download file name for a song title, safe on every desktop OS.
 * @param {string} title
 * @returns {string}
 */
export function midiFileName(title) {
  const base = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  return `${(base || 'song').slice(0, 80)}.mid`
}
