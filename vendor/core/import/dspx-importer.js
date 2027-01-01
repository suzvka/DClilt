/**
 * DSPX score importer for the library "learn a line" flow.
 *
 * Thin `ScoreImporter` shell over `core/dspx` (`parseDspx`): the shared adapter
 * handles zstd/JSON decoding, clip trimming, track-level merging, tempo mapping
 * and rest/slur rules; here we only project one chosen vocal track into beat-based
 * `SongNote`s. Candidate facts stay on the project timeline (so `startBeat` and
 * `durationSec` reflect the real arrangement); `materialize` shifts the learned
 * line's first note to beat 0, matching the MIDI importer.
 *
 * Pure rest gaps are never emitted as notes, so `withDefaultLyrics` cannot turn
 * rests into placeholder syllables ("呐"/"la").
 *
 * @module svs/core/import/dspx-importer
 */

import { DSPX_TPQN, parseDspx } from '../dspx/index.js'
import { sniffDspx } from '../dspx/codec.js'
import { measure } from '../facts.js'
import { pitchName } from '../midi.js'

const PREVIEW_NOTES = 8
const LYRIC_SAMPLE_CHARS = 24
const VOICE_LOW_MIDI = 36
const VOICE_HIGH_MIDI = 96

function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @type {import('../contracts.js').ScoreImporter} */
export const dspxImporter = {
  id: 'dspx',
  label: 'DSPX 工程 (DiffScope)',
  extensions: ['.dspx'],

  sniff(bytes) {
    return sniffDspx(bytes)
  },

  import(bytes, options = {}) {
    let cached
    const getParsed = () => {
      if (cached === undefined) cached = parseDspx(bytes)
      return cached
    }
    const parsed = getParsed()
    if (parsed.entries.length === 0) {
      throw new Error(`${options.name ?? 'this file'} has no vocal track with visible singing notes`)
    }

    const candidates = parsed.candidates.map((candidate, index) => {
      const entry = parsed.entries[index]
      const tickNotes = entry.notes.map((n) => ({ pitch: n.midi, start: n.start, end: n.start + n.length }))
      const facts = measure(tickNotes, DSPX_TPQN)
      const opening = entry.notes.slice(0, PREVIEW_NOTES).map((n) => pitchName(n.midi)).join(' ')
      const rangeWarning = facts.lowMidi < VOICE_LOW_MIDI || facts.highMidi > VOICE_HIGH_MIDI
        ? `range ${facts.low}–${facts.high} is outside a typical singing voice`
        : undefined
      const sampleText = entry.notes.filter((n) => n.lyric !== '-').slice(0, 16).map((n) => n.lyric).join(' ').replace(/\s+/g, ' ').trim()
      const lyricSample = sampleText.length > LYRIC_SAMPLE_CHARS ? `${sampleText.slice(0, LYRIC_SAMPLE_CHARS - 1)}…` : sampleText

      return {
        id: candidate.id,
        label: candidate.label,
        notes: entry.notes.length,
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
        preview: entry.notes.length > PREVIEW_NOTES ? `${opening} …` : opening,
        melodicName: true,
        percussion: false,
        lyrics: candidate.lyricCount,
        ...(lyricSample === '' ? {} : { lyricSample }),
        ...(rangeWarning === undefined ? {} : { rangeWarning }),
        ...(entry.language ? { language: entry.language } : {}),
      }
    })

    const bpm = Math.round(parsed.tempo)
    const durationSec = Number.isFinite(parsed.durationSec)
      ? parsed.durationSec
      : Math.round(((Math.max(...parsed.entries.map((entry) => entry.notes.reduce((max, n) => Math.max(max, n.start + n.length), 0))) / DSPX_TPQN) * 60 / Math.max(1, bpm)) * 10) / 10

    return {
      format: 'dspx',
      meta: {
        bpm,
        meter: [...parsed.meter],
        durationSec,
        ...(options.name === undefined ? {} : { name: options.name }),
      },
      candidates,
      materialize: (candidateId, materializeOptions = {}) => {
        const p = getParsed()
        const entry = p.entries.find((item) => item.id === candidateId)
        if (entry === undefined) throw new Error(`this file has no vocal track ${JSON.stringify(candidateId)}`)
        const transpose = Number(materializeOptions.transpose ?? 0)
        if (!Number.isInteger(transpose) || Math.abs(transpose) > 24) throw new Error('transpose must be an integer within ±24')

        const firstStart = entry.notes[0]?.start ?? 0
        const notes = entry.notes.map((note) => {
          const midi = note.midi + transpose
          return {
            midi,
            pitch: pitchName(midi),
            start: round3((note.start - firstStart) / DSPX_TPQN),
            dur: round3(note.length / DSPX_TPQN),
            syllable: note.lyric,
            ...(note.language ? { language: note.language } : {}),
          }
        })

        const diagnostics = [...(p.globalWarnings ?? []), ...(entry.warnings ?? [])]
        const low = notes.reduce((min, n) => Math.min(min, n.midi), 127)
        const high = notes.reduce((max, n) => Math.max(max, n.midi), 0)
        if (low < VOICE_LOW_MIDI || high > VOICE_HIGH_MIDI) {
          diagnostics.push(`range ${pitchName(low)}–${pitchName(high)} is outside a typical singing voice`)
        }
        return { notes, diagnostics }
      },
    }
  },
}
