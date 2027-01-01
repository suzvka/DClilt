/**
 * Score core: lines, ranges, edits and the song record.
 *
 * This layer knows nothing about MIDI, MusicXML or any singing service. It sees
 * notes in beats, line segmentation, and operation objects resolved through the
 * `svs` service.
 *
 * **Line breaks are stored, not line summaries.** Every song carries `breaks:
 * number[]` (the note indices that begin a line) over its canonical score; a
 * line is the unit lyrics, notes and ranges address. The gap heuristic only
 * proposes breaks once, at ingest, and never recomputes them for a stored song
 * — that is what keeps `p3` meaning the same notes tomorrow. The summaries
 * themselves (`first/last/start/beats/low/high/lyric/pitches`) are derived
 * from the score on read (see `core/document.js`).
 *
 * @module svs/core/score
 */

import { assertNotes } from './contracts.js'
import { compileScore, MAX_RENDERED_REST_SECONDS } from './compile.js'
import { beatNotesOfDoc, createScoreDoc, hydrateSong, scoreDurationSeconds } from './document.js'
import { breakPositionsAtGaps, breaksOf, buildLines, segmentLines } from './lines.js'
import {
  DEFAULT_LANGUAGE, HANZI, defaultLyricFor, isZhLanguage, normalizeLanguage, parseLanguageCode, splitSyllables,
} from './languages.js'

export { breakPositionsAtGaps, breaksOf, buildLines, segmentLines }
export { DEFAULT_LANGUAGE, defaultLyricFor, normalizeLanguage, parseLanguageCode, splitSyllables } from './languages.js'

/** Bumped whenever normalization output changes, so stored songs can be re-derived. */
export const PIPELINE_VERSION = 2

/** Lyric written on every note created without one. */
export const DEFAULT_LYRIC = '呐'

/**
 * Fill in the default lyric on any note that has none.
 *
 * A new score carries one lyric per note: imported lines without lyric events
 * and composed lines without `lyrics` both pass through here, so `lyrics
 * show`, `song brief` and the panel never show a freshly created note with no
 * text. Existing syllables are kept, including a later edit that clears one.
 *
 * @param {SongNote[]} notes
 * @param {string} [fallback]
 * @returns {SongNote[]}
 */
export function withDefaultLyrics(notes, fallback = DEFAULT_LYRIC) {
  const lyricFor = typeof fallback === 'function' ? fallback : () => fallback
  return notes.map((note) => (
    typeof note.syllable === 'string' && note.syllable.trim() !== ''
      ? note
      : { ...note, syllable: lyricFor(note) }
  ))
}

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
 * @param {number} [input.tempo] BPM chosen for the song, overriding the imported tempo.
 * @param {string} [input.language] Song default language (short code, default "zh").
 * @param {string} [input.intro] One-paragraph description shown by `svs song list`.
 * @returns {{ song: object, diagnostics: string[] }}
 * @throws {Error} When the candidate yields no singable note or the lines are not a partition.
 */
export function buildSong({ id, title, source, imported, candidateId, transpose = 0, lines: givenLines, breaks: givenBreaks, phraseGapBeats = 1.5, tempo: givenTempo, language = DEFAULT_LANGUAGE, intro = '' }) {
  const candidate = imported.candidates.find((entry) => entry.id === candidateId)
  if (candidate === undefined) {
    throw new Error(`this file has no line ${JSON.stringify(candidateId)}; candidates are ${imported.candidates.map((entry) => entry.id).join(', ')}`)
  }
  const songLanguage = parseLanguageCode(language, { where: 'language' })
  const { notes: materialized, diagnostics = [] } = imported.materialize(candidateId, { transpose })
  const notes = withDefaultLyrics(
    assertNotes(materialized, 'materialize'),
    (note) => defaultLyricFor(note.language || songLanguage),
  )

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

  const bpm = givenTempo === undefined ? Math.max(1, Math.round(imported.meta.bpm)) : (() => {
    const value = Number(givenTempo)
    if (!Number.isFinite(value) || value < 1 || value > 300) throw new Error('tempo must be a number within 1..300')
    return Math.max(1, Math.round(value))
  })()
  const score = createScoreDoc({ name: title, tempo: bpm, notes })
  const now = new Date().toISOString()
  // "manual" has to mean the breaks differ from what the gap would propose, or
  // every panel submission would claim a human moved something.
  const proposed = breakPositionsAtGaps(notes, phraseGapBeats)
  const breaks = breaksOf(lines)
  const asProposed = proposed.length === breaks.length && proposed.every((value, index) => value === breaks[index])
  return {
    song: hydrateSong({
      id,
      title,
      intro,
      language: songLanguage,
      source: {
        ...(typeof source?.name === 'string' ? { name: source.name } : {}),
        format: imported.format,
        ...(typeof source?.importer === 'string' ? { importer: source.importer } : {}),
      },
      candidate: { id: candidate.id, label: candidate.label },
      score,
      meter: imported.meta.meter,
      durationSec: scoreDurationSeconds(score),
      breaks,
      annotations: [],
      segmentation: {
        mode: manual && !asProposed ? 'manual' : 'gap',
        gapBeats: phraseGapBeats,
        at: now,
      },
      ingest: { pipelineVersion: PIPELINE_VERSION, transpose, phraseGapBeats, createdAt: now },
      createdAt: now,
      updatedAt: now,
      manual: givenTempo === undefined ? {} : { tempo: true },
      diagnostics,
      variants: [],
    }),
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
  return beatNotesOfDoc(song.score).slice(phrase.first, phrase.last + 1)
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
  const lineNotes = song.notes.slice(phrase.first, phrase.last + 1)
  const lineLanguage = lineNotes.map((note) => normalizeLanguage(note.language)).find(Boolean)
  const effectiveLanguage = lineLanguage || normalizeLanguage(song.language) || DEFAULT_LANGUAGE
  const syllables = splitSyllables(trimmed, effectiveLanguage)
  const count = phrase.last - phrase.first + 1
  if (syllables.length !== count) {
    throw new Error(`line ${line} has ${count} note(s) but the new text has ${syllables.length} syllable(s); give exactly ${count}`)
  }
  const notes = song.notes.map((note) => ({ ...note }))
  for (let index = 0; index < count; index++) {
    const noteIndex = phrase.first + index
    const patch = { syllable: syllables[index] }
    if (notes[noteIndex].syllable !== syllables[index]) patch.pinyin = ''
    notes[noteIndex] = { ...notes[noteIndex], ...patch }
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
 * *after* the preceding operation. The result is a **variant**: a song whose
 * lines follow silence gaps re-proposes them at the stored gap because
 * operations move notes; a song with its own line structure (written with
 * `compose`, or breaks moved by hand) keeps that structure through the
 * operations, since re-deriving its lines at the gap would merge notes that
 * touch. The stored song's `lines` are never touched here.
 *
 * @param {import('./service.js').SvsService} service
 * @param {object} song Stored song.
 * @param {object[]} ops Operations, applied in order.
 * @returns {{ notes: SongNote[], lines: object[], changed: { notes: number, lines: number, operations: number } }}
 * @throws {Error} On an unknown operation or a rejected input.
 */
export function applyOps(service, song, ops) {
  /** @type {SongNote[]} */
  let notes = (song.score ? beatNotesOfDoc(song.score) : song.notes).map((note) => ({ ...note }))
  const gap = song.ingest?.phraseGapBeats ?? 1.5
  const keepsLines = (song.segmentation?.mode ?? 'gap') !== 'gap'
  let lines = song.lines

  for (const [index, op] of ops.entries()) {
    if (op === null || typeof op !== 'object') throw new Error(`operation ${index} must be an object`)
    const operation = service.operation(op.kind)
    const range = resolveRange(op.range, lines)
    const input = notes.map((note) => ({ ...note }))
    if (keepsLines) markLines(input, lines)
    const next = operation.apply({ notes: input, range, op, language: song.language })
    notes = assertNotes(next, `operation ${op.kind}`)
    if (notes.length === 0) throw new Error(`operation ${op.kind} removed every note`)
    lines = keepsLines ? carryLines(notes, gap) : segmentLines(notes, gap)
  }
  for (const note of notes) delete note[NOTE_LINE]

  return { notes, lines, changed: { notes: notes.length, lines: lines.length, operations: ops.length } }
}

/** Line index a note belongs to, carried through operations that clone notes. */
const NOTE_LINE = Symbol('line')

/**
 * Tag each note with the index of the line it belongs to.
 *
 * Operations rebuild note objects with `{ ...note }`, which copies own
 * enumerable symbols, so the tag survives to tell a line-preserving song which
 * line every note came from even after a `shift` reorders the score.
 *
 * @param {SongNote[]} notes Notes in current order; tagged in place.
 * @param {object[]} lines Line bounds partitioning those notes.
 */
function markLines(notes, lines) {
  let lineIndex = 0
  for (let index = 0; index < notes.length; index++) {
    while (lineIndex + 1 < lines.length && index > lines[lineIndex].last) lineIndex++
    notes[index][NOTE_LINE] = lineIndex
  }
}

/**
 * Rebuild a song's own lines after one operation.
 *
 * Lines are the runs of notes still sharing a source line: a line that lost
 * notes keeps its rest, a dropped line disappears, and a shift that moves a
 * whole line past its neighbours moves the line with it. When a note has no
 * tag (an operation created it) or one source line ends up split across
 * separated runs, the old structure no longer describes the score and the
 * silence gaps take over.
 *
 * @param {SongNote[]} notes Notes after the operation, still tagged.
 * @param {number} gap Silence in beats that starts a new line on fallback.
 * @returns {object[]}
 */
function carryLines(notes, gap) {
  /** @type {number[]} */
  const owner = []
  for (const note of notes) {
    const line = note[NOTE_LINE]
    if (line === undefined) return segmentLines(notes, gap)
    owner.push(line)
  }
  /** @type {number[]} */
  const breaks = []
  const seen = new Set([owner[0]])
  for (let index = 1; index < owner.length; index++) {
    if (owner[index] === owner[index - 1]) continue
    if (seen.has(owner[index])) return segmentLines(notes, gap)
    seen.add(owner[index])
    breaks.push(index)
  }
  return buildLines(notes, breaks)
}

/**
 * Resolve one syllable per note of a range, without compiling the request.
 *
 * Shared by `singPayload` and the tools: the tools need the expanded tokens
 * themselves (to persist confirmed syllables in sidecar caches, canvas notes
 * or fragments), and keeping one implementation here guarantees the alignment
 * they persist is the exact alignment the compiler sends.
 *
 * @param {SongNote[]} notes
 * @param {object[]} lines Line summaries derived from `score` + `breaks`.
 * @param {{ range?: string, lyrics?: { line: number, syllables: string, language?: string }[], syllables?: string, language?: string }} options
 * @returns {{ syllables: string[], languages: string[], range: { first: number, last: number, from: number, to: number } }}
 */
export function resolveSyllables(notes, lines, { range, lyrics, syllables, language } = {}) {
  const sel = resolveRange(range, lines)
  const where = range === undefined || range === '' ? 'the whole song' : `range ${range}`
  const requestLanguage = parseLanguageCode(language ?? '', { where: 'language', optional: true })
  const slice = notes.slice(sel.first, sel.last + 1)
  const storedLanguages = slice.map((note) => normalizeLanguage(note.language))
  if (lyrics === undefined) {
    return {
      ...flatResolved(syllables, slice.length, where, requestLanguage, storedLanguages),
      range: sel,
    }
  }
  return {
    ...lineSyllables(lyrics, lines, sel, where, requestLanguage, storedLanguages, notes),
    range: sel,
  }
}

/**
 * Project a song into a synth request.
 *
 * The pronunciation is an **input**, not something the provider may guess: the
 * caller supplies the syllables and those exact tokens are what the provider
 * sends. A hanzi token is refused here, because the SVS API resolves hanzi
 * through its own dictionary — which is exactly the polyphonic-character
 * ambiguity this argument exists to remove.
 *
 * Lyrics arrive one line at a time (`options.lyrics`). A line is the unit the
 * caller reads and a human can check: `svs lyrics show` prints each line's note
 * count, and a mismatch names the line that does not fit. `options.syllables`
 * takes the whole sequence at once, for a caller that already has it.
 *
 * The request is then compiled (`compileScore`): silence between the notes of
 * the range becomes explicit `SP` rests, a line boundary that falls in silence
 * becomes a phrase of its own, and `options.breatheAfter` turns the end of a
 * silence into an `AP` breath. The caller writes one syllable per note of the
 * song and never sees any of that.
 *
 * Language resolves per note: a line entry's `language` (this call) over a
 * stored `note.language`, over the request-level `options.language`. When the
 * effective language differs from the request level, that note carries its own
 * `language` into the request (mixed-language singing). Only zh-effective
 * tokens refuse hanzi; other languages pass tokens through untouched.
 *
 * @param {object} song
 * @param {SongNote[]} notes
 * @param {object[]} lines Line summaries derived from `score` + `breaks`.
 * @param {{ range?: string, lyrics?: { line: number, syllables: string, language?: string }[], syllables?: string, resolved?: { syllables: string[], languages: string[] }, breatheAfter?: number[], voice?: string, language?: string }} options
 *   `language` is the request-level short code (e.g. "zh", "en"); omitted keeps
 *   the legacy zh rules. `lyrics[].language` overrides it for that line, and a
 *   note's stored `language` overrides it for that note. `resolved` is an
 *   internal fast path for callers that already ran `resolveSyllables`.
 * @returns {import('./contracts.js').SynthesisRequest}
 * @throws {Error} When the lyrics are missing or do not fit the range, a breath
 *   has no silence to go in, or two notes of the range start at the same beat.
 */
export function singPayload(song, notes, lines, options) {
  const bpm = song.score?.tempo ?? song.bpm
  const range = resolveRange(options.range, lines)
  const where = options.range === undefined || options.range === '' ? 'the whole song' : `range ${options.range}`
  const slice = notes.slice(range.first, range.last + 1)
  const requestLanguage = parseLanguageCode(options.language ?? '', { where: 'language', optional: true })
  const parsed = options.resolved !== undefined
    ? { syllables: options.resolved.syllables, languages: options.resolved.languages }
    : resolveSyllables(notes, lines, {
        range: options.range,
        lyrics: options.lyrics,
        syllables: options.syllables,
        language: options.language,
      })
  const firstStart = slice[0].start
  // Each line goes to the service as a phrase of its own, so the silence before
  // a line is written here and never has to be sung. A cut only falls where the
  // score is silent: lines whose notes run on stay one phrase.
  const compiled = compileScore(slice.map((note, index) => {
    const { language: _stored, pinyin: _pinyin, ...plain } = note
    const language = parsed.languages[index]
    const override = language !== '' && language !== requestLanguage
    return {
      ...plain,
      syllable: parsed.syllables[index],
      ...(override ? { language } : {}),
      start: round(note.start - firstStart),
    }
  }), {
    first: range.first + 1,
    splitAfter: lines.slice(range.from, range.to).map((line) => line.first),
    maxRestBeats: (MAX_RENDERED_REST_SECONDS * bpm) / 60,
    breatheAfter: breathNumbers(options.breatheAfter, range, where),
    bpm,
  })
  return {
    notes: compiled.notes,
    segments: compiled.segments,
    lyrics: compiled.notes.map((note) => note.syllable).join(' '),
    bpm,
    meter: song.meter,
    ...(options.voice === undefined || options.voice === '' ? {} : { voice: options.voice }),
    ...(requestLanguage === '' ? {} : { language: requestLanguage }),
    timing: compiled.timing,
    ...(compiled.warnings.length === 0 ? {} : { warnings: compiled.warnings }),
  }
}

/**
 * Expand a line's syllable input onto the line's stored lyrics.
 *
 * A full-length input (one token per note) is kept as written, so the caller
 * can also move melisma `'-'` positions. An input with exactly one token per
 * singing slot (stored notes that are not `'-'`) is filled onto those slots
 * with every `'-'` staying where the line already has it: the caller does not
 * have to write or count melisma notes. Anything else returns `null` so the
 * caller can name the line in its error.
 *
 * @param {string[]} tokens Syllables the caller wrote for the line.
 * @param {string[]} template One stored syllable per note (`'-'` for melisma).
 * @returns {string[] | null} One syllable per note, or null on a count mismatch.
 */
export function expandSyllables(tokens, template) {
  const count = template.length
  if (tokens.length === 0 || count === 0) return null
  if (tokens.length === count) return tokens
  const slots = []
  for (let i = 0; i < count; i++) if (template[i] !== '-') slots.push(i)
  if (slots.length === count || tokens.length !== slots.length) return null
  if (tokens.includes('-')) return null
  const out = new Array(count).fill('-')
  slots.forEach((slot, k) => { out[slot] = tokens[k] })
  return out
}

/**
 * Turn per-line lyrics into one syllable per note of the range, resolving each
 * note's effective language.
 *
 * @param {{ line: number, syllables: string, language?: string }[]} entries
 * @param {object[]} lines Line summaries derived from `score` + `breaks`.
 * @param {{ first: number, last: number, from: number, to: number }} range
 * @param {string} where
 * @param {string} [requestLanguage] Request-level language, already normalized.
 * @param {string[]} [storedLanguages] Per-note stored language overrides of the slice.
 * @param {SongNote[]} [notes] The score's notes (same indexing as `lines`);
 *   gives each line its melisma template for slot-only input.
 * @returns {{ syllables: string[], languages: string[] }}
 * @throws {Error} Naming the line that is missing, repeated, outside the range
 *   or of the wrong length, or a zh line token holding a hanzi.
 */
function lineSyllables(entries, lines, range, where, requestLanguage = '', storedLanguages = [], notes = []) {
  if (!Array.isArray(entries)) throw new Error(`"lines" must be an array of { line, syllables }, one entry per line of ${where}`)
  /** @type {Map<number, { syllables: string, language?: string }>} */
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
    if (entry.language !== undefined && entry.language !== null && typeof entry.language !== 'string') {
      throw new Error(`line ${number} language must be a language code such as "zh" or "en" (got ${JSON.stringify(entry.language)})`)
    }
    given.set(number, entry)
  }
  const missing = []
  for (let line = range.from; line <= range.to; line++) if (!given.has(line)) missing.push(line)
  if (missing.length > 0) {
    throw new Error(`"lines" has no entry for line ${missing.join(', ')}; ${where} needs one entry per line (${range.from}-${range.to})`)
  }
  /** @type {string[]} */
  const out = []
  /** @type {string[]} */
  const languages = []
  for (let line = range.from; line <= range.to; line++) {
    const phrase = lines[line - 1]
    const count = phrase.last - phrase.first + 1
    const entry = given.get(line)
    const lineLanguage = parseLanguageCode(entry.language ?? '', { where: `line ${line} language`, optional: true })
    const tokens = parseSyllables(entry.syllables)
    const template = notes.length === 0
      ? Array.from({ length: count }, () => '')
      : notes.slice(phrase.first, phrase.last + 1).map((note) => note.syllable ?? '')
    const expanded = expandSyllables(tokens, template)
    if (expanded === null) {
      const slots = template.length === count ? template.filter((syllable) => syllable !== '-').length : count
      const choices = slots < count && slots > 0
        ? `${count} (one per note, "-" for melisma) or ${slots} (singing slots only, "-" filled in place)`
        : `${count} (one per note)`
      throw new Error(`line ${line} has ${count} note(s) but its "syllables" has ${tokens.length} syllable(s); give ${choices}`)
    }
    for (const [index, token] of expanded.entries()) {
      const noteIndex = phrase.first + index - range.first
      const language = lineLanguage || storedLanguages[noteIndex] || requestLanguage
      if (isZhLanguage(language) && HANZI.test(token)) {
        throw new Error(`line ${line} syllable ${index + 1} is ${JSON.stringify(token)}; the synth request carries these tokens verbatim, so write it as pinyin (for example "hang" for 行)`)
      }
      out.push(token)
      languages.push(language)
    }
  }
  return { syllables: out, languages }
}

/**
 * The whole syllable sequence, for a caller that already has it.
 *
 * @param {unknown} text Space-separated syllables, one per note.
 * @param {number} count How many notes the range has.
 * @param {string} where
 * @param {string} [requestLanguage] Request-level language, already normalized.
 * @param {string[]} [storedLanguages] Per-note stored language overrides of the slice.
 * @returns {{ syllables: string[], languages: string[] }}
 * @throws {Error} When the sequence is missing, of the wrong length, or holds a zh hanzi.
 */
function flatResolved(text, count, where, requestLanguage = '', storedLanguages = []) {
  const tokens = parseSyllables(text)
  if (tokens.length === 0) {
    throw new Error(`svs_sing needs "syllables" for ${where}: ${count} space-separated syllable(s), one per note (SP silences a note, AP makes it a breath)`)
  }
  if (tokens.length !== count) {
    throw new Error(`${where} has ${count} note(s) but the syllable sequence has ${tokens.length} syllable(s); give exactly ${count}`)
  }
  const languages = []
  for (const [index, token] of tokens.entries()) {
    const language = storedLanguages[index] || requestLanguage
    if (isZhLanguage(language) && HANZI.test(token)) {
      throw new Error(`syllable ${index + 1} is ${JSON.stringify(token)}; the synth request carries these tokens verbatim, so write that note as pinyin (for example "hang" for 行)`)
    }
    languages.push(language)
  }
  return { syllables: tokens, languages }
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
 * (which turns a lyric line into one token per hanzi for zh), this keeps each
 * token intact: the caller decides the pronunciation, spaces decide the
 * boundaries.
 *
 * @param {unknown} text
 * @returns {string[]} One token per note.
 */
function parseSyllables(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean)
}