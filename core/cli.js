/**
 * The `svs` command line — the one surface the agent drives.
 *
 * A song library is a place, not a set of typed arguments: listing, renaming,
 * copying, reading lyrics by line and rewriting them are all naturally verbs.
 * One tool that takes a command string therefore replaces a dozen schema
 * branches, and the same router can serve a real shell (`bin/svs.mjs`), an HTTP
 * adapter or a chat base that only forwards text.
 *
 * Writing rules, in order of how much they matter:
 *
 * - **Lines are 1-based.** `--lines 1,3-5` is exactly what a person counts.
 * - **Lyrics are notes.** A line's text is the concatenation of its notes'
 *   syllables, so an edit writes notes; a syllable/note mismatch is refused
 *   rather than padded, because such a line cannot be sung.
 * - **Annotations are hints.** A line may carry one-line performance or
 *   section notes; they are stored on the document and printed by `lyrics
 *   show`, but they never reach the synth service.
 * - **An update is atomic.** Every `# START_UPDATE` block is parsed and checked
 *   before anything is written, so a bad block leaves the song untouched.
 *
 * @module svs/core/cli
 */

import { readConfig, readSource } from './library.js'
import {
  copySong, findVariant, listSongs, removeSong, requireSong, updateSong, MAX_INTRO, MAX_TITLE,
} from './library.js'
import { applyOps, durationSeconds, notesOfLine, parseLines, setLineLyrics, splitSyllables, breakPositionsAtGaps, buildLines } from './score.js'
import { MIN_REST_BEATS } from './compile.js'
import { editSong } from './editing.js'
import {
  ANNOTATION_KINDS, annotationsForLine, annotationCount, annotationKindLabel,
  normalizeAnnotations,
} from './annotations.js'

/**
 * Split a command string into tokens.
 *
 * Whitespace separates; single or double quotes group; a backslash escapes the
 * next character inside or outside quotes. Nothing is expanded and no shell is
 * involved, so a token can never become a flag by accident.
 * @param {string} text
 * @returns {string[]}
 * @throws {Error} On an unterminated quote.
 */
export function tokenize(text) {
  /** @type {string[]} */
  const tokens = []
  let current = ''
  let started = false
  /** @type {string | null} */
  let quote = null
  const input = String(text ?? '')
  for (let index = 0; index < input.length; index++) {
    const char = input[index]
    if (quote !== null) {
      if (char === '\\' && index + 1 < input.length) {
        current += input[index + 1]
        index++
        continue
      }
      if (char === quote) {
        quote = null
        continue
      }
      current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (/\s/.test(char)) {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (quote !== null) throw new Error(`${quote} is not closed`)
  if (started) tokens.push(current)
  return tokens
}

/**
 * @param {string[]} tokens
 * @returns {{ positional: string[], flags: Map<string, string | true> }}
 */
export function parseTokens(tokens) {
  /** @type {string[]} */
  const positional = []
  /** @type {Map<string, string | true>} */
  const flags = new Map()
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === '--') {
      positional.push(...tokens.slice(index + 1))
      break
    }
    if (token.startsWith('--')) {
      const body = token.slice(2)
      if (body === '') throw new Error('"--" needs a name')
      const equals = body.indexOf('=')
      if (equals !== -1) {
        flags.set(body.slice(0, equals), body.slice(equals + 1))
        continue
      }
      const next = tokens[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(body, next)
        index++
      } else {
        flags.set(body, true)
      }
      continue
    }
    positional.push(token)
  }
  return { positional, flags }
}

/**
 * Run one command line.
 *
 * @param {string} command
 * @param {string | undefined} input stdin (only `lyrics update` reads it)
 * @param {{ service: import('./service.js').SvsService }} options
 * @returns {{ output: string }} Text ready for a model or a terminal.
 * @throws {Error} On a usage error or a rule the command breaks.
 */
export function runCli(command, input, { service }) {
  return runArgv(tokenize(command), input, { service })
}

/**
 * Run already-split arguments — what a real shell process hands over.
 * @param {string[]} tokens
 * @param {string | undefined} input
 * @param {{ service: import('./service.js').SvsService }} options
 * @returns {{ output: string }}
 */
export function runArgv(tokens, input, { service }) {
  if (tokens.length === 0) return { output: helpText() }
  const { positional, flags } = parseTokens(tokens)
  const [group, verb, ...rest] = positional

  if (group === 'help' || group === '--help' || group === '-h') return { output: helpText() }

  if (group === 'caps') {
    if (service === undefined) throw new Error('caps needs the service')
    return { output: renderCaps(service) }
  }

  if (group === 'song') {
    switch (verb) {
      case 'list': return { output: songList(flags) }
      case 'show': return { output: songShow(rest[0], flags) }
      case 'rename': return { output: songRename(rest, flags) }
      case 'intro': return { output: songIntro(rest, flags) }
      case 'copy': return { output: songCopy(rest[0], flags) }
      case 'breaks': return { output: songBreaks(rest, flags) }
      case 'retime': return { output: songRetime(rest[0], service) }
      case 'delete': return { output: songDelete(rest[0], flags) }
      default: throw new Error(`unknown "song" command${verb === undefined ? '' : ` ${JSON.stringify(verb)}`}; try "svs help"`)
    }
  }

  if (group === 'lyrics') {
    switch (verb) {
      case 'show': return { output: lyricsShow(rest[0], flags, service) }
      case 'update': return { output: lyricsUpdate(rest[0], input, flags) }
      default: throw new Error(`unknown "lyrics" command${verb === undefined ? '' : ` ${JSON.stringify(verb)}`}; try "svs help"`)
    }
  }

  if (group === 'notes') {
    switch (verb) {
      case 'show': return { output: notesShow(rest[0], flags, service) }
      default: throw new Error(`unknown "notes" command${verb === undefined ? '' : ` ${JSON.stringify(verb)}`}; try "svs help"`)
    }
  }

  if (group === 'annotations' || group === 'annotation') {
    switch (verb) {
      case 'show': return { output: annotationsShow(rest[0], flags) }
      case 'add': return { output: annotationsAdd(rest, flags) }
      case 'update': return { output: annotationsUpdate(rest, flags) }
      case 'remove': return { output: annotationsRemove(rest, flags) }
      case 'delete': return { output: annotationsRemove(rest, flags) }
      case 'clear': return { output: annotationsClear(rest[0], flags) }
      default: throw new Error(`unknown "annotations" command${verb === undefined ? '' : ` ${JSON.stringify(verb)}`}; try "svs help"`)
    }
  }

  throw new Error(`unknown command ${JSON.stringify(group)}; try "svs help"`)
}

/* ------------------------------------------------------------------ commands */

/** @param {Map<string, any>} flags */
function songList(flags) {
  const limit = numberFlag(flags, 'limit', 20)
  const songs = listSongs()
  const shown = songs.slice(0, limit)
  const rows = shown.map((song) => ({
    id: song.id,
    title: song.title,
    lines: String(song.lines.length),
    notes: String(song.notes.length),
    ann: String(annotationCount(song)),
    intro: song.intro === '' ? '' : truncate(song.intro, 60),
  }))
  if (jsonWanted(flags)) {
    return json({
      songs: shown.map((song) => ({
        id: song.id,
        title: song.title,
        intro: song.intro,
        lines: song.lines.length,
        notes: song.notes.length,
        annotations: annotationCount(song),
        durationSec: song.durationSec,
        createdAt: song.createdAt,
      })),
      total: songs.length,
    })
  }
  if (shown.length === 0) return 'No songs learned yet.'
  const text = [table(['ID', 'TITLE', 'LINES', 'NOTES', 'ANN', 'INTRO'], rows)]
  if (songs.length > shown.length) text.push(`(+${songs.length - shown.length} more; use --limit)`)
  return text.join('\n')
}

/**
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 */
function songShow(id, flags) {
  const song = requireSong(needId(id, 'song show <id>'))
  if (jsonWanted(flags)) return json(summaryOf(song))
  return [
    `${song.title} (${song.id})`,
    `  lines: ${song.lines.length}   notes: ${song.notes.length}   duration: ${song.durationSec.toFixed(1)}s   bpm: ${song.bpm}   meter: ${song.meter.join('/')}`,
    `  source: ${song.source?.name ?? '?'} (${song.source?.format ?? '?'}, line ${song.candidate?.label ?? '?'})`,
    `  segmentation: ${song.segmentation?.mode ?? 'gap'}${song.segmentation?.mode === 'gap' ? ` at ${song.segmentation.gapBeats} beats` : ' (breaks moved by hand)'}`,
    `  created: ${song.createdAt}   updated: ${song.updatedAt}`,
    `  intro: ${song.intro === '' ? '(none)' : song.intro}`,
    `  annotations: ${annotationCount(song)}`,
    ...(song.annotations ?? []).map((annotation) => (
      `    line ${annotation.line} [${annotationKindLabel(annotation.kind)}] ${truncate(annotation.text, 80)}`
    )),
    ...(Array.isArray(song.variants) && song.variants.length === 0 ? [] : [`  variants: ${(song.variants ?? []).map((variant) => variant.id).join(', ')}`]),
  ].join('\n')
}

/**
 * @param {string[]} args
 * @param {Map<string, any>} flags
 */
function songRename(args, flags) {
  const id = needId(args[0], 'song rename <id> <new title>')
  const title = args.slice(1).join(' ').trim()
  if (title === '') throw new Error('song rename needs a new title')
  if (title.length > MAX_TITLE) throw new Error(`a title is at most ${MAX_TITLE} characters (got ${title.length})`)
  const song = updateSong(id, (record) => {
    record.title = title
    record.manual = { ...(record.manual ?? {}), title: true }
  })
  return jsonWanted(flags) ? json({ id: song.id, title: song.title }) : `Renamed ${song.id} to "${song.title}".`
}

/**
 * @param {string[]} args
 * @param {Map<string, any>} flags
 */
function songIntro(args, flags) {
  const id = needId(args[0], 'song intro <id> <intro>')
  const intro = args.slice(1).join(' ').trim()
  if (intro.length > MAX_INTRO) throw new Error(`an intro is at most ${MAX_INTRO} characters (got ${intro.length})`)
  const song = updateSong(id, (record) => {
    record.intro = intro
    record.manual = { ...(record.manual ?? {}), intro: true }
  })
  return jsonWanted(flags)
    ? json({ id: song.id, intro: song.intro })
    : intro === '' ? `Cleared the intro of ${song.id}.` : `Updated the intro of ${song.id} (${intro.length} characters).`
}

/**
 * Read or replace the line breaks of a song.
 *
 * Positions are 1-based note numbers: "5,9" means line 2 starts at note 5 and
 * line 3 at note 9. The panel sends 0-based break indices; the conversion lives
 * here so a human (or a model) never has to count from zero. This is the same
 * document edit the panel performs, so a base without a panel keeps the
 * capability.
 *
 * @param {string[]} args
 * @param {Map<string, any>} flags
 */
function songBreaks(args, flags) {
  const id = needId(args[0], 'song breaks <id> [<note>,... | --gap <beats> | --none]')
  const song = requireSong(id)
  const positions = args.slice(1).join(' ').trim()
  const gapFlag = flags.get('gap')
  const none = flags.get('none') === true || flags.get('clear') === true
  const chosen = [positions !== '', gapFlag !== undefined, none].filter(Boolean).length
  if (chosen > 1) throw new Error('choose one of: note positions, --gap <beats>, or --none')
  if (chosen === 0) return describeBreaks(song, flags)

  /** @type {number[]} */
  let breaks
  if (none) {
    breaks = []
  } else if (gapFlag !== undefined) {
    const gap = Number(gapFlag)
    if (!Number.isFinite(gap) || gap <= 0) throw new Error('--gap must be a positive number of beats')
    breaks = breakPositionsAtGaps(song.notes, gap)
  } else {
    breaks = parseBreakPositions(positions, song.notes.length)
  }

  if (flags.get('dry-run') === true) {
    return describeBreaks({ ...song, lines: buildLines(song.notes, breaks) }, flags)
  }
  editSong(id, { breaks })
  return describeBreaks(requireSong(id), flags)
}

/**
 * @param {string} spec Comma- or space-separated 1-based note numbers.
 * @param {number} noteCount
 * @returns {number[]} 0-based break indices for `buildLines`.
 */
function parseBreakPositions(spec, noteCount) {
  const parts = String(spec).split(/[,\s]+/).filter(Boolean)
  if (parts.length === 0) throw new Error('give the note numbers where lines start, e.g. "song breaks <id> 5,9"')
  /** @type {number[]} */
  const positions = []
  for (const part of parts) {
    if (!/^\d+$/.test(part)) throw new Error(`${JSON.stringify(part)} is not a note number`)
    const position = Number(part)
    if (position < 2 || position > noteCount) {
      throw new Error(`a line cannot start at note ${position}; choose 2..${noteCount} (note 1 always starts line 1)`)
    }
    if (!positions.includes(position)) positions.push(position)
  }
  return positions.sort((a, b) => a - b).map((position) => position - 1)
}

/**
 * @param {any} song
 * @param {Map<string, any>} flags
 */
function describeBreaks(song, flags) {
  const lines = song.lines.map((line) => ({
    line: line.i,
    first: line.first + 1,
    last: line.last + 1,
    notes: line.notes,
    lyric: line.lyric,
  }))
  const breaks = lines.slice(1).map((line) => line.first)
  if (jsonWanted(flags)) return json({ id: song.id, title: song.title, lines, breaks })
  const where = breaks.length === 0 ? 'one line' : `breaks before note ${breaks.join(', ')}`
  return [
    `${song.title} (${song.id}) — ${lines.length} line(s), ${where}`,
    ...lines.map((entry) => `${entry.line}│ notes ${entry.first}-${entry.last}  ${entry.lyric === '' ? '(no lyrics)' : entry.lyric}`),
  ].join('\n')
}

/**
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 */
function songCopy(id, flags) {
  const source = needId(id, 'song copy <id> [--title <title>]')
  const title = typeof flags.get('title') === 'string' ? String(flags.get('title')) : undefined
  if (title !== undefined && title.trim().length > MAX_TITLE) throw new Error(`a title is at most ${MAX_TITLE} characters`)
  const copy = copySong(source, title === undefined ? {} : { title })
  return jsonWanted(flags)
    ? json({ id: copy.id, title: copy.title, copiedFrom: copy.copiedFrom.songId })
    : `Copied ${source} to ${copy.id} "${copy.title}".`
}

/**
 * Re-derive a song's tempo from the score bytes it was imported from.
 *
 * Tempo lives on the song, not in the notes (which stay on a beat grid), so a
 * wrong bpm only shows up as wrong playback speed. Older imports took the first
 * tempo entry of a list seeded with 120, so files whose real tempo sat on the
 * same tick were stored as 120; this recomputes them without re-importing.
 *
 * @param {string | undefined} id
 * @param {import('./service.js').SvsService} service
 */
function songRetime(id, service) {
  const target = needId(id, 'song retime <id>')
  const song = requireSong(target)
  const sha = song.source?.sha256
  if (typeof sha !== 'string' || sha === '') throw new Error(`${target} has no stored source, so its tempo cannot be re-derived; import the file again`)
  let bytes
  try {
    bytes = readSource(sha)
  } catch {
    throw new Error(`the source of ${target} is missing from the library; upload the file again`)
  }
  const { imported } = service.import(bytes, { name: song.source?.name ?? 'source' })
  const bpm = Math.max(1, Math.round(imported.meta.bpm))
  const before = song.bpm
  const updated = updateSong(target, (record) => {
    record.bpm = bpm
    record.meter = imported.meta.meter
    record.durationSec = durationSeconds(record.notes, bpm)
    record.tempo = { at: new Date().toISOString(), fromBpm: before, toBpm: bpm }
  })
  return before === bpm
    ? `${target} already uses ${bpm} BPM (${updated.durationSec}s).`
    : `Retimed ${target}: ${before} → ${bpm} BPM, ${updated.durationSec}s.`
}

/**
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 */
function songDelete(id, flags) {
  const target = needId(id, 'song delete <id> --yes')
  if (flags.get('yes') !== true) {
    throw new Error(`refusing to delete ${target} without --yes; run "svs song delete ${target} --yes" to confirm`)
  }
  const song = requireSong(target)
  if (!removeSong(target)) throw new Error(`no song has id ${JSON.stringify(target)}`)
  return jsonWanted(flags)
    ? json({ id: target, removed: true, title: song.title })
    : `Deleted ${target} "${song.title}".`
}

/**
 * The lines of a song as a human reads them: text, note span and the silences
 * that a breath can go in. A silence belongs to the note before it, which is
 * how `breatheAfter` addresses it.
 *
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService} [service] Needed only to read a variant.
 */
function lyricsShow(id, flags, service) {
  const song = requireSong(needId(id, 'lyrics show <id> [--lines 1,3-5]'))
  const variantId = textFlag(flags, 'variant')
  const { notes, lines: phrases } = scoreOf(song, variantId, service)
  const entries = parseLines(flags.get('lines'), phrases.length).map((line) => {
    const phrase = phrases[line - 1]
    return {
      line,
      lyric: phrase.lyric,
      notes: phrase.last - phrase.first + 1,
      first: phrase.first + 1,
      last: phrase.last + 1,
      rests: restsAfter(notes, phrase, song.bpm),
      // A variant is re-segmented by its own edits, so base-song line hints
      // would point at the wrong music. They stay on the base document.
      ...(variantId === undefined ? { annotations: annotationsForLine(song, line) } : {}),
    }
  })
  if (jsonWanted(flags)) return json({ id: song.id, title: song.title, ...(variantId === undefined ? {} : { variant: variantId }), lines: entries })
  const totalAnnotations = variantId === undefined ? annotationCount(song) : 0
  const heading = `${song.title} (${song.id}${variantId === undefined ? '' : ` · ${variantId}`}) — ${phrases.length} line(s)`
    + (totalAnnotations === 0 ? '' : `, ${totalAnnotations} annotation(s)`)
  return [heading, ...entries.flatMap((entry) => {
    const span = entry.first === entry.last ? String(entry.first) : `${entry.first}–${entry.last}`
    const count = `${entry.notes} note${entry.notes === 1 ? '' : 's'} · ${span}`
    const rests = entry.rests.map((rest) => `${rest.after}: ${rest.seconds} s`).join(', ')
    const line = `${entry.line}│ ${entry.lyric === '' ? '(no lyrics)' : entry.lyric}  (${count})${rests === '' ? '' : ` · rest after ${rests}`}`
    return [
      line,
      ...(entry.annotations ?? []).map((annotation) => (
        `   ↳ [${annotationKindLabel(annotation.kind)}] ${annotation.text}`
      )),
    ]
  })].join('\n')
}

/**
 * @param {string | undefined} id
 * @param {string | undefined} input
 * @param {Map<string, any>} flags
 */
function lyricsUpdate(id, input, flags) {
  const song = requireSong(needId(id, 'lyrics update <id>'))
  const blocks = parseLyricBlocks(input ?? '')
  if (blocks.length === 0) {
    throw new Error('lyrics update needs stdin blocks: "# START_UPDATE <line>" ... "# END_UPDATE"')
  }
  const seen = new Set()
  for (const block of blocks) {
    if (seen.has(block.line)) throw new Error(`line ${block.line} appears twice`)
    seen.add(block.line)
    if (block.line < 1 || block.line > song.lines.length) {
      throw new Error(`line ${block.line} is outside this song (1..${song.lines.length})`)
    }
    const phrase = song.lines[block.line - 1]
    const expected = phrase.last - phrase.first + 1
    const got = splitSyllables(block.text).length
    if (got !== expected) {
      throw new Error(`line ${block.line} has ${expected} note(s) but the new text has ${got} syllable(s); give exactly ${expected}`)
    }
  }

  // Every block is valid: apply them to one copy and store once.
  let notes = song.notes
  let lines = song.lines
  for (const block of blocks) {
    const next = setLineLyrics({ ...song, notes, lines }, block.line, block.text)
    notes = next.notes
    lines = next.lines
  }
  const updated = updateSong(song.id, (record) => {
    record.notes = notes
    record.lines = lines
    record.manual = { ...(record.manual ?? {}), lyrics: true }
  })
  const changed = blocks.map((block) => block.line).sort((a, b) => a - b)
  return jsonWanted(flags)
    ? json({ id: updated.id, updated: changed })
    : `Updated ${changed.length} line(s) of ${updated.id}: ${changed.join(', ')}.`
}

/**
 * Every note of the chosen lines with its number and the silence that follows
 * it, which is what a breath position refers to.
 *
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService} [service] Needed only to read a variant.
 */
function notesShow(id, flags, service) {
  const song = requireSong(needId(id, 'notes show <id> [--lines 1,3-5]'))
  const variantId = textFlag(flags, 'variant')
  const { notes, lines: phrases } = scoreOf(song, variantId, service)
  const entries = parseLines(flags.get('lines'), phrases.length).map((line) => {
    const phrase = phrases[line - 1]
    /** @type {object[]} */
    const rows = []
    for (let index = phrase.first; index <= phrase.last; index++) {
      const note = notes[index]
      const next = notes[index + 1]
      const gap = next === undefined ? 0 : Math.round((next.start - (note.start + note.dur)) * 1000) / 1000
      rows.push({
        number: index + 1,
        pitch: note.pitch,
        midi: note.midi,
        start: note.start,
        dur: note.dur,
        ...(note.syllable === undefined ? {} : { syllable: note.syllable }),
        ...(next === undefined || gap < MIN_REST_BEATS ? {} : { rest: Math.round((gap * 60) / Math.max(1, song.bpm) * 100) / 100 }),
      })
    }
    return { line, first: phrase.first + 1, last: phrase.last + 1, notes: rows }
  })
  if (jsonWanted(flags)) return json({ id: song.id, title: song.title, ...(variantId === undefined ? {} : { variant: variantId }), lines: entries })
  const heading = `${song.title} (${song.id}${variantId === undefined ? '' : ` · ${variantId}`})`
  const out = [heading]
  for (const entry of entries) {
    const span = entry.first === entry.last ? String(entry.first) : `${entry.first}–${entry.last}`
    out.push(`line ${entry.line} (${entry.notes.length} note(s) · ${span})`)
    for (const note of entry.notes) {
      const rest = note.rest === undefined ? '' : `  · rest ${note.rest} s`
      out.push(`  ${String(note.number).padStart(3)}  ${note.pitch.padEnd(4)} start ${String(note.start).padStart(7)}  dur ${String(note.dur).padStart(5)}  ${note.syllable ?? ''}${rest}`.trimEnd())
    }
  }
  return out.join('\n')
}

/**
 * The notes and lines as a stored variant would sing them.
 *
 * @param {any} song
 * @param {string | undefined} variantId
 * @param {import('./service.js').SvsService} [service]
 * @returns {{ notes: any[], lines: any[] }}
 * @throws {Error} On an unknown variant.
 */
function scoreOf(song, variantId, service) {
  if (variantId === undefined) return { notes: song.notes, lines: song.lines }
  const variant = findVariant(song, variantId)
  if (variant === undefined) throw new Error(`song ${song.id} has no variant ${JSON.stringify(variantId)}; "svs song show ${song.id}" lists them`)
  if (service === undefined) throw new Error('reading a variant needs the service')
  const edited = applyOps(service, song, variant.ops)
  return { notes: edited.notes, lines: edited.lines }
}

/**
 * The silences after any note of one line, in beats and in seconds.
 *
 * @param {any[]} notes
 * @param {{ first: number, last: number }} phrase
 * @param {number} bpm
 * @returns {{ after: number, beats: number, seconds: number }[]} `after` is a 1-based note number.
 */
function restsAfter(notes, phrase, bpm) {
  /** @type {{ after: number, beats: number, seconds: number }[]} */
  const out = []
  for (let index = phrase.first; index <= phrase.last; index++) {
    const next = notes[index + 1]
    if (next === undefined) break
    const gap = Math.round((next.start - (notes[index].start + notes[index].dur)) * 1000) / 1000
    if (gap < MIN_REST_BEATS) continue
    out.push({ after: index + 1, beats: gap, seconds: Math.round((gap * 60) / Math.max(1, bpm) * 100) / 100 })
  }
  return out
}

/* --------------------------------------------------------------- annotations */

/**
 * Show the line-level hints stored on a song.
 *
 * `lyrics show` already prints them under their line; this verb is the
 * annotation-only view, with ids for update/remove and a JSON form for a tool.
 *
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @returns {string}
 */
function annotationsShow(id, flags) {
  const song = requireSong(needId(id, 'annotations show <id> [--lines 1,3-5]'))
  const selected = parseLines(flags.get('lines'), song.lines.length)
  const entries = selected.map((line) => ({
    line,
    lyric: song.lines[line - 1].lyric,
    annotations: annotationsForLine(song, line),
  })).filter((entry) => entry.annotations.length > 0)
  const total = annotationCount(song)
  if (jsonWanted(flags)) return json({ id: song.id, title: song.title, total, lines: entries })
  if (total === 0) return `${song.title} (${song.id}) — no annotations.`
  if (entries.length === 0) return `${song.title} (${song.id}) — ${total} annotation(s), none on the selected lines.`
  const heading = `${song.title} (${song.id}) — ${total} annotation(s) on ${entries.length} line(s)`
  return [heading, ...entries.flatMap((entry) => [
    `${entry.line}│ ${entry.lyric === '' ? '(no lyrics)' : entry.lyric}`,
    ...entry.annotations.map((annotation) => (
      `   ↳ ${annotation.id} [${annotationKindLabel(annotation.kind)}] ${annotation.text}`
    )),
  ])].join('\n')
}

/**
 * @param {string[]} args Positional words after the verb: id, then text.
 * @param {Map<string, any>} flags
 * @returns {string}
 */
function annotationsAdd(args, flags) {
  const usage = 'annotations add <id> --line <n> [--kind sing|section|general] <text>'
  const song = requireSong(needId(args[0], usage))
  const text = args.slice(1).join(' ').trim()
  if (text === '') throw new Error(`annotations add needs text; usage: ${usage}`)
  const line = annotationLineFlag(flags, song)
  const kind = annotationKindFlag(flags, undefined)
  const next = normalizeAnnotations([
    ...(song.annotations ?? []),
    { line, ...(kind === undefined ? {} : { kind }), text },
  ], song.lines.length)
  editSong(song.id, { annotations: next })
  const added = next[next.length - 1]
  return jsonWanted(flags)
    ? json({ id: song.id, annotation: added })
    : `Added ${added.id} to line ${added.line} [${annotationKindLabel(added.kind)}] ${added.text}`
}

/**
 * @param {string[]} args Positional words after the verb: id, annotation id, then optional text.
 * @param {Map<string, any>} flags
 * @returns {string}
 */
function annotationsUpdate(args, flags) {
  const usage = 'annotations update <id> <annotationId> [--line <n>] [--kind sing|section|general] [<text>]'
  const song = requireSong(needId(args[0], usage))
  const annotationId = needAnnotationId(args[1], song)
  const index = (song.annotations ?? []).findIndex((annotation) => annotation.id === annotationId)
  const current = index === -1 ? undefined : song.annotations[index]
  if (current === undefined) throw noAnnotationError(song, annotationId)

  const text = args.slice(2).join(' ').trim()
  if (text === '' && !flags.has('line') && !flags.has('kind')) {
    throw new Error(`annotations update needs new text, --line or --kind; usage: ${usage}`)
  }
  const line = flags.has('line') ? annotationLineFlag(flags, song) : current.line
  const kind = flags.has('kind') ? annotationKindFlag(flags, current.kind) : current.kind
  const next = song.annotations.map((annotation, at) => (
    at === index ? { ...annotation, line, kind, text: text === '' ? annotation.text : text } : annotation
  ))
  const normalized = normalizeAnnotations(next, song.lines.length)
  editSong(song.id, { annotations: normalized })
  const updated = normalized[index]
  return jsonWanted(flags)
    ? json({ id: song.id, annotation: updated })
    : `Updated ${updated.id} on line ${updated.line} [${annotationKindLabel(updated.kind)}] ${updated.text}`
}

/**
 * @param {string[]} args Positional words after the verb: id, annotation id.
 * @param {Map<string, any>} flags
 * @returns {string}
 */
function annotationsRemove(args, flags) {
  const song = requireSong(needId(args[0], 'annotations remove <id> <annotationId>'))
  const annotationId = needAnnotationId(args[1], song)
  const index = (song.annotations ?? []).findIndex((annotation) => annotation.id === annotationId)
  const removed = index === -1 ? undefined : song.annotations[index]
  if (removed === undefined) throw noAnnotationError(song, annotationId)
  editSong(song.id, { annotations: song.annotations.filter((annotation) => annotation.id !== annotationId) })
  return jsonWanted(flags)
    ? json({ id: song.id, removed })
    : `Removed ${removed.id} (line ${removed.line}) from ${song.id}.`
}

/**
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @returns {string}
 */
function annotationsClear(id, flags) {
  const song = requireSong(needId(id, 'annotations clear <id> [--line <n>] --yes'))
  if (flags.get('yes') !== true) {
    throw new Error(`refusing to clear annotations of ${song.id} without --yes; add --yes to confirm`)
  }
  const line = flags.has('line') ? annotationLineFlag(flags, song) : undefined
  const before = song.annotations ?? []
  const after = line === undefined ? [] : before.filter((annotation) => annotation.line !== line)
  const removed = before.length - after.length
  if (removed === 0) {
    return jsonWanted(flags)
      ? json({ id: song.id, removed: 0, ...(line === undefined ? {} : { line }) })
      : line === undefined
        ? `${song.id} has no annotations to clear.`
        : `line ${line} of ${song.id} has no annotations to clear.`
  }
  editSong(song.id, { annotations: after })
  return jsonWanted(flags)
    ? json({ id: song.id, removed, ...(line === undefined ? {} : { line }) })
    : `Cleared ${removed} annotation(s) from ${line === undefined ? song.id : `line ${line} of ${song.id}`}.`
}

/** @param {Map<string, any>} flags @param {any} song @returns {number} */
function annotationLineFlag(flags, song) {
  const raw = flags.get('line')
  if (raw === undefined) throw new Error('--line <n> is required')
  if (typeof raw !== 'string') throw new Error('--line needs a line number')
  const line = Number(raw)
  if (!Number.isInteger(line) || line < 1 || line > song.lines.length) {
    throw new Error(`--line ${JSON.stringify(raw)} is outside this song (1..${song.lines.length})`)
  }
  return line
}

/** @param {Map<string, any>} flags @param {string | undefined} fallback @returns {string | undefined} */
function annotationKindFlag(flags, fallback) {
  const raw = flags.get('kind')
  if (raw === undefined) return fallback
  if (typeof raw !== 'string') throw new Error(`--kind needs one of ${ANNOTATION_KINDS.join(', ')}`)
  if (!ANNOTATION_KINDS.includes(raw)) {
    throw new Error(`--kind ${JSON.stringify(raw)} is not one of ${ANNOTATION_KINDS.join(', ')}`)
  }
  return raw
}

/**
 * @param {string | undefined} value
 * @param {any} song
 * @returns {string}
 */
function needAnnotationId(value, song) {
  if (value === undefined || value === '') {
    throw new Error(`missing annotation id; known ids${annotationIdList(song)}`)
  }
  return value
}

/** @param {any} song @param {string} id @returns {Error} */
function noAnnotationError(song, id) {
  return new Error(`this song has no annotation ${JSON.stringify(id)}; known ids${annotationIdList(song)}`)
}

/** @param {any} song @returns {string} */
function annotationIdList(song) {
  const ids = (song.annotations ?? []).map((annotation) => annotation.id)
  return ids.length === 0 ? ': (none)' : `: ${ids.join(', ')}`
}

/**
 * @param {Map<string, any>} flags
 * @param {string} name
 * @returns {string | undefined}
 */
function textFlag(flags, name) {
  const value = flags.get(name)
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/* ------------------------------------------------------------------ helpers */

/**
 * Parse `# START_UPDATE` blocks.
 *
 * The number belongs to the marker (`# START_UPDATE 3`); when it is missing, a
 * first content line of `3:` supplies it. Text outside the markers is ignored,
 * so pasting a whole lyric with markers around the changed lines works too.
 *
 * @param {string} text
 * @returns {{ line: number, text: string }[]}
 * @throws {Error} On unbalanced markers or a block without a number.
 */
export function parseLyricBlocks(text) {
  const lines = String(text).split(/\r?\n/)
  /** @type {{ line: number, text: string }[]} */
  const blocks = []
  let open = false
  /** @type {number | undefined} */
  let line
  /** @type {string[]} */
  let body = []
  for (const raw of lines) {
    const start = /^\s*#\s*START_UPDATE\s*(\d+)?\s*$/.exec(raw)
    if (start !== null) {
      if (open) throw new Error('a "# START_UPDATE" block is still open; close it with "# END_UPDATE"')
      open = true
      line = start[1] === undefined ? undefined : Number(start[1])
      body = []
      continue
    }
    if (/^\s*#\s*END_UPDATE\s*$/.test(raw)) {
      if (!open) throw new Error('"# END_UPDATE" without a "# START_UPDATE"')
      open = false
      const content = body.join('\n').trim()
      if (line === undefined) {
        const numbered = /^(\d+)\s*:?\s*$/.exec(body.find((entry) => entry.trim() !== '') ?? '')
        if (numbered !== null) {
          line = Number(numbered[1])
          const firstNonEmpty = body.findIndex((entry) => entry.trim() !== '')
          body = body.slice(firstNonEmpty + 1)
        }
      }
      if (line === undefined) throw new Error('a "# START_UPDATE" block needs a line number')
      const lyric = body.join('\n').trim()
      if (lyric === '') throw new Error(`the block for line ${line} is empty`)
      blocks.push({ line, text: lyric })
      body = []
      continue
    }
    if (open) body.push(raw)
  }
  if (open) throw new Error('a "# START_UPDATE" block is never closed by "# END_UPDATE"')
  return blocks
}

/**
 * @param {string | undefined} value
 * @param {string} usage
 * @returns {string}
 */
function needId(value, usage) {
  if (value === undefined || value === '') throw new Error(`missing song id; usage: ${usage}`)
  return value
}

/** @param {Map<string, any>} flags */
function jsonWanted(flags) {
  return flags.get('json') === true
}

/**
 * @param {Map<string, any>} flags
 * @param {string} name
 * @param {number} fallback
 */
function numberFlag(flags, name, fallback) {
  const raw = flags.get(name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`)
  return Math.floor(value)
}

/** @param {unknown} value */
function json(value) {
  return JSON.stringify(value, null, 2)
}

/**
 * @param {any} song
 * @returns {object}
 */
function summaryOf(song) {
  return {
    id: song.id,
    title: song.title,
    intro: song.intro,
    lines: song.lines.length,
    notes: song.notes.length,
    durationSec: song.durationSec,
    bpm: song.bpm,
    meter: song.meter,
    source: song.source?.name,
    format: song.source?.format,
    candidate: song.candidate?.label,
    createdAt: song.createdAt,
    updatedAt: song.updatedAt,
    annotations: song.annotations ?? [],
    variants: (song.variants ?? []).map((variant) => variant.id),
  }
}

/**
 * @param {import('./service.js').SvsService} service
 * @returns {string}
 */
function renderCaps(service) {
  const config = readConfig()
  const caps = service.capabilities(config.synthProvider)
  return [
    `importers: ${caps.importers.map((importer) => `${importer.id} (${importer.extensions.join(' ')})`).join(', ')}`,
    `operations: ${caps.operations.map((operation) => operation.kind).join(', ')}`,
    `synths: ${caps.synths.map((synth) => `${synth.id}${synth.selected ? ' ← selected' : ''}`).join(', ') || 'none'}`,
  ].join('\n')
}

/**
 * @param {string} value
 * @param {number} limit
 * @returns {string}
 */
function truncate(value, limit) {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
}

/**
 * Render a fixed-width table. CJK glyphs count as two columns so the columns
 * stay aligned in a terminal.
 * @param {string[]} headers
 * @param {Record<string, string>[]} rows
 * @returns {string}
 */
function table(headers, rows) {
  const keys = headers.map((header) => header.toLowerCase())
  const widths = keys.map((key) => Math.max(widthOf(key.toUpperCase()), ...rows.map((row) => widthOf(row[key] ?? ''))))
  const pad = (value, width) => `${value}${' '.repeat(Math.max(0, width - widthOf(value)))}`
  const line = (values) => values.map((value, index) => pad(value, widths[index])).join('  ').trimEnd()
  return [line(headers), ...rows.map((row) => line(keys.map((key) => row[key] ?? '')))].join('\n')
}

/** @param {string} value */
function widthOf(value) {
  let width = 0
  for (const char of String(value)) width += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(char) ? 2 : 1
  return width
}

/** @returns {string} The grammar, short enough to be read at once. */
export function helpText() {
  return [
    'svs — the song library.',
    '',
    'USAGE',
    '  svs help',
    '  svs caps',
    '  svs song list [--limit N] [--json]',
    '  svs song show <id> [--json]',
    '  svs song rename <id> <new title>',
    '  svs song intro <id> [<intro>]        omit the text to clear it',
    '  svs song copy <id> [--title <title>]',
    '  svs song breaks <id> [<note>,...] [--gap <beats> | --none] [--dry-run] [--json]',
    '  svs song retime <id>                 re-derives bpm from the stored score',
    '  svs song delete <id> --yes',
    '  svs lyrics show <id> [--lines 1,3-5] [--variant v2] [--json]',
    '  svs lyrics update <id>               reads stdin blocks',
    '  svs notes show <id> [--lines 1,3-5] [--variant v2] [--json]',
    '  svs annotations show <id> [--lines 1,3-5] [--json]',
    '  svs annotations add <id> --line <n> [--kind sing|section|general] <text>',
    '  svs annotations update <id> <annotationId> [--line <n>] [--kind ...] [<text>]',
    '  svs annotations remove <id> <annotationId>',
    '  svs annotations clear <id> [--line <n>] --yes',
    '',
    'RULES',
    '  Lines are 1-based; "--lines 1,3-5" selects lines 1, 3, 4 and 5.',
    '  A break is a 1-based note number: "song breaks sq_1 5,9" starts line 2',
    '  at note 5 and line 3 at note 9; note 1 always starts line 1.',
    '  Notes are numbered from 1 over the whole song; "lyrics show" prints each',
    '  line span, and "notes show" prints the numbers themselves.',
    '  "--variant v2" reads the score as that variant sings it: edits can move',
    '  notes, so its lines and note numbers can differ from the base song.',
    '  Quoted arguments keep spaces: song rename sq_1 "晚风 轻"',
    '  --json prints machine-readable JSON instead of a table.',
    '',
    'RESTS AND BREATHS',
    '  "lyrics show" also marks the silence after a note ("rest after 8: 1 s").',
    '  A breath goes in such a silence and needs at least 0.15 s of it.',
    '',
    'LYRICS UPDATE',
    '  One block per line; text outside the markers is ignored:',
    '',
    '    # START_UPDATE 2',
    '    晚风轻轻吹过旧站台',
    '    # END_UPDATE',
    '',
    '  A line takes exactly one syllable per note: CJK is one character per',
    '  syllable, other scripts split on spaces. "lyrics show" prints each line\'s',
    '  note count, so write that many syllables.',
    '',
    'ANNOTATIONS',
    '  A line may carry hints for the model: singing direction or a section',
    '  note. "lyrics show" prints them under their line and "song show" lists',
    '  them, but they never reach the singing service, so they cannot change',
    '  the audio by themselves. --kind is "sing" (default; performance),',
    '  "section" (form) or "general" (anything else). Text is one line.',
    '',
    '    svs annotations add sq_1 --line 2 --kind sing "副歌加强气息，句尾渐弱"',
    '    svs annotations show sq_1 --json',
    '',
    '  When line breaks move, an annotation follows the first note of its old',
    '  line into the new line that contains that note.',
  ].join('\n')
}