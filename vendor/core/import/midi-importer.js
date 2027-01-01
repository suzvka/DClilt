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

/** Opening pitch names reported per candidate, so two similar lines can be told apart. */
const PREVIEW_NOTES = 8

/** Longest lyric excerpt reported per candidate. */
const LYRIC_SAMPLE_CHARS = 24

/** Typical singing range, matching the diagnostic `materialize` emits. */
const VOICE_LOW_MIDI = 36
const VOICE_HIGH_MIDI = 96

/**
 * General MIDI program names (0-based). A readable instrument says more than a
 * bare number: "Choir Aahs" and "Pad 2 (warm)" are not the same kind of line.
 * @type {string[]}
 */
const GM_PROGRAMS = [
  'Acoustic Grand Piano', 'Bright Acoustic Piano', 'Electric Grand Piano', 'Honky-tonk Piano',
  'Electric Piano 1', 'Electric Piano 2', 'Harpsichord', 'Clavinet',
  'Celesta', 'Glockenspiel', 'Music Box', 'Vibraphone', 'Marimba', 'Xylophone', 'Tubular Bells', 'Dulcimer',
  'Drawbar Organ', 'Percussive Organ', 'Rock Organ', 'Church Organ', 'Reed Organ', 'Accordion', 'Harmonica', 'Tango Accordion',
  'Acoustic Guitar (nylon)', 'Acoustic Guitar (steel)', 'Electric Guitar (jazz)', 'Electric Guitar (clean)',
  'Electric Guitar (muted)', 'Overdriven Guitar', 'Distortion Guitar', 'Guitar Harmonics',
  'Acoustic Bass', 'Electric Bass (finger)', 'Electric Bass (pick)', 'Fretless Bass',
  'Slap Bass 1', 'Slap Bass 2', 'Synth Bass 1', 'Synth Bass 2',
  'Violin', 'Viola', 'Cello', 'Contrabass', 'Tremolo Strings', 'Pizzicato Strings', 'Orchestral Harp', 'Timpani',
  'String Ensemble 1', 'String Ensemble 2', 'Synth Strings 1', 'Synth Strings 2',
  'Choir Aahs', 'Voice Oohs', 'Synth Voice', 'Orchestra Hit',
  'Trumpet', 'Trombone', 'Tuba', 'Muted Trumpet', 'French Horn', 'Brass Section', 'Synth Brass 1', 'Synth Brass 2',
  'Soprano Sax', 'Alto Sax', 'Tenor Sax', 'Baritone Sax', 'Oboe', 'English Horn', 'Bassoon', 'Clarinet',
  'Piccolo', 'Flute', 'Recorder', 'Pan Flute', 'Blown Bottle', 'Shakuhachi', 'Whistle', 'Ocarina',
  'Lead 1 (square)', 'Lead 2 (sawtooth)', 'Lead 3 (calliope)', 'Lead 4 (chiff)',
  'Lead 5 (charang)', 'Lead 6 (voice)', 'Lead 7 (fifths)', 'Lead 8 (bass + lead)',
  'Pad 1 (new age)', 'Pad 2 (warm)', 'Pad 3 (polysynth)', 'Pad 4 (choir)',
  'Pad 5 (bowed)', 'Pad 6 (metallic)', 'Pad 7 (halo)', 'Pad 8 (sweep)',
  'FX 1 (rain)', 'FX 2 (soundtrack)', 'FX 3 (crystal)', 'FX 4 (atmosphere)',
  'FX 5 (brightness)', 'FX 6 (goblins)', 'FX 7 (echoes)', 'FX 8 (sci-fi)',
  'Sitar', 'Banjo', 'Shamisen', 'Koto', 'Kalimba', 'Bag pipe', 'Fiddle', 'Shanai',
  'Tinkle Bell', 'Agogo', 'Steel Drums', 'Woodblock', 'Taiko Drum', 'Melodic Tom', 'Synth Drum', 'Reverse Cymbal',
  'Guitar Fret Noise', 'Breath Noise', 'Seashore', 'Bird Tweet', 'Telephone Ring', 'Helicopter', 'Applause', 'Gunshot',
]

/**
 * @param {number} program GM program number, 0-based.
 * @returns {string | undefined}
 */
export function programName(program) {
  return Number.isInteger(program) && program >= 0 && program < GM_PROGRAMS.length ? GM_PROGRAMS[program] : undefined
}

/**
 * @param {{ text: string }[]} events Lyric meta events of one track.
 * @returns {string}
 */
function lyricSampleOf(events) {
  const text = events.slice(0, 16).map((event) => event.text).join('').replace(/\s+/g, ' ').trim()
  if (text === '') return ''
  return text.length > LYRIC_SAMPLE_CHARS ? `${text.slice(0, LYRIC_SAMPLE_CHARS - 1)}…` : text
}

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
    for (const trackEntry of file.tracks) {
      const lyricEvents = trackEntry.lyrics.filter((event) => event.kind === 'lyric')
      const lyricSample = lyricSampleOf(lyricEvents)
      for (const channel of trackEntry.channels) {
        if (channel.notes.length === 0) continue
        const facts = measure(channel.notes, file.ppq)
        const opening = channel.notes.slice(0, PREVIEW_NOTES).map((note) => pitchName(note.pitch)).join(' ')
        const rangeWarning = facts.lowMidi < VOICE_LOW_MIDI || facts.highMidi > VOICE_HIGH_MIDI
          ? `range ${facts.low}–${facts.high} is outside a typical singing voice`
          : undefined
        const instrument = programName(channel.program)
        candidates.push({
          id: `t${trackEntry.index}c${channel.channel}`,
          label: `track ${trackEntry.index} · ch ${channel.channel}${trackEntry.name === '' ? '' : ` · ${trackEntry.name}`}`,
          notes: channel.notes.length,
          low: facts.low,
          high: facts.high,
          medianPitch: facts.medianPitch,
          monophonicRatio: facts.monophonicRatio,
          chordShare: facts.chordShare,
          maxPolyphony: facts.maxPolyphony,
          density: facts.density,
          meanBeats: facts.meanBeats,
          longestGapBeats: facts.longestGapBeats,
          startBeat: facts.startBeat,
          endBeat: facts.endBeat,
          preview: channel.notes.length > PREVIEW_NOTES ? `${opening} …` : opening,
          melodicName: channel.nameHint === 1,
          percussion: channel.channel === 9,
          lyrics: lyricEvents.length,
          ...(lyricSample === '' ? {} : { lyricSample }),
          ...(rangeWarning === undefined ? {} : { rangeWarning }),
          ...(channel.program < 0 ? {} : { program: channel.program }),
          ...(instrument === undefined ? {} : { programName: instrument }),
          ...(trackEntry.name === '' ? {} : { name: trackEntry.name }),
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

  const lyricEvents = track.lyrics.filter((entry) => entry.kind === 'lyric')
  if (lyricEvents.length > 0) {
    attachLyrics(notes, lyricEvents, firstTick, file.ppq)
    if (!notes.some((note) => typeof note.syllable === 'string' && note.syllable !== '')) {
      diagnostics.push('lyric events exist but none could be attached to a note')
    }
  }

  const low = notes.reduce((min, note) => Math.min(min, note.midi), 127)
  const high = notes.reduce((max, note) => Math.max(max, note.midi), 0)
  if (low < VOICE_LOW_MIDI || high > VOICE_HIGH_MIDI) diagnostics.push(`range ${pitchName(low)}–${pitchName(high)} is outside a typical singing voice`)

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