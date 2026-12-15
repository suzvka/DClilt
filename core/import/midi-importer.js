/**
 * Standard MIDI File importer.
 *
 * Implements the {@link import('../contracts.js').ScoreImporter} contract:
 * `sniff` recognizes the header, `import` reports every (track, channel) line
 * with objective facts, and `materialize` turns one chosen line into singable
 * notes (beat grid, transposition, lyric attachment).
 *
 * Nothing here decides which line is "the melody" — that is the panel's one
 * human judgement.
 *
 * @module svs/core/import/midi-importer
 */

import { MidiParseError, parseMidi, pitchName, tempoAt } from '../midi.js'
import { measure } from '../facts.js'

/** Notes shorter than this are dropped: no singer can articulate them. */
const MIN_SUNG_BEATS = 1 / 64

/** @type {import('../contracts.js').ScoreImporter} */
export const midiImporter = {
  id: 'midi',
  label: 'Standard MIDI File',
  extensions: ['.mid', '.midi', '.kar'],

  /**
   * @param {Uint8Array} bytes
   * @returns {boolean}
   */
  sniff(bytes) {
    return bytes.byteLength >= 14
      && bytes[0] === 0x4d && bytes[1] === 0x54 && bytes[2] === 0x68 && bytes[3] === 0x64
  },

  /**
   * @param {Uint8Array} bytes
   * @param {{ name?: string }} [options]
   * @returns {import('../contracts.js').ImportedScore}
   */
  import(bytes, options = {}) {
    const file = readFile(bytes, options.name)
    const label = options.name ?? 'the file'

    /** @type {import('../contracts.js').ScoreCandidate[]} */
    const candidates = []
    for (const track of file.tracks) {
      for (const channel of track.channels) {
        if (channel.notes.length === 0) continue
        const facts = measure(channel.notes, file.ppq)
        candidates.push({
          id: `t${track.index}c${channel.channel}`,
          label: `track ${track.index} · ch ${channel.channel}${track.name === '' ? '' : ` · ${track.name}`}`,
          notes: channel.notes.length,
          low: facts.low,
          high: facts.high,
          monophonicRatio: facts.monophonicRatio,
          density: facts.density,
          startBeat: facts.startBeat,
          lyrics: track.lyrics.length,
          ...(channel.program < 0 ? {} : { program: channel.program }),
          ...(track.name === '' ? {} : { name: track.name }),
        })
      }
    }
    if (candidates.length === 0) throw new Error(`${label} has no notes in any track`)

    return {
      format: 'midi',
      meta: {
        bpm: Math.round(tempoAt(file.tempo, 0)),
        meter: file.meters[0] === undefined ? [4, 4] : [file.meters[0].numerator, file.meters[0].denominator],
        durationSec: Math.round(file.durationSec * 10) / 10,
        ...(options.name === undefined ? {} : { name: options.name }),
      },
      candidates,
      // Re-reads the bytes so a caller that only kept the file (the panel round
      // trip: analyze, then save) can still materialize without hidden state.
      materialize: (candidateId, materializeOptions = {}) => materialize(bytes, candidateId, materializeOptions),
    }
  },
}

/**
 * @param {Uint8Array} bytes
 * @param {string | undefined} name
 * @returns {import('../midi.js').MidiFile}
 */
function readFile(bytes, name) {
  try {
    return parseMidi(bytes)
  } catch (error) {
    if (error instanceof MidiParseError) throw new Error(`${name ?? 'the file'} is not a readable MIDI file: ${error.message}`)
    throw error
  }
}

/**
 * Turn one candidate into singable notes.
 *
 * @param {Uint8Array} bytes
 * @param {string} candidateId Candidate id from `import()`.
 * @param {{ transpose?: number }} [options]
 * @returns {{ notes: import('../contracts.js').SongNote[], diagnostics: string[] }}
 * @throws {Error} When the candidate is unknown or yields no singable note.
 */
export function materialize(bytes, candidateId, options = {}) {
  const match = /^t(\d+)c(\d+)$/.exec(candidateId)
  if (match === null) throw new Error(`candidate id ${JSON.stringify(candidateId)} is not a MIDI line id`)
  const file = readFile(bytes, undefined)
  const track = file.tracks[Number(match[1])]
  const channel = track?.channels.find((entry) => entry.channel === Number(match[2]))
  if (channel === undefined) throw new Error(`this file has no line ${candidateId}`)

  const transpose = Number(options.transpose ?? 0)
  if (!Number.isInteger(transpose) || Math.abs(transpose) > 24) throw new Error('transpose must be an integer within ±24')

  const diagnostics = []
  const firstTick = channel.notes[0].start
  /** @type {import('../contracts.js').SongNote[]} */
  const notes = channel.notes
    .filter((note) => note.end - note.start >= MIN_SUNG_BEATS * file.ppq)
    .map((note) => {
      const midi = note.pitch + transpose
      return {
        midi,
        pitch: pitchName(midi),
        start: round((note.start - firstTick) / file.ppq),
        dur: round((note.end - note.start) / file.ppq),
      }
    })
    .sort((a, b) => a.start - b.start || a.midi - b.midi)

  if (notes.length === 0) throw new Error('every note on that line was too short to sing')
  if (notes.length < channel.notes.length) {
    diagnostics.push(`${channel.notes.length - notes.length} notes shorter than 1/64 beat were dropped`)
  }

  if (track.lyrics.length > 0) {
    attachLyrics(notes, track.lyrics, firstTick, file.ppq)
    if (!notes.some((note) => typeof note.syllable === 'string' && note.syllable !== '')) {
      diagnostics.push('lyric events exist but none could be attached to a note')
    }
  }

  const low = notes.reduce((min, note) => Math.min(min, note.midi), 127)
  const high = notes.reduce((max, note) => Math.max(max, note.midi), 0)
  if (low < 36 || high > 96) diagnostics.push(`range ${pitchName(low)}–${pitchName(high)} is outside a typical singing voice`)

  // A song stores one tempo, so a file that changes tempo cannot be sung with
  // its later sections in time; say so instead of letting the render drift.
  const changes = file.tempo.filter((entry) => entry.tick > 0)
  if (changes.length > 0) {
    const tempo = Math.round(tempoAt(file.tempo, firstTick))
    const values = [...new Set(changes.map((entry) => Math.round(entry.bpm)))].join(' → ')
    diagnostics.push(`this file changes tempo (${tempo} → ${values} BPM); the line is sung at ${tempo} BPM throughout`)
  }

  return { notes, diagnostics }
}

/**
 * Attach lyric events to the notes they label.
 *
 * A lyric event precedes the note it belongs to, so each event is attached to
 * the first note that starts at or after it. Events past the last note are
 * ignored rather than guessed.
 *
 * @param {import('../contracts.js').SongNote[]} notes Mutated in place.
 * @param {{ tick: number, text: string }[]} lyrics
 * @param {number} firstTick Tick of the first selected note.
 * @param {number} ppq Ticks per quarter.
 */
export function attachLyrics(notes, lyrics, firstTick, ppq) {
  let cursor = 0
  for (const event of [...lyrics].sort((a, b) => a.tick - b.tick)) {
    const beat = (event.tick - firstTick) / ppq
    while (cursor < notes.length && notes[cursor].start < beat - 0.001) cursor++
    if (cursor >= notes.length) break
    notes[cursor].syllable = (notes[cursor].syllable ?? '') + event.text
    cursor++
  }
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 1000) / 1000
}