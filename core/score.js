/**
 * Score core: lines, ranges, edits and the song record.
 *
 * This layer knows nothing about MIDI, MusicXML or any singing service. It sees
 * notes in beats, line segmentation, and operation objects resolved through the
 * `svs` service.
 *
 * **Lines are stored, not derived.** Every song carries `lines: [{ first, last }]`
 * over its notes; a line is the unit lyrics, notes and ranges address. The gap
 * heuristic only proposes breaks once, at ingest, and never recomputes them for
 * a stored song — that is what keeps `p3` meaning the same notes tomorrow.
 *
 * @module svs/core/score
 */

import { assertNotes } from './contracts.js'
import { compileScore, MAX_RENDERED_REST_SECONDS } from './compile.js'
import { hasHanzi, isSingleHanzi, toPinyinTokens } from './g2p.js'

/** Bumped whenever normalization output changes, so stored songs can be re-derived. */
export const PIPELINE_VERSION = 2

/**
 * @typedef {import('./contracts.js').SongNote} SongNote
 */

/**
 * Build the stored song record from one materialized candidate.
 *
 * @param {object} input
 * @param {string} input.id Deterministic song id.
 * @param {string} input.title Display title.
 * @param {{ sha256: string, name: string, bytes: number, format: string, importer: string }} input.source
 * @param {import('./contracts.js').ImportedScore} input.imported
 * @param {string} input.candidateId Candidate chosen by a human.
 * @param {number} [input.transpose] Semitones added to every note.
 * @param {object[]} [input.lines] Line bounds `[{ first, last }]` chosen by a human; omitted = segment at gaps.
 * @param {number[]} [input.breaks] Note indices that begin a new line — what the panel edits.
 * @param {number} [input.phraseGapBeats] Silence in beats that starts a new line when no line choice is given.
 * @param {string} [input.voice] Voicebank requested for this song.
 * @param {string} [input.intro] One-paragraph description shown by `svs song list`.
 * @returns {{ song: object, diagnostics: string[] }}
 * @throws {Error} When the candidate yields no singable note or the lines are not a partition.
 */
export function buildSong({ id, title, source, imported, candidateId, transpose = 0, lines: givenLines, breaks: givenBreaks, phraseGapBeats = 1.5, voice, intro = '' }) {
  const candidate = imported.candidates.find((entry) => entry.id === candidateId)
  if (candidate === undefined) {
    throw new Error(`this file has no line ${JSON.stringify(candidateId)}; candidates are ${imported.candidates.map((entry) => entry.id).join(', ')}`)
  }
  const { notes, diagnostics = [] } = imported.materialize(candidateId, { transpose })
  assertNotes(notes, 'materialize')

  const manual = givenLines !== undefined || givenBreaks !== undefined
  let lines
  if (givenBreaks !== undefined) {
    lines = buildLines(notes, givenBreaks)
  } else if (givenLines !== undefined) {
    const bounds = normalizeLines(givenLines)
    assertLines(notes.length, bounds)
    lines = buildLines(notes, breaksOf(bounds))
  } else {
    lines = segmentLines(notes, phraseGapBeats)
  }
  if (lines.length === 0) throw new Error('the chosen line produced no lines')

  const bpm = Math.max(1, Math.round(imported.meta.bpm))
  const now = new Date().toISOString()
  // "manual" has to mean the breaks differ from what the gap would propose, or
  // every panel submission would claim a human moved something.
  const proposed = breakPositionsAtGaps(notes, phraseGapBeats)
  const chosen = breaksOf(lines)
  const asProposed = proposed.length === chosen.length && proposed.every((value, index) => value === chosen[index])
  return {
    song: {
      id,
      title,
      intro,
      source: { ...source, format: imported.format },
      candidate: { id: candidate.id, label: candidate.label },
      bpm,
      meter: imported.meta.meter,
      durationSec: durationSeconds(notes, bpm),
      notes,
      lines,
      annotations: [],
      segmentation: {
        mode: manual && !asProposed ? 'manual' : 'gap',
        gapBeats: phraseGapBeats,
        at: now,
      },
      ...(voice === undefined || voice === '' ? {} : { voice }),
      ingest: { pipelineVersion: PIPELINE_VERSION, transpose, phraseGapBeats, createdAt: now },
      createdAt: now,
      updatedAt: now,
      manual: {},
      diagnostics,
      variants: [],
    },
    diagnostics,
  }
}

/**
 * Wall-clock estimate for a beat-based note list at a constant tempo.
 * @param {SongNote[]} notes
 * @param {number} bpm
 * @returns {number} Seconds.
 */
export function durationSeconds(notes, bpm) {
  const end = notes.reduce((max, note) => Math.max(max, note.start + note.dur), 0)
  return Math.round(((end * 60) / Math.max(1, bpm)) * 10) / 10
}

/**
 * Propose breaks at silence gaps: the default a human then confirms or moves.
 * @param {SongNote[]} notes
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
 * @param {SongNote[]} notes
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
 * @param {SongNote[]} notes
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
 * @param {SongNote[]} notes
 * @param {number} first
 * @param {number} last
 */
function makeLine(i, notes, first, last) {
  const slice = notes.slice(first, last + 1)
  const low = slice.reduce((min, note) => Math.min(min, note.midi), 127)
  const high = slice.reduce((max, note) => Math.max(max, note.midi), 0)
  return {
    i,
    first,
    last,
    start: slice[0].start,
    beats: round(slice[slice.length - 1].start + slice[slice.length - 1].dur - slice[0].start),
    notes: slice.length,
    low: pitchNameOf(low),
    high: pitchNameOf(high),
    lyric: slice.map((note) => note.syllable ?? '').join(''),
    pitches: slice.map((note) => note.midi),
  }
}

/**
 * Check that a line list is a partition of the notes.
 * @param {number} noteCount
 * @param {{ first: number, last: number }[]} lines
 * @throws {Error} With the first violation, in terms a human can act on.
 */
export function assertLines(noteCount, lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('a song needs at least one line')
  let cursor = 0
  for (const [index, line] of lines.entries()) {
    const first = Number(line?.first)
    const last = Number(line?.last)
    if (!Number.isInteger(first) || !Number.isInteger(last)) {
      throw new Error(`line ${index + 1} needs whole note indices first/last`)
    }
    if (last < first) throw new Error(`line ${index + 1} ends (${last}) before it starts (${first})`)
    if (first !== cursor) {
      throw new Error(`line ${index + 1} must start at note ${cursor + 1}, not ${first + 1}; lines cover every note in order`)
    }
    if (last >= noteCount) throw new Error(`line ${index + 1} ends past the last note (${noteCount})`)
    cursor = last + 1
  }
  if (cursor !== noteCount) throw new Error(`lines cover ${cursor} of ${noteCount} notes; every note needs a line`)
}

/**
 * Accept the shapes a caller may hand over: `{ first, last }` bounds, or a flat
 * `[first, last]` pair.
 * @param {any[]} lines
 * @returns {{ first: number, last: number }[]}
 */
export function normalizeLines(lines) {
  if (!Array.isArray(lines)) throw new Error('lines must be an array of { first, last } bounds')
  return lines.map((line, index) => {
    if (Array.isArray(line)) return { first: Number(line[0]), last: Number(line[1]) }
    if (line === null || typeof line !== 'object') throw new Error(`line ${index + 1} must be { first, last }`)
    return { first: Number(line.first), last: Number(line.last) }
  })
}

/** @param {number} midi @returns {string} */
function pitchNameOf(midi) {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
  return `${names[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * Resolve a phrase range such as `all`, `p3` or `p3..p7`. Lines are 1-based.
 * @param {string | undefined} range
 * @param {object[]} lines
 * @returns {{ first: number, last: number, from: number, to: number }} Inclusive note bounds (`first`/`last`) and line numbers (`from`/`to`).
 * @throws {Error} On an unreadable or out-of-range selection.
 */
export function resolveRange(range, lines) {
  if (lines.length === 0) throw new Error('this song has no lines')
  if (range === undefined || range === '' || range === 'all') {
    return { first: lines[0].first, last: lines[lines.length - 1].last, from: 1, to: lines.length }
  }
  const match = /^p(\d+)(?:\.\.p?(\d+))?$/.exec(String(range).trim())
  if (match === null) throw new Error(`range ${JSON.stringify(range)} is not "all", "p3" or "p3..p7"`)
  const from = Number(match[1])
  const to = match[2] === undefined ? from : Number(match[2])
  if (from < 1) throw new Error(`range ${range} starts below line 1; lines are numbered from 1`)
  if (from > to) throw new Error(`range ${range} starts after it ends`)
  if (lines[from - 1] === undefined || lines[to - 1] === undefined) {
    throw new Error(`range ${range} is outside this song (1..${lines.length})`)
  }
  return { first: lines[from - 1].first, last: lines[to - 1].last, from, to }
}

/**
 * Parse a line selection such as `1,3-5` into 1-based line numbers.
 * @param {string | undefined} spec
 * @param {number} count How many lines the song has.
 * @returns {number[]} Ascending, de-duplicated.
 * @throws {Error} On an unreadable or out-of-range selection.
 */
export function parseLines(spec, count) {
  if (count === 0) throw new Error('this song has no lines')
  if (spec === undefined || spec === null || String(spec).trim() === '') {
    return Array.from({ length: count }, (_value, index) => index + 1)
  }
  /** @type {Set<number>} */
  const lines = new Set()
  for (const part of String(spec).split(',')) {
    const token = part.trim()
    if (token === '') continue
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(token)
    if (match === null) throw new Error(`line selection ${JSON.stringify(token)} is not "3" or "3-7"`)
    const from = Number(match[1])
    const to = match[2] === undefined ? from : Number(match[2])
    if (from > to) throw new Error(`line selection ${JSON.stringify(token)} starts after it ends`)
    for (let line = from; line <= to; line++) {
      if (line < 1 || line > count) throw new Error(`line ${line} is outside this song (1..${count})`)
      lines.add(line)
    }
  }
  if (lines.size === 0) throw new Error('line selection matched nothing')
  return [...lines].sort((a, b) => a - b)
}

/**
 * The notes of one line, in playback order.
 * @param {any} song
 * @param {number} line 1-based.
 * @returns {SongNote[]}
 */
export function notesOfLine(song, line) {
  const phrase = song.lines[line - 1]
  if (phrase === undefined) throw new Error(`line ${line} is outside this song (1..${song.lines.length})`)
  return song.notes.slice(phrase.first, phrase.last + 1)
}

/**
 * Replace one line's lyrics, one syllable per note.
 *
 * Syllables are the single source of truth: a line's text is always the
 * concatenation of its notes' syllables, so writing lyrics means writing notes.
 * A count mismatch is refused instead of padded or truncated, because a line
 * with the wrong number of syllables is a lyric that cannot be sung.
 *
 * @param {any} song
 * @param {number} line 1-based.
 * @param {string} text
 * @returns {{ notes: SongNote[], lines: object[] }}
 * @throws {Error} When the syllable count and the note count disagree.
 */
export function setLineLyrics(song, line, text) {
  const phrase = song.lines[line - 1]
  if (phrase === undefined) throw new Error(`line ${line} is outside this song (1..${song.lines.length})`)
  const trimmed = String(text).trim()
  if (trimmed === '') throw new Error(`line ${line} needs at least one syllable`)
  const syllables = splitSyllables(trimmed)
  const count = phrase.last - phrase.first + 1
  if (syllables.length !== count) {
    throw new Error(`line ${line} has ${count} note(s) but the new text has ${syllables.length} syllable(s); give exactly ${count}`)
  }
  const notes = song.notes.map((note) => ({ ...note }))
  for (let index = 0; index < count; index++) {
    notes[phrase.first + index] = { ...notes[phrase.first + index], syllable: syllables[index] }
  }
  // Lyrics never move notes, so the stored breaks stay exactly as they are.
  const lines = buildLines(notes, breaksOf(song.lines))
  return { notes, lines }
}

/**
 * Apply an operation list through the registered operations.
 *
 * Operations apply in order and each one sees the score as the previous one left
 * it, so a range always refers to the line numbering the caller is looking at
 * *after* the preceding operation. The result is a **variant**: its lines are
 * re-proposed at the stored gap because operations move notes, and a variant is
 * a rendering rather than a document — the stored song's `lines` are never
 * touched here.
 *
 * @param {import('./service.js').SvsService} service
 * @param {object} song Stored song.
 * @param {object[]} ops Operations, applied in order.
 * @returns {{ notes: SongNote[], lines: object[], changed: { notes: number, lines: number, operations: number } }}
 * @throws {Error} On an unknown operation or a rejected input.
 */
export function applyOps(service, song, ops) {
  /** @type {SongNote[]} */
  let notes = song.notes.map((note) => ({ ...note }))
  const gap = song.ingest?.phraseGapBeats ?? 1.5
  let lines = song.lines

  for (const [index, op] of ops.entries()) {
    if (op === null || typeof op !== 'object') throw new Error(`operation ${index} must be an object`)
    const operation = service.operation(op.kind)
    const range = resolveRange(op.range, lines)
    const next = operation.apply({ notes: notes.map((note) => ({ ...note })), range, op })
    notes = assertNotes(next, `operation ${op.kind}`)
    if (notes.length === 0) throw new Error(`operation ${op.kind} removed every note`)
    lines = segmentLines(notes, gap)
  }

  return { notes, lines, changed: { notes: notes.length, lines: lines.length, operations: ops.length } }
}

/**
 * Build the in-memory score for a directly given note and syllable sequence.
 *
 * This is the library-free path: no source file, no stored record, no line
 * choice — the caller *is* the score. Notes are validated exactly as an
 * imported materialization is (`assertNotes`, with `pitch` derived from `midi`
 * first), lines are proposed at the same silence gap the importer uses, and
 * the "song" that comes back holds only what `singPayload` reads. Notes may be
 * given in any order; they are sung, numbered and broken into lines in beat
 * order.
 *
 * @param {{ notes: { midi: number, start: number, dur: number, syllable: string }[], bpm: number, meter?: [number, number] }} input
 * @returns {{ song: object, notes: SongNote[], lines: object[] }}
 * @throws {Error} Naming the note or field that does not fit.
 */
export function buildRawScore({ notes, bpm, meter } = {}) {
  if (!Array.isArray(notes) || notes.length === 0) {
    throw new Error('notes must be a non-empty array of { midi, start, dur, syllable }, one entry per note')
  }
  const tempo = Number(bpm)
  if (!Number.isFinite(tempo) || tempo <= 0) {
    throw new Error(`bpm must be a positive number of beats per minute (got ${JSON.stringify(bpm)})`)
  }
  const normalized = notes.map((entry, index) => {
    const where = `note ${index + 1}`
    if (entry === null || typeof entry !== 'object') {
      throw new Error(`${where} must be an object like { midi: 60, start: 0, dur: 1, syllable: "la" }`)
    }
    const midi = Number(entry.midi)
    const start = Number(entry.start)
    const dur = Number(entry.dur)
    if (!Number.isFinite(midi)) throw new Error(`${where} needs a numeric midi note number`)
    if (!Number.isFinite(start)) throw new Error(`${where} needs a start in beats`)
    if (!Number.isFinite(dur) || dur <= 0) throw new Error(`${where} needs a positive dur in beats`)
    const syllable = typeof entry.syllable === 'string' ? entry.syllable.trim() : ''
    if (syllable === '') {
      throw new Error(`${where} needs a syllable; one token per note (SP silences it, AP turns it into a breath)`)
    }
    return { midi, start: round(start), dur: round(dur), syllable, pitch: pitchNameOf(midi) }
  })
  normalized.sort((a, b) => a.start - b.start)
  assertNotes(normalized, 'the given score')
  return {
    song: { bpm: Math.max(1, Math.round(tempo)), meter: normalizeMeter(meter) },
    notes: normalized,
    lines: segmentLines(normalized, 1.5),
  }
}

/**
 * @param {unknown} meter
 * @returns {[number, number]}
 * @throws {Error} When the meter is not two whole numbers.
 */
function normalizeMeter(meter) {
  const bad = () => new Error(`meter must be two whole numbers, like [4, 4] (got ${JSON.stringify(meter)})`)
  if (meter === undefined || meter === null) return [4, 4]
  if (!Array.isArray(meter) || meter.length !== 2) throw bad()
  const [beats, beat] = meter.map(Number)
  if (!Number.isInteger(beats) || beats < 1 || !Number.isInteger(beat) || beat < 1) throw bad()
  return [beats, beat]
}

/**
 * Project a song into a synth request.
 *
 * The syllables are resolved in one of two ways and both end in the same
 * place: `options.lyrics` gives its own syllable per note of the sung range,
 * one entry per line; without it, every note sings the syllable it already
 * carries — the stored lyrics of a learned song, or the notes of a directly
 * given score. A note with no syllable is refused, naming the line.
 *
 * Whatever the source, the tokens then pass through `toPinyinTokens`: a han
 * character is converted to toneless pinyin here, in the core. The provider
 * still receives every token verbatim — that is what keeps its own dictionary
 * out of the pronunciation and the polyphonic-character ambiguity with it. A
 * token that is not exactly one syllable is refused, because one note sings
 * one syllable.
 *
 * The request is then compiled (`compileScore`): silence between the notes of
 * the range becomes explicit `SP` rests, a line boundary that falls in silence
 * becomes a phrase of its own, and `options.breatheAfter` turns the end of a
 * silence into an `AP` breath. The caller writes one syllable per note of the
 * song and never sees any of that.
 *
 * @param {object} song
 * @param {SongNote[]} notes
 * @param {object[]} lines Stored line bounds.
 * @param {{ range?: string, lyrics?: { line: number, syllables: string }[], breatheAfter?: number[], voice?: string }} options
 * @returns {import('./contracts.js').SynthesisRequest}
 * @throws {Error} When a syllable is missing or does not fit the range, a
 *   breath has no silence to go in, or two notes of the range start at the
 *   same beat.
 */
export function singPayload(song, notes, lines, options) {
  const range = resolveRange(options.range, lines)
  const slice = notes.slice(range.first, range.last + 1)
  const where = options.range === undefined || options.range === '' ? 'the whole song' : `range ${options.range}`
  const given = options.lyrics === undefined
    ? storedSyllables(slice, lines, range)
    : lineSyllables(options.lyrics, lines, range, where)
  const { tokens: syllables, warnings: pronunciation } = toPinyinTokens(given)
  const firstStart = slice[0].start
  // Each line goes to the service as a phrase of its own, so the silence before
  // a line is written here and never has to be sung. A cut only falls where the
  // score is silent: lines whose notes run on stay one phrase.
  const compiled = compileScore(slice.map((note, index) => ({
    ...note,
    syllable: syllables[index],
    start: round(note.start - firstStart),
  })), {
    first: range.first + 1,
    splitAfter: lines.slice(range.from, range.to).map((line) => line.first),
    maxRestBeats: (MAX_RENDERED_REST_SECONDS * song.bpm) / 60,
    breatheAfter: breathNumbers(options.breatheAfter, range, where),
    bpm: song.bpm,
  })
  const warnings = [...compiled.warnings, ...pronunciation]
  return {
    notes: compiled.notes,
    segments: compiled.segments,
    lyrics: compiled.notes.map((note) => note.syllable).join(' '),
    bpm: song.bpm,
    meter: song.meter,
    ...(options.voice === undefined || options.voice === '' ? {} : { voice: options.voice }),
    timing: compiled.timing,
    ...(warnings.length === 0 ? {} : { warnings }),
  }
}

/**
 * The syllables the notes already carry: the stored lyrics of a learned song,
 * or the notes of a directly given score.
 *
 * @param {SongNote[]} slice The notes of the sung range, in note order.
 * @param {object[]} lines Stored line bounds, for the line each note is on.
 * @param {{ first: number }} range
 * @returns {string[]}
 * @throws {Error} Naming the line and note whose syllable is missing or holds
 *   more than one syllable.
 */
function storedSyllables(slice, lines, range) {
  /** @type {string[]} */
  const out = []
  for (const [offset, note] of slice.entries()) {
    const index = range.first + offset
    const where = `line ${lineNumberOf(lines, index)} (note ${index + 1})`
    const syllable = typeof note.syllable === 'string' ? note.syllable.trim() : ''
    if (syllable === '') {
      throw new Error(`${where} has no stored lyric; run "svs lyrics update" to write one, or give "lines" with a syllable per note`)
    }
    if (hasHanzi(syllable) && !isSingleHanzi(syllable)) {
      throw new Error(`${where} has ${JSON.stringify(syllable)}: one note takes one syllable; fix it with "svs lyrics update" or give "lines" with a syllable per note`)
    }
    out.push(syllable)
  }
  return out
}

/**
 * @param {object[]} lines
 * @param {number} index A note index.
 * @returns {number} The 1-based line holding that note, or 0 when the lines do
 *   not cover it.
 */
function lineNumberOf(lines, index) {
  return lines.findIndex((line) => line.first <= index && index <= line.last) + 1
}

/**
 * Turn per-line lyrics into one syllable per note of the range.
 *
 * @param {{ line: number, syllables: string }[]} entries
 * @param {object[]} lines Stored line bounds.
 * @param {{ first: number, last: number, from: number, to: number }} range
 * @param {string} where
 * @returns {string[]}
 * @throws {Error} Naming the line that is missing, repeated, outside the range
 *   or of the wrong length.
 */
function lineSyllables(entries, lines, range, where) {
  if (!Array.isArray(entries)) throw new Error(`"lines" must be an array of { line, syllables }, one entry per line of ${where}`)
  /** @type {Map<number, string>} */
  const given = new Map()
  for (const entry of entries) {
    const number = Number(entry?.line)
    if (!Number.isInteger(number)) {
      throw new Error(`each entry of "lines" needs a whole line number, like {"line": 2, "syllables": "la la"} (got ${JSON.stringify(entry?.line)})`)
    }
    if (given.has(number)) throw new Error(`line ${number} is given twice; give each line of ${where} once`)
    if (number < range.from || number > range.to) {
      throw new Error(`line ${number} is outside ${where} (lines ${range.from}-${range.to})`)
    }
    given.set(number, entry.syllables)
  }
  const missing = []
  for (let line = range.from; line <= range.to; line++) if (!given.has(line)) missing.push(line)
  if (missing.length > 0) {
    throw new Error(`"lines" has no entry for line ${missing.join(', ')}; ${where} needs one entry per line (${range.from}-${range.to})`)
  }
  /** @type {string[]} */
  const out = []
  for (let line = range.from; line <= range.to; line++) {
    const phrase = lines[line - 1]
    const count = phrase.last - phrase.first + 1
    const tokens = parseSyllables(given.get(line))
    if (tokens.length !== count) {
      throw new Error(`line ${line} has ${count} note(s) but its "syllables" has ${tokens.length} syllable(s); give exactly ${count}, one per note`)
    }
    for (const [index, token] of tokens.entries()) {
      if (hasHanzi(token) && !isSingleHanzi(token)) {
        throw new Error(`line ${line} syllable ${index + 1} is ${JSON.stringify(token)}: one note takes one syllable; give one character per note or write it as pinyin`)
      }
    }
    out.push(...tokens)
  }
  return out
}

/**
 * Breath positions, checked against the range being sung.
 *
 * @param {unknown} values
 * @param {{ first: number, last: number }} range
 * @param {string} where
 * @returns {number[]} Note numbers, counted from 1 over the whole song.
 * @throws {Error} On a value that is not a note of the range.
 */
function breathNumbers(values, range, where) {
  if (values === undefined || values === null) return []
  if (!Array.isArray(values)) throw new Error(`breatheAfter must be an array of note numbers (got ${JSON.stringify(values)})`)
  const from = range.first + 1
  const to = range.last + 1
  /** @type {number[]} */
  const out = []
  for (const value of values) {
    const number = Number(value)
    if (!Number.isInteger(number)) throw new Error(`breatheAfter: ${JSON.stringify(value)} is not a whole note number`)
    if (number < from || number > to) {
      throw new Error(`breatheAfter: note ${number} is outside ${where} (notes ${from}-${to})`)
    }
    out.push(number)
  }
  return out
}

/**
 * Split a synthesis syllable sequence on whitespace. Unlike `splitSyllables`
 * (which turns a lyric line into one token per hanzi), this keeps each token
 * intact: the caller decides the pronunciation, spaces decide the boundaries.
 *
 * @param {unknown} text
 * @returns {string[]} One token per note.
 */
function parseSyllables(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean)
}

/**
 * Split text into one syllable per note.
 *
 * CJK characters are one syllable each; other scripts split on whitespace, so
 * "la la" is two syllables and "晚风" is two as well.
 *
 * @param {string} text
 * @returns {string[]} Syllables.
 */
export function splitSyllables(text) {
  /** @type {string[]} */
  const out = []
  for (const token of String(text).split(/\s+/)) {
    if (token.length === 0) continue
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(token)) {
      for (const char of token) out.push(char)
    } else {
      out.push(token)
    }
  }
  return out
}