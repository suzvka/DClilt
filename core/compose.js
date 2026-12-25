/**
 * Compose a new song from written notes.
 *
 * The library's other way in is a MIDI import, which measures a file. Here the
 * model (or a human on the CLI) writes the score itself: one entry per line in
 * `payload.lines`, each a whitespace-separated run of `pitch:beats` tokens
 * (`R:beats` for a rest). Notes are laid end to end on one monophonic timeline,
 * so a caller never computes `start` and two notes can never share a beat. A
 * line written without `lyrics` gets the default lyric on each of its notes,
 * so the stored score still has one syllable per note. `language` sets the
 * song default language (default "zh") and a line may override it, so one
 * song can mix languages; syllables split by character only on zh lines. The
 * result is an ordinary stored song — canonical `ScoreDoc` plus explicit
 * `breaks` — and every existing verb (song brief, lyrics, breaks, annotations,
 * svs edit, svs_sing) works on it unchanged.
 *
 * The song id derives from the score itself (title, tempo, meter, language and
 * lines with their notes/lyrics), so the same score written twice returns the
 * existing song instead of storing a copy. `intro` and per-line annotations are
 * metadata around that score and do not take part in the identity.
 *
 * @module svs/core/compose
 */

import { createHash } from 'node:crypto'
import { DOC_TICKS_PER_BEAT, docNotes, hydrateSong, scoreDurationSeconds, studioDocFromNotes } from './document.js'
import { MAX_INTRO, MAX_TITLE, getSong, putSong, readConfig } from './library.js'
import { pitchName, pitchNumber } from './midi.js'
import { MAX_ANNOTATION_TEXT, normalizeAnnotations } from './annotations.js'
import { PIPELINE_VERSION } from './score.js'
import { DEFAULT_LANGUAGE, HANZI, defaultLyricFor, isZhLanguage, normalizeLanguage, parseLanguageCode, splitSyllables } from './languages.js'
import { buildLines } from './lines.js'
import { MIN_REST_BEATS } from './compile.js'

/** Most lines one composed song may have. */
export const MAX_COMPOSE_LINES = 200
/** Most notes one composed song may hold. */
export const MAX_COMPOSE_NOTES = 2000
/** Most beats one token may span. */
const MAX_TOKEN_BEATS = 64
/** Notes shorter than this are refused, matching the MIDI importer. */
const MIN_TOKEN_BEATS = 1 / 64
/** Tempo bounds accepted from a caller. */
const MIN_BPM = 1
const MAX_BPM = 300
/** Typical singing range, matching the MIDI importer's diagnostic. */
const VOICE_LOW_MIDI = 36
const VOICE_HIGH_MIDI = 96

/**
 * @typedef {{ kind: 'note', midi: number, beats: number } | { kind: 'rest', beats: number }} ComposeEvent
 */

/**
 * Parse one line's note tokens.
 *
 * A token is a pitch (`C4`, `F#4`, `Bb3` or a MIDI number `0..127`) or `R`
 * for a rest, optionally followed by `:beats`. Beats may be a decimal or a
 * fraction like `1/2`; without one, a token lasts one beat. `SP` and `AP` are
 * refused on purpose: those are the singing tokens `svs_sing` takes per note,
 * not score notes.
 *
 * @param {unknown} text Whitespace-separated tokens.
 * @param {string} [where] Label used in error messages, e.g. "line 2".
 * @returns {ComposeEvent[]}
 * @throws {Error} On an empty line or an unreadable token.
 */
export function parseNoteTokens(text, where = 'the notes') {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error(`${where} has no notes; write tokens like "C4:1 D4:0.5 R:1"`)
  }
  const events = []
  for (const token of text.trim().split(/\s+/)) {
    const colon = token.indexOf(':')
    const pitchPart = colon === -1 ? token : token.slice(0, colon)
    const beatsPart = colon === -1 ? '1' : token.slice(colon + 1)
    if (pitchPart === '' || beatsPart === '') {
      throw new Error(`${where}: ${JSON.stringify(token)} is not "pitch:beats" (for example "C4:1" or "R:1")`)
    }
    const beats = parseBeats(beatsPart, where, token)
    if (/^(?:R|rest)$/i.test(pitchPart)) {
      events.push({ kind: 'rest', beats })
      continue
    }
    if (/^(?:SP|AP)$/i.test(pitchPart)) {
      throw new Error(`${where}: ${JSON.stringify(token)} begins with ${pitchPart.toUpperCase()}, which is a singing token for svs_sing, not a score note; write R for a rest or a pitch like C4`)
    }
    let midi
    if (/^\d+$/.test(pitchPart)) {
      midi = Number(pitchPart)
      if (midi > 127) throw new Error(`${where}: ${JSON.stringify(token)} is MIDI ${midi}; notes run from 0 to 127`)
    } else {
      midi = pitchNumber(pitchPart)
      if (midi === undefined || midi < 0 || midi > 127) {
        throw new Error(`${where}: ${JSON.stringify(token)} is not a pitch (use a scientific name like C4, F#4, Bb3, a MIDI number 0-127, or R for a rest)`)
      }
    }
    events.push({ kind: 'note', midi, beats })
  }
  return events
}

/**
 * @param {string} text
 * @param {string} where
 * @param {string} token
 * @returns {number}
 */
function parseBeats(text, where, token) {
  let beats
  const fraction = /^(\d+)\/(\d+)$/.exec(text)
  if (fraction !== null) {
    const numerator = Number(fraction[1])
    const denominator = Number(fraction[2])
    if (denominator === 0) throw new Error(`${where}: ${JSON.stringify(token)} has a zero denominator`)
    beats = numerator / denominator
  } else {
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
      throw new Error(`${where}: ${JSON.stringify(token)} has an unreadable duration ${JSON.stringify(text)}; write beats like 1, 0.5 or 1/2`)
    }
    beats = Number(text)
  }
  if (!Number.isFinite(beats) || beats <= 0) {
    throw new Error(`${where}: ${JSON.stringify(token)} needs a positive number of beats (got ${JSON.stringify(text)})`)
  }
  if (beats > MAX_TOKEN_BEATS) {
    throw new Error(`${where}: ${JSON.stringify(token)} lasts ${beats} beats; one token may last at most ${MAX_TOKEN_BEATS}`)
  }
  if (beats < MIN_TOKEN_BEATS) {
    throw new Error(`${where}: ${JSON.stringify(token)} lasts ${beats} beat(s); the shortest token is 1/64 beat`)
  }
  return beats
}

/**
 * Validate and materialize a compose payload into a song record, without storing it.
 *
 * Every rule is checked before a record exists, so a rejected payload leaves
 * the library untouched and its message tells the caller which line or field
 * to fix.
 *
 * @param {unknown} payload `{ title, bpm?, meter?, language?, intro?, lines: [{ notes, lyrics?, language?, annotation? }] }`
 * @returns {{ record: object, warnings: string[] }}
 * @throws {Error} On a missing field, an unreadable token, a lyric mismatch, a rest before the first note or after the last one, or a broken limit.
 */
export function buildComposedSong(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('compose needs an object like { title, bpm, lines: [{ notes, lyrics }] }')
  }
  const input = /** @type {Record<string, any>} */ (payload)
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') throw new Error('compose needs a non-empty title')
  if (title.length > MAX_TITLE) throw new Error(`a title is at most ${MAX_TITLE} characters (got ${title.length})`)

  let bpm = 120
  if (input.bpm !== undefined && input.bpm !== null && input.bpm !== '') {
    const value = Number(input.bpm)
    if (!Number.isFinite(value) || value < MIN_BPM || value > MAX_BPM) {
      throw new Error(`bpm must be a number within ${MIN_BPM}..${MAX_BPM} (got ${JSON.stringify(input.bpm)})`)
    }
    bpm = Math.max(1, Math.round(value))
  }
  const meter = parseMeter(input.meter)
  let songLanguage = DEFAULT_LANGUAGE
  if (input.language !== undefined && input.language !== null) {
    if (typeof input.language !== 'string') throw new Error('language must be a language code such as "zh" or "en"')
    if (input.language.trim() !== '') songLanguage = parseLanguageCode(input.language, { where: 'language' })
  }
  let languageGiven = songLanguage !== DEFAULT_LANGUAGE

  let intro = ''
  if (input.intro !== undefined && input.intro !== null) {
    if (typeof input.intro !== 'string') throw new Error('intro must be a string')
    intro = input.intro.trim()
    if (intro.length > MAX_INTRO) throw new Error(`an intro is at most ${MAX_INTRO} characters (got ${intro.length})`)
  }

  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new Error('compose needs "lines": at least one { notes, lyrics? } entry')
  }
  if (input.lines.length > MAX_COMPOSE_LINES) {
    throw new Error(`a composed song holds at most ${MAX_COMPOSE_LINES} lines (got ${input.lines.length})`)
  }

  /** @type {string[]} */
  const warnings = []
  /** @type {object[]} */
  const docNotes = []
  /** @type {number[]} */
  const breaks = []
  /** @type {object[]} */
  const annotationInputs = []
  /** @type {{ notes: string[], lyrics: string[], language?: string }[]} */
  const canonicalLines = []
  let cursor = 0
  let noteCount = 0
  let lyricNoteCount = 0

  input.lines.forEach((entry, index) => {
    const where = `line ${index + 1}`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${where} must be an object like { notes: "C4:1 D4:1", lyrics: "晚 风" }`)
    }
    if (index > 0) breaks.push(docNotes.length)
    const events = parseNoteTokens(entry.notes, `${where} notes`)
    if (events.length > MAX_COMPOSE_NOTES) {
      throw new Error(`${where} holds more than ${MAX_COMPOSE_NOTES} tokens`)
    }
    if (index === 0 && events[0].kind === 'rest') {
      throw new Error('line 1 starts with a rest; a rest before the first note is not sung and is dropped — start line 1 with a note')
    }
    if (index === input.lines.length - 1 && events[events.length - 1].kind === 'rest') {
      throw new Error('the last line ends with a rest; nothing follows the final note — remove the trailing rest')
    }
    const lineNotes = events.filter((event) => event.kind === 'note')
    if (lineNotes.length === 0) throw new Error(`${where} has only rests; every line needs at least one note`)

    let lineLanguage = ''
    if (entry.language !== undefined && entry.language !== null && entry.language !== '') {
      if (typeof entry.language !== 'string') throw new Error(`${where} language must be a language code such as "zh" or "en"`)
      lineLanguage = parseLanguageCode(entry.language, { where: `${where} language` })
      languageGiven = true
    }
    const effectiveLanguage = lineLanguage || songLanguage

    /** @type {string[] | null} */
    let givenSyllables = null
    if (entry.lyrics !== undefined && entry.lyrics !== null) {
      if (typeof entry.lyrics !== 'string') throw new Error(`${where} lyrics must be a string`)
      const text = entry.lyrics.trim()
      if (text !== '') {
        givenSyllables = splitSyllables(text, effectiveLanguage)
        if (givenSyllables.length !== lineNotes.length) {
          throw new Error(`${where} has ${lineNotes.length} note(s) but "lyrics" has ${givenSyllables.length} syllable(s); give exactly ${lineNotes.length}, one per note`)
        }
      }
    }
    // A line written without lyrics still needs one syllable per note: the
    // default keeps every created score complete for song brief and singing.
    const syllables = givenSyllables === null
      ? lineNotes.map(() => defaultLyricFor(effectiveLanguage))
      : givenSyllables

    let annotationText = ''
    if (entry.annotation !== undefined && entry.annotation !== null) {
      if (typeof entry.annotation !== 'string') throw new Error(`${where} annotation must be a string`)
      annotationText = entry.annotation.trim()
      if (annotationText !== '') {
        if (/[\r\n]/.test(annotationText)) throw new Error(`${where} annotation must be one line`)
        if (annotationText.length > MAX_ANNOTATION_TEXT) {
          throw new Error(`${where} annotation is ${annotationText.length} characters; keep it to ${MAX_ANNOTATION_TEXT} or fewer`)
        }
        annotationInputs.push({ line: index + 1, kind: 'sing', text: annotationText })
      }
    }

    /** @type {string[]} */
    const canonical = []
    let syllableIndex = 0
    for (const event of events) {
      const ticks = Math.max(1, Math.round(event.beats * DOC_TICKS_PER_BEAT))
      if (event.kind === 'rest') {
        if (event.beats < MIN_REST_BEATS) {
          warnings.push(`${where}: a rest of ${round3(event.beats)} beat(s) is shorter than a sixteenth and is sung as an extended note instead`)
        }
        cursor += ticks
        canonical.push(`r:${round6(event.beats)}`)
        continue
      }
      noteCount += 1
      if (noteCount > MAX_COMPOSE_NOTES) {
        throw new Error(`a composed song holds at most ${MAX_COMPOSE_NOTES} notes`)
      }
      const id = `n${noteCount}`
      const lyric = syllables[syllableIndex]
      syllableIndex += 1
      if (givenSyllables !== null) lyricNoteCount += 1
      docNotes.push({
        id, start: cursor, length: ticks, midi: event.midi, lyric, pinyin: '', groupId: id,
        ...(effectiveLanguage !== songLanguage ? { language: effectiveLanguage } : {}),
      })
      cursor += ticks
      canonical.push(`n:${event.midi}:${round6(event.beats)}`)
    }
    canonicalLines.push({
      notes: canonical, lyrics: syllables,
      ...(effectiveLanguage !== songLanguage ? { language: effectiveLanguage } : {}),
    })
  })

  if (noteCount === 0) throw new Error('compose produced no notes; every line needs at least one note')

  const lowMidi = docNotes.reduce((min, note) => Math.min(min, note.midi), 127)
  const highMidi = docNotes.reduce((max, note) => Math.max(max, note.midi), 0)
  if (lowMidi < VOICE_LOW_MIDI || highMidi > VOICE_HIGH_MIDI) {
    warnings.push(`range ${pitchName(lowMidi)}–${pitchName(highMidi)} is outside a typical singing voice`)
  }

  const annotations = annotationInputs.length === 0 ? [] : normalizeAnnotations(annotationInputs, input.lines.length)
  const score = studioDocFromNotes(docNotes, {
    name: title,
    tempo: bpm,
    ticksPerBeat: DOC_TICKS_PER_BEAT,
    language: songLanguage,
  })
  const identity = createHash('sha256')
    .update(JSON.stringify({
      title, bpm, meter,
      ...(songLanguage !== DEFAULT_LANGUAGE ? { language: songLanguage } : {}),
      lines: canonicalLines,
    }))
    .digest('hex')
  const config = readConfig()
  const now = new Date().toISOString()
  const record = hydrateSong({
    id: `sq_${identity.slice(0, 10)}`,
    title,
    intro,
    language: songLanguage,
    source: { format: 'composed', name: 'written', bytes: 0, importer: 'composed' },
    candidate: { id: 'composed', label: 'written' },
    score,
    meter,
    durationSec: scoreDurationSeconds(score),
    breaks,
    annotations,
    segmentation: { mode: 'composed', gapBeats: config.phraseGapBeats, at: now },
    ingest: { pipelineVersion: PIPELINE_VERSION, phraseGapBeats: config.phraseGapBeats, createdAt: now },
    createdAt: now,
    updatedAt: now,
    manual: {
      lines: true,
      ...(lyricNoteCount > 0 ? { lyrics: true } : {}),
      ...(languageGiven ? { languages: true } : {}),
      ...(annotations.length > 0 ? { annotations: true } : {}),
    },
    diagnostics: [],
    variants: [],
  })
  return { record, warnings }
}

/**
 * Write a new song into the library.
 *
 * The same score and title always derive the same id: a repeated call returns
 * the stored song with `created: false` instead of storing a copy. Changing the
 * notes, lyrics, title, tempo or meter changes the id and creates a new song;
 * changing an existing song is what the edit verbs and `svs edit` are for.
 *
 * @param {unknown} payload See {@link buildComposedSong}.
 * @returns {{ song: object, created: boolean, warnings: string[] }}
 * @throws {Error} On any payload rule the builder rejects.
 */
export function compose(payload) {
  const { record, warnings } = buildComposedSong(payload)
  const existing = getSong(record.id)
  if (existing !== undefined) return { song: existing, created: false, warnings }
  putSong(record)
  return { song: record, created: true, warnings }
}

/**
 * The tool-shaped result of one compose call.
 *
 * @param {{ song: any, created: boolean, warnings: string[] }} result
 * @returns {{ songId: string, title: string, notes: number, lines: number, durationSec: number, created: boolean, warning?: string }}
 */
export function composeSummary({ song, created, warnings }) {
  return {
    songId: song.id,
    title: song.title,
    notes: song.score !== undefined ? docNotes(song.score).length : (song.noteCount ?? song.notes?.length ?? 0),
    lines: Array.isArray(song.lines)
      ? song.lines.length
      : (song.noteCount === 0 ? 0 : (Array.isArray(song.breaks) ? song.breaks.length + 1 : 0)),
    durationSec: song.durationSec,
    created,
    ...(warnings.length === 0 ? {} : { warning: warnings.join(' ') }),
  }
}

/**
 * One-screen text form shared by the tool and the CLI.
 *
 * @param {{ songId: string, title: string, notes: number, lines: number, durationSec: number, created: boolean, warning?: string }} value
 * @returns {string}
 */
export function renderComposed(value) {
  const size = `${value.lines} line${value.lines === 1 ? '' : 's'}, ${value.notes} note${value.notes === 1 ? '' : 's'}, ${value.durationSec.toFixed(1)}s`
  const head = value.created
    ? `Wrote ${value.songId} "${value.title}" — ${size}.`
    : `${value.songId} "${value.title}" already holds this score (${size}); nothing new was stored — edit it instead of composing it again.`
  const warning = value.warning === undefined ? '' : `\nWarning: ${value.warning}`
  return `${head}${warning}\nNext: svs song brief ${value.songId} for the range and syllable counts, then svs_sing with one syllable per note (language defaults to the song's).`
}

/**
 * Build an in-memory score for direct `svs_sing({ notes, syllables })` calls.
 *
 * Tokens follow the same `pitch:beats` / `R:beats` grammar as `compose`, one
 * non-rest note per explicit syllable token (melisma is written as `'-'`, not
 * filled in — there is no template to fill from). Nothing is written to the
 * library or to a session canvas.
 *
 * @param {{ notes?: string, syllables?: string, bpm?: number, language?: string, meter?: [number, number] | string }} input
 * @returns {{ song: object, notes: import('./contracts.js').SongNote[], lines: object[], resolved: { syllables: string[], languages: string[] } }}
 */
export function buildInlineScore({ notes: text, syllables: syllableText, bpm = 90, language = DEFAULT_LANGUAGE, meter = [4, 4] } = {}) {
  const tempo = Number(bpm)
  if (!Number.isFinite(tempo) || tempo < 30 || tempo > 300) {
    throw new Error(`bpm must be a number between 30 and 300 (got ${JSON.stringify(bpm)})`)
  }
  const parsedMeter = parseMeter(meter)
  const lang = parseLanguageCode(normalizeLanguage(language) || DEFAULT_LANGUAGE, { where: 'language' })
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('notes 需要非空的 "pitch:beats" 音符串，例如 "C4:1 D4:0.5 R:0.5 E4:1"，可换行分句')
  }
  const tokens = String(syllableText ?? '').trim().split(/\s+/).filter(Boolean)
  const rawLines = String(text).replace(/\r\n/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean)
  /** @type {{ midi: number, pitch: string, start: number, dur: number }[]} */
  const rawNotes = []
  const breaks = []
  let cursor = 0
  for (const [lineIndex, rawLine] of rawLines.entries()) {
    const events = parseNoteTokens(rawLine, `notes 第 ${lineIndex + 1} 行`)
    const before = rawNotes.length
    for (const event of events) {
      if (event.kind === 'rest') {
        cursor = round6(cursor + event.beats)
        continue
      }
      rawNotes.push({ midi: event.midi, pitch: pitchName(event.midi), start: round6(cursor), dur: round6(event.beats) })
      cursor = round6(cursor + event.beats)
    }
    if (rawNotes.length === before) throw new Error(`notes 第 ${lineIndex + 1} 行没有音符（R 只是休止）`)
    if (before > 0) breaks.push(before)
  }
  if (tokens.length !== rawNotes.length) {
    throw new Error(`notes 有 ${rawNotes.length} 个音符（R 休止不占音节），但 syllables 有 ${tokens.length} 个 token；直接输入模式须每个非 R 音符一个 token（含拖音 "-"，SP 静音，AP 气口）`)
  }
  for (const [index, token] of tokens.entries()) {
    if (isZhLanguage(lang) && HANZI.test(token)) {
      throw new Error(`syllables 第 ${index + 1} 个 token 是汉字 ${JSON.stringify(token)}；演唱音节须显式给出（zh 写无声调拼音，如 "hang"；en 写英文音节）`)
    }
    if (index === 0 && token === '-') {
      throw new Error('syllables 第一个 token 不能是拖音 "-"；第一个音符需要一个发声音节')
    }
  }
  let groupSerial = 0
  const notes = rawNotes.map((note, index) => {
    const token = tokens[index]
    if (token !== '-') groupSerial += 1
    return { ...note, syllable: token, pinyin: '', groupId: `g${groupSerial}` }
  })
  const song = { id: 'inline', title: '即时旋律', bpm: Math.round(tempo), meter: parsedMeter, language: lang }
  return {
    song,
    notes,
    lines: buildLines(notes, breaks),
    resolved: { syllables: tokens, languages: tokens.map(() => lang) },
  }
}

/**
 * @param {unknown} value `"4/4"` or `[4, 4]`.
 * @returns {[number, number]}
 */
export function parseMeter(value) {
  if (value === undefined || value === null || value === '') return [4, 4]
  let numerator
  let denominator
  if (typeof value === 'string') {
    const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(value)
    if (match === null) throw new Error(`meter ${JSON.stringify(value)} is not "4/4"`)
    numerator = Number(match[1])
    denominator = Number(match[2])
  } else if (Array.isArray(value) && value.length === 2) {
    numerator = Number(value[0])
    denominator = Number(value[1])
  } else {
    throw new Error('meter must be a string like "4/4" or a [numerator, denominator] pair')
  }
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || numerator < 1 || denominator < 1) {
    throw new Error(`meter must be two positive whole numbers, like "4/4" (got ${JSON.stringify(value)})`)
  }
  return [numerator, denominator]
}

/** @param {number} value @returns {number} */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @param {number} value @returns {number} */
function round6(value) {
  return Math.round(value * 1_000_000) / 1_000_000
}
