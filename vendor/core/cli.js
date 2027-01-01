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

import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { isRetryableError } from './errors.js'
import { findMedia, readConfig } from './library.js'
import {
  addVariant, copySong, findVariant, listSongs, removeSong, requireSong, updateSong, MAX_INTRO, MAX_TITLE,
} from './library.js'
import { readUsage, renderUsage } from './usage.js'
import { analyze, learn, readCachedImport } from './ingest.js'
import { applyOps, durationSeconds, notesOfLine, parseLines, splitSyllables, breakPositionsAtGaps, buildLines } from './score.js'
import { compose, composeSummary, renderComposed } from './compose.js'
import { DEFAULT_LANGUAGE, normalizeLanguage, parseLanguageCode } from './languages.js'
import { listSkills, readSkill, installSkill, removeSkill } from './skills.js'
import { MIN_REST_BEATS, MAX_RENDERED_REST_SECONDS, breathSlots } from './compile.js'
import { editSong } from './editing.js'
import { pluginVersion } from './version.js'
import {
  ANNOTATION_KINDS, annotationsForLine, annotationCount, annotationKindLabel,
  normalizeAnnotations,
} from './annotations.js'

/**
 * Split a command string into tokens.
 *
 * Whitespace separates; single or double quotes group. Inside quotes a backslash
 * escapes only the quote character, so a Windows path keeps its separators and
 * `"C:\scores\song.mid"` reads as written. Nothing is expanded and no shell is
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
      if (char === '\\' && input[index + 1] === quote) {
        current += quote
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
 * Drop a leading echoed "svs" token — models sometimes copy the CLI name into
 * the command string ("svs help"), which is harmless and should just work.
 * @param {string[]} tokens
 * @returns {string[]}
 */
export function normalizeArgv(tokens) {
  return tokens[0] === 'svs' ? tokens.slice(1) : tokens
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
 * @param {{ service?: import('./service.js').SvsService, jobs?: ReturnType<typeof import('./jobs.js').createJobs>, mediaUrl?: (name: string) => string }} [options]
 * @returns {Promise<{ output: string }>} Text ready for a model or a terminal.
 * @throws {Error} On a usage error or a rule the command breaks.
 */
export async function runCli(command, input, { service, jobs, mediaUrl } = {}) {
  return runArgv(tokenize(command), input, { service, jobs, mediaUrl })
}

/**
 * Run already-split arguments — what a real shell process hands over.
 * @param {string[]} tokens
 * @param {string | undefined} input
 * @param {{ service?: import('./service.js').SvsService, jobs?: ReturnType<typeof import('./jobs.js').createJobs>, mediaUrl?: (name: string) => string }} [options]
 * @returns {Promise<{ output: string }>}
 */
export async function runArgv(tokens, input, { service, jobs, mediaUrl } = {}) {
  const argv = normalizeArgv(tokens)
  if (argv.length === 0) return { output: helpText() }
  if (argv[0] === '--version' || argv[0] === '-v') return { output: versionCommand(argv.includes('--json')) }
  const { positional, flags } = parseTokens(argv)
  const [group, verb, ...rest] = positional

  if (group === 'help' || group === '--help' || group === '-h') return { output: helpText() }

  if (group === 'version' || group === '-v') return { output: versionCommand(jsonWanted(flags)) }

  if (group === 'caps') {
    if (service === undefined) throw new Error('caps needs the service')
    return { output: renderCaps(service) }
  }

  if (group === 'audio') {
    return { output: audioCommand(verb, rest, flags, { jobs, mediaUrl }) }
  }

  if (group === 'guide') {
    return { output: await guideCommand(verb, rest, flags) }
  }

  if (group === 'compose') {
    return { output: composeCommand(input, flags) }
  }

  if (group === 'edit') {
    return { output: editCommand(verb, flags, input, service) }
  }

  if (group === 'usage') {
    return { output: await usageCommand(flags, service) }
  }

  if (group === 'import') {
    switch (verb) {
      case 'analyze': return { output: await importAnalyze(rest[0], flags, service) }
      case 'learn': return { output: importLearn(rest, flags, service) }
      default: throw new Error(`unknown "import" command${verb === undefined ? '' : ` ${JSON.stringify(verb)}`}; try "svs help"`)
    }
  }

  if (group === 'song') {
    switch (verb) {
      case 'list': return { output: songList(flags) }
      case 'show': return { output: songShow(rest[0], flags) }
      case 'brief': return { output: songBrief(rest[0], flags, service) }
      case 'rename': return { output: songRename(rest, flags) }
      case 'intro': return { output: songIntro(rest, flags) }
      case 'language': return { output: songLanguageCommand(rest, flags) }
      case 'copy': return { output: songCopy(rest[0], flags) }
      case 'breaks': return { output: songBreaks(rest, flags) }
      case 'retime': return { output: songRetime(rest[0]) }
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

/**
 * @param {object} job The render result: title, notes, rests, breaths, etaSeconds, warnings and the synth output.
 * @param {string} [fallbackId]
 * @returns {object} Ready result without the internal estimate.
 */
export function readyOf(job, fallbackId) {
  const jobId = job.jobId ?? fallbackId
  return {
    status: 'ready',
    ...(jobId === undefined ? {} : { jobId }),
    title: job.title,
    notes: job.notes,
    seconds: job.seconds,
    provider: job.provider,
    ...(job.rests ? { rests: job.rests } : {}),
    ...(job.breaths ? { breaths: job.breaths } : {}),
    ...(job.warning === undefined ? {} : { warning: job.warning }),
    ...(job.url === undefined ? {} : { url: job.url }),
    ...(job.file === undefined ? {} : { file: job.file }),
  }
}

/**
 * Resolve one render job from memory or the local media cache.
 * @param {{ jobId: string, mode?: 'voice' | 'file', jobs?: ReturnType<typeof import('./jobs.js').createJobs>, mediaUrl?: (name: string) => string }} options
 * @returns {object}
 */
export function lookupAudio({ jobId, mode, jobs, mediaUrl }) {
  const id = typeof jobId === 'string' ? jobId.trim() : ''
  if (id === '') throw new Error('audio 需要 jobId')
  const normalizedMode = mode === 'file' ? 'file' : mode === 'voice' ? 'voice' : undefined
  const job = jobs?.get(id)
  if (job !== undefined) {
    if (job.status === 'running') {
      return { status: 'pending', jobId: job.id, hint: '仍在后台合成中，完成后会主动通知，请勿轮询。' }
    }
    if (job.status === 'failed') {
      return { status: 'failed', jobId: job.id, error: job.error?.message ?? 'render failed', ...(isRetryableError(job.error) ? { retryable: true } : {}) }
    }
    if (job.status === 'ready') {
      const ready = readyOf(job.value, job.id)
      if (ready.file === undefined || existsSync(ready.file)) {
        return { ...ready, ...(normalizedMode === undefined ? {} : { mode: normalizedMode }) }
      }
    }
  }

  const cached = findMedia(id)
  if (cached !== undefined) {
    return {
      status: 'ready',
      jobId: id,
      ...(normalizedMode === undefined ? {} : { mode: normalizedMode }),
      format: cached.format,
      bytes: cached.bytes,
      file: cached.file,
      ...(mediaUrl === undefined ? {} : { url: mediaUrl(cached.name) }),
    }
  }

  return {
    status: 'missing',
    jobId: id,
    error: `未在缓存中找到任务 ${id} 对应的音频文件（可能不存在或已被清理）。`,
  }
}

/**
 * @param {any} value
 * @returns {string}
 */
export function renderAudio(value) {
  if (value.status === 'ready') {
    const where = value.url === undefined ? (value.file === undefined ? '' : ` (${value.file})`) : `: ${value.url}`
    const detail = value.title !== undefined && value.seconds !== undefined
      ? `${value.title} — ${value.seconds.toFixed(1)}s`
      : value.format !== undefined && value.bytes !== undefined
        ? `${value.format.toUpperCase()} (${value.bytes} bytes)`
        : 'audio'
    const warning = value.warning === undefined ? '' : `\nWarning: ${value.warning}`
    return `Cached audio [jobId: ${value.jobId}] — ${detail}${where}${warning}`
  }
  if (value.status === 'pending') {
    return `Audio [jobId: ${value.jobId}] is still rendering; it will be announced when ready.`
  }
  if (value.status === 'failed') {
    return `Render failed [jobId: ${value.jobId}]: ${value.error}`
  }
  return `Cached audio missing [jobId: ${value.jobId}]: ${value.error}`
}

/**
 * Fetch cached audio status/location for a finished render job.
 * @param {string | undefined} jobId
 * @param {string[]} rest
 * @param {Map<string, any>} flags
 * @param {{ jobs?: ReturnType<typeof import('./jobs.js').createJobs>, mediaUrl?: (name: string) => string }} context
 * @returns {string}
 */
function audioCommand(jobId, rest, flags, { jobs, mediaUrl }) {
  if (jobId === undefined || jobId.trim() === '' || rest.length > 0) {
    throw new Error('usage: svs audio <jobId> [--mode voice|file] [--json]')
  }
  const rawMode = flags.get('mode')
  if (rawMode !== undefined && rawMode !== 'voice' && rawMode !== 'file') {
    throw new Error('--mode must be "voice" or "file"')
  }
  const result = lookupAudio({ jobId, mode: rawMode, jobs, mediaUrl })
  // A failed or unknown job is a tool error, not a successful lookup: the
  // model must not mistake a missing render for delivered audio.
  if (result.status === 'failed' || result.status === 'missing') throw new Error(renderAudio(result))
  if (jsonWanted(flags)) return json(result)
  return renderAudio(result)
}

/**
 * The core skill inventory: list, read, install and remove SKILL.md guides.
 * Bundled guides live in `<package>/skills/`, user guides in
 * `<data dir>/skills/`; a user guide with the same name overrides a bundled one.
 *
 * @param {string | undefined} verb `undefined` or `list` lists guides; `install`
 *   and `remove` manage user guides; anything else is a guide name to read.
 * @param {string[]} rest positionals after the verb.
 * @param {Map<string, any>} flags
 * @returns {Promise<string>}
 */
async function guideCommand(verb, rest, flags) {
  if (verb === undefined || verb === '' || verb === 'list') {
    if (rest.length > 0) throw new Error('usage: svs guide list [--json]')
    const skills = listSkills()
    if (jsonWanted(flags)) {
      return json({
        guides: skills.map(({ name, description, source, path, overrides }) => ({
          name,
          description,
          source,
          path,
          ...(overrides === undefined ? {} : { overrides }),
        })),
      })
    }
    if (skills.length === 0) return 'No guides are installed.'
    const label = (skill) => (skill.overrides === 'bundled' ? 'user, overrides bundled' : skill.source)
    return [
      'guides（读法：svs guide <name>；添加：svs guide install <目录|SKILL.md|URL> [--name <名>] [--force]）',
      ...skills.map((skill) => `  ${skill.name} — ${skill.description || '(no description)'}  [${label(skill)}]`),
    ].join('\n')
  }
  if (verb === 'install') {
    if (rest.length !== 1) {
      throw new Error('usage: svs guide install <folder|SKILL.md|http(s)://...> [--name <name>] [--force]')
    }
    const nameFlag = flags.get('name')
    if (nameFlag !== undefined && typeof nameFlag !== 'string') throw new Error('--name needs a value')
    const installed = await installSkill(rest[0], { name: nameFlag, force: flags.get('force') === true })
    if (jsonWanted(flags)) return json(installed)
    const lines = [`Installed skill "${installed.name}" → ${installed.path}`]
    if (installed.overrides === 'bundled') {
      lines.push(`It overrides the bundled skill "${installed.name}"; "svs guide remove ${installed.name}" restores the bundled copy.`)
    }
    lines.push(`Read it with: svs guide ${installed.name}`)
    return lines.join('\n')
  }
  if (verb === 'remove') {
    if (rest.length !== 1) throw new Error('usage: svs guide remove <name>')
    const removed = removeSkill(rest[0])
    if (jsonWanted(flags)) return json(removed)
    const tail = removed.revealed === 'bundled' ? ` Bundled skill "${removed.name}" is active again.` : ''
    return `Removed user skill "${removed.name}".${tail}`
  }
  if (rest.length > 0) {
    throw new Error(`unexpected argument after guide ${JSON.stringify(verb)}; usage: svs guide <name>`)
  }
  const skill = readSkill(verb)
  if (jsonWanted(flags)) {
    return json({
      name: skill.name,
      description: skill.description,
      source: skill.source,
      body: skill.body,
      ...(skill.overrides === undefined ? {} : { overrides: skill.overrides }),
    })
  }
  return skill.body
}

/**
 * Write a new song from one JSON score on stdin.
 *
 * The payload is the same object the compose tool takes, so a shell, a script or
 * a base without a panel has the exact same capability as the model tool:
 * `svs compose < score.json`.
 *
 * @param {string | undefined} input JSON `{ title, bpm?, meter?, language?, intro?, voice?, lines: [{ notes, lyrics?, language?, annotation? }] }`.
 * @param {Map<string, any>} flags
 * @returns {string}
 * @throws {Error} On missing/invalid JSON or a payload rule.
 */
function composeCommand(input, flags) {
  const text = typeof input === 'string' ? input.trim() : ''
  if (text === '') {
    throw new Error('compose reads one JSON score from stdin, like {"title":"晚风","bpm":84,"lines":[{"notes":"E4:1 G4:1","lyrics":"晚 风"}]}')
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error('compose input is not valid JSON; pass {"title":"…","bpm":84,"lines":[{"notes":"E4:1 G4:1","lyrics":"…"}]}')
  }
  const summary = composeSummary(compose(payload))
  return jsonWanted(flags) ? json(summary) : renderComposed(summary)
}

/**
 * Build a variant from an ordered ops list. The ops JSON comes from `--ops`
 * or stdin, so a shell, a script and the model's `svs` tool share one path.
 *
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @param {string | undefined} input
 * @param {import('./service.js').SvsService | undefined} service
 * @returns {string}
 */
function editCommand(id, flags, input, service) {
  if (service === undefined) throw new Error('edit needs the service')
  const song = requireSong(needId(id, 'edit <id> [--name N] [--ops JSON]'))
  const raw = textFlag(flags, 'ops') ?? (typeof input === 'string' ? input.trim() : '')
  if (raw === '') {
    throw new Error('edit reads one ops JSON array from --ops or stdin, like [{"kind":"transpose","range":"p2","semitones":-2}]')
  }
  let ops
  try {
    ops = JSON.parse(raw)
  } catch {
    throw new Error('edit ops is not valid JSON; pass an array like [{"kind":"transpose","range":"p2","semitones":-2}]')
  }
  if (!Array.isArray(ops) || ops.length === 0) throw new Error('ops must contain at least one operation')
  const edited = applyOps(service, song, ops)
  const variantId = `v${(song.variants ?? []).length + 1}`
  const rawName = flags.get('name')
  const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim().slice(0, MAX_TITLE) : variantId
  addVariant(song.id, { id: variantId, name, ops, createdAt: new Date().toISOString() })
  const value = { variantId, name, notes: edited.notes.length, lines: edited.lines.length }
  return jsonWanted(flags)
    ? json(value)
    : `Variant ${variantId} "${name}" created (${value.notes} notes, ${value.lines} lines).`
}

/**
 * The synth account's quota and usage, as text or `--json`.
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService | undefined} service
 * @returns {Promise<string>}
 */
async function usageCommand(flags, service) {
  if (service === undefined) throw new Error('usage needs the service')
  const value = await readUsage(service, readConfig)
  return jsonWanted(flags) ? json(value) : renderUsage(value)
}

/**
 * The running DClilt version, as text or `--json`.
 * @param {boolean} asJson
 * @returns {string}
 */
function versionCommand(asJson) {
  return asJson ? json({ version: pluginVersion() }) : `DClilt ${pluginVersion()}`
}

/**
 * Counts for one manifest summary (scores are not loaded for `song list`).
 * @param {any} song
 */
function manifestCounts(song) {
  if (Array.isArray(song.lines) && Array.isArray(song.notes)) {
    return { lines: song.lines.length, notes: song.notes.length }
  }
  const notes = Number.isInteger(song.noteCount) ? song.noteCount : 0
  const breaks = Array.isArray(song.breaks) ? song.breaks.length : 0
  return { lines: notes === 0 ? 0 : breaks + 1, notes }
}

/** @param {Map<string, any>} flags */
function songList(flags) {
  const limit = numberFlag(flags, 'limit', 20)
  const songs = listSongs()
  const shown = songs.slice(0, limit)
  const rows = shown.map((song) => {
    const counts = manifestCounts(song)
    return {
      id: song.id,
      title: song.title,
      lines: String(counts.lines),
      notes: String(counts.notes),
      ann: String(annotationCount(song)),
      intro: song.intro === '' ? '' : truncate(song.intro, 60),
    }
  })
  if (jsonWanted(flags)) {
    return json({
      songs: shown.map((song) => {
        const counts = manifestCounts(song)
        return {
          id: song.id,
          title: song.title,
          intro: song.intro,
          lines: counts.lines,
          notes: counts.notes,
          annotations: annotationCount(song),
          durationSec: song.durationSec,
          createdAt: song.createdAt,
        }
      }),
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
    `  lines: ${song.lines.length}   notes: ${song.notes.length}   duration: ${song.durationSec.toFixed(1)}s   bpm: ${song.bpm}   meter: ${song.meter.join('/')}   language: ${normalizeLanguage(song.language) || DEFAULT_LANGUAGE}`,
    song.source
      ? `  source: ${song.source.name ?? '?'} (${song.source.format ?? '?'}, line ${song.candidate?.label ?? '?'})`
      : '  source: authored score (no source MIDI)',
    `  segmentation: ${song.segmentation?.mode ?? 'gap'}${segmentationDetail(song.segmentation)}`,
    `  created: ${song.createdAt}   updated: ${song.updatedAt}`,
    `  intro: ${song.intro === '' ? '(none)' : song.intro}`,
    `  annotations: ${annotationCount(song)}`,
    ...(song.annotations ?? []).map((annotation) => (
      `    line ${annotation.line} [${annotationKindLabel(annotation.kind)}] ${truncate(annotation.text, 80)}`
    )),
    `  variants: ${(song.variants ?? []).map((variant) => variant.id).join(', ') || '(none)'}`,
  ].join('\n')
}

/**
 * How the stored line breaks came to be, as `song show` prints it.
 * @param {any} segmentation
 * @returns {string}
 */
function segmentationDetail(segmentation) {
  const mode = segmentation?.mode ?? 'gap'
  if (mode === 'gap') return ` at ${segmentation?.gapBeats} beats`
  if (mode === 'composed') return ' (lines written with the score)'
  return ' (breaks moved by hand)'
}

/**
 * Everything one singing call needs, on one screen.
 *
 * `song show` is the metadata view and `lyrics show` is a human's reading
 * order; a model that has to sing needs the line table *and* the two arguments
 * `svs_sing` will ask for (which line range, how many syllables per line). This
 * verb is that projection: one line per line, the hints under their line, and a
 * final `sing:` line it can copy. It changes no rule — every number is the one
 * its own verb reports.
 *
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService} [service] Needed only to read a variant.
 * @returns {string}
 */
function songBrief(id, flags, service) {
  const song = requireSong(needId(id, 'song brief <id>'))
  const variantId = textFlag(flags, 'variant')
  const { notes, lines: phrases } = scoreOf(song, variantId, service)
  const variants = (song.variants ?? []).map((variant) => variant.id)
  const songLanguage = normalizeLanguage(song.language) || DEFAULT_LANGUAGE
  const head = [
    `${song.title} (${song.id}${variantId === undefined ? '' : ` · ${variantId}`})`,
    `${phrases.length} line${phrases.length === 1 ? '' : 's'}`,
    `${notes.length} notes`,
    `${durationSeconds(notes, song.bpm).toFixed(1)}s`,
    `bpm ${song.bpm}`,
    `${song.meter.join('/')}`,
    `lang ${songLanguage}`,
    ...(variantId === undefined ? [`variants ${variants.length > 0 ? variants.join(' ') : '(none)'}`] : []),
  ].join(' · ')
  // A variant is re-segmented by its own edits, so base-song hints would point
  // at the wrong music; they stay on the base document (same rule as `lyrics show`).
  const rows = phrases.flatMap((phrase, index) => {
    const line = index + 1
    const count = phrase.last - phrase.first + 1
    const slots = notes.slice(phrase.first, phrase.last + 1).filter((note) => note.syllable !== '-').length
    const slotText = slots < count ? ` · ${slots} slot${slots === 1 ? '' : 's'}` : ''
    const rests = restsAfter(notes, phrase, song.bpm)
      .map((rest) => `rest@${rest.after} ${rest.seconds}s`).join(', ')
    const hints = (variantId === undefined ? annotationsForLine(song, line) : [])
      .map((annotation) => `[${annotationKindLabel(annotation.kind)}] ${annotation.text}`)
    const language = lineLanguageOf(notes, phrase, songLanguage)
    return [
      `${line}│ ${phrase.lyric === '' ? '(no lyrics)' : phrase.lyric}  (${count} note${count === 1 ? '' : 's'}${slotText} · ${phrase.first + 1}–${phrase.last + 1})${language === '' ? '' : ` · lang ${language}`}${rests === '' ? '' : ` · ${rests}`}`,
      ...hints.map((hint) => `   ↳ ${hint}`),
    ]
  })
  const counts = phrases.map((phrase) => phrase.last - phrase.first + 1)
  // The silences that can hold a breath, by the compiler's own rule: a line end
  // gives the next phrase its lead first, so a rest that looks long enough in
  // the rows above may still be too short to breathe in. Naming the positions
  // that do work is what keeps `breatheAfter` from being refused later.
  const breathe = breathSlots(notes, {
    first: 1,
    // A cut sits after the note before a line's first note: `line.first` is that
    // note's 0-based index, which is the 1-based number the compiler uses.
    cuts: phrases.slice(1).map((phrase) => phrase.first),
    maxRestBeats: (MAX_RENDERED_REST_SECONDS * song.bpm) / 60,
    bpm: song.bpm,
  })
  return [
    head,
    ...rows,
    `sing: range "p1..p${phrases.length}" · ${phrases.length} ${phrases.length === 1 ? 'entry' : 'entries'} · syllables ${counts.join('/')}`
      + (breathe.length === 0 ? '' : ` · breathe ${breathe.join(', ')}`),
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
 * Read or set the default language a song is sung in.
 *
 * @param {string[]} args
 * @param {Map<string, any>} flags
 */
function songLanguageCommand(args, flags) {
  const id = needId(args[0], 'song language <id> [<code>]')
  const code = args[1]
  if (code === undefined || code === '') {
    const song = requireSong(id)
    const language = normalizeLanguage(song.language) || DEFAULT_LANGUAGE
    return jsonWanted(flags)
      ? json({ id: song.id, language })
      : `Song ${song.id} sings in ${language}.`
  }
  const song = requireSong(id)
  const updated = editSong(song.id, { language: parseLanguageCode(code, { where: 'language' }) })
  const language = normalizeLanguage(updated.language) || DEFAULT_LANGUAGE
  return jsonWanted(flags)
    ? json({ id: updated.id, language })
    : `Set ${updated.id} language to ${language}.`
}

/**
 * A line's language when it differs from the song default, else empty.
 * A mixed line lists its codes joined with `+`, e.g. `zh+en`.
 *
 * @param {any[]} notes
 * @param {{ first: number, last: number }} phrase
 * @param {string} songLanguage
 * @returns {string}
 */
function lineLanguageOf(notes, phrase, songLanguage) {
  const codes = []
  for (let index = phrase.first; index <= phrase.last; index++) {
    const code = normalizeLanguage(notes[index]?.language) || songLanguage
    if (!codes.includes(code)) codes.push(code)
  }
  if (codes.length === 0 || (codes.length === 1 && codes[0] === songLanguage)) return ''
  return codes.join('+')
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
  editSong(song.id, { breaks })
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
 * Report a song's canonical tempo. Tempo lives in the StudioDoc score, so it is
 * changed by editing the score (`tempo` edit), never re-read from a source file.
 *
 * @param {string | undefined} id
 */
function songRetime(id) {
  const target = needId(id, 'song retime <id>')
  const song = requireSong(target)
  return `${target} uses ${song.bpm} BPM (${song.durationSec}s); change tempo by editing the score.`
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
  if (!removeSong(song.id)) throw new Error(`no song has id ${JSON.stringify(song.id)}`)
  return jsonWanted(flags)
    ? json({ id: song.id, removed: true, title: song.title })
    : `Deleted ${song.id} "${song.title}".`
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
  const songLanguage = normalizeLanguage(song.language) || DEFAULT_LANGUAGE
  const entries = parseLines(flags.get('lines'), phrases.length).map((line) => {
    const phrase = phrases[line - 1]
    const language = lineLanguageOf(notes, phrase, songLanguage)
    return {
      line,
      lyric: phrase.lyric,
      notes: phrase.last - phrase.first + 1,
      first: phrase.first + 1,
      last: phrase.last + 1,
      ...(language === '' ? {} : { language }),
      rests: restsAfter(notes, phrase, song.bpm),
      // A variant is re-segmented by its own edits, so base-song line hints
      // would point at the wrong music. They stay on the base document.
      ...(variantId === undefined ? { annotations: annotationsForLine(song, line) } : {}),
    }
  })
  if (jsonWanted(flags)) return json({ id: song.id, title: song.title, language: songLanguage, ...(variantId === undefined ? {} : { variant: variantId }), lines: entries })
  const totalAnnotations = variantId === undefined ? annotationCount(song) : 0
  const heading = `${song.title} (${song.id}${variantId === undefined ? '' : ` · ${variantId}`}) — ${phrases.length} line(s)`
    + (totalAnnotations === 0 ? '' : `, ${totalAnnotations} annotation(s)`)
  return [heading, ...entries.flatMap((entry) => {
    const span = entry.first === entry.last ? String(entry.first) : `${entry.first}–${entry.last}`
    const count = `${entry.notes} note${entry.notes === 1 ? '' : 's'} · ${span}`
    const rests = entry.rests.map((rest) => `${rest.after}: ${rest.seconds} s`).join(', ')
    const language = entry.language === undefined ? '' : ` · lang ${entry.language}`
    const line = `${entry.line}│ ${entry.lyric === '' ? '(no lyrics)' : entry.lyric}  (${count}${language})${rests === '' ? '' : ` · rest after ${rests}`}`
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
  const songLanguage = normalizeLanguage(song.language) || DEFAULT_LANGUAGE
  const seen = new Set()
  /** @type {{ index: number, syllable: string }[]} */
  const edits = []
  /** @type {{ index: number, language: string }[]} */
  const languageEdits = []
  for (const block of blocks) {
    if (seen.has(block.line)) throw new Error(`line ${block.line} appears twice`)
    seen.add(block.line)
    if (block.line < 1 || block.line > song.lines.length) {
      throw new Error(`line ${block.line} is outside this song (1..${song.lines.length})`)
    }
    const phrase = song.lines[block.line - 1]
    const expected = phrase.last - phrase.first + 1
    const requestedLanguage = block.language === undefined
      ? undefined
      : parseLanguageCode(block.language, { where: `line ${block.line} language` })
    const storedLanguage = uniformLanguageOf(song.notes, phrase)
    const effectiveLanguage = requestedLanguage ?? storedLanguage ?? songLanguage
    const syllables = splitSyllables(block.text, effectiveLanguage)
    if (syllables.length !== expected) {
      throw new Error(`line ${block.line} has ${expected} note(s) but the new text has ${syllables.length} syllable(s); give exactly ${expected}`)
    }
    syllables.forEach((syllable, offset) => edits.push({ index: phrase.first + offset, syllable }))
    if (requestedLanguage !== undefined) {
      const override = requestedLanguage === songLanguage ? '' : requestedLanguage
      for (let index = phrase.first; index <= phrase.last; index++) {
        languageEdits.push({ index, language: override })
      }
    }
  }

  // Every block is valid: one document edit applies them atomically.
  const updated = editSong(song.id, {
    expectedUpdatedAt: song.updatedAt,
    syllableEdits: edits,
    ...(languageEdits.length === 0 ? {} : { languageEdits }),
  })
  const changed = blocks.map((block) => block.line).sort((a, b) => a - b)
  return jsonWanted(flags)
    ? json({ id: updated.id, updated: changed })
    : `Updated ${changed.length} line(s) of ${updated.id}: ${changed.join(', ')}.`
}

/**
 * The one language every note of a line carries, or undefined when the line
 * has no override or mixes several.
 *
 * @param {any[]} notes
 * @param {{ first: number, last: number }} phrase
 * @returns {string | undefined}
 */
function uniformLanguageOf(notes, phrase) {
  let language = ''
  for (let index = phrase.first; index <= phrase.last; index++) {
    const code = normalizeLanguage(notes[index]?.language)
    if (code === '') return undefined
    if (language === '') language = code
    else if (language !== code) return undefined
  }
  return language === '' ? undefined : language
}

/**
 * The pitch view: every note of the chosen lines.
 *
 * This is not what singing needs — `svs_sing` takes one syllable per note and
 * the count comes from `song brief` — so it prints the pitch and the silence
 * only, and `--full` adds the row-level measurements (midi, start, dur) the
 * panel and a human debugging the score want.
 *
 * @param {string | undefined} id
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService} [service] Needed only to read a variant.
 */
function notesShow(id, flags, service) {
  const song = requireSong(needId(id, 'notes show <id> [--lines 1,3-5]'))
  const variantId = textFlag(flags, 'variant')
  const full = flags.get('full') === true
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
        ...(full ? { midi: note.midi, start: note.start, dur: note.dur } : {}),
        ...(note.syllable === undefined ? {} : { syllable: note.syllable }),
        ...(normalizeLanguage(note.language) === '' ? {} : { language: normalizeLanguage(note.language) }),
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
      const timing = full ? ` start ${String(note.start).padStart(7)}  dur ${String(note.dur).padStart(5)}` : ''
      out.push(`  ${String(note.number).padStart(3)}  ${note.pitch.padEnd(4)}${timing}  ${note.syllable ?? ''}${note.language === undefined ? '' : ` [${note.language}]`}${rest}`.trimEnd())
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
  const wanted = typeof variantId === 'string' && variantId.trim() !== '' ? variantId.trim() : undefined
  if (wanted === undefined) return { notes: song.notes, lines: song.lines }
  const variant = findVariant(song, wanted)
  if (variant === undefined) {
    const available = (song.variants ?? []).map((entry) => entry.id)
    if (available.length === 0) throw new Error(`song ${song.id} has no variants; omit --variant to read the original score`)
    throw new Error(`song ${song.id} has no variant ${JSON.stringify(wanted)}; available variants: ${available.join(', ')}`)
  }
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

/* ------------------------------------------------------------------ import */

/**
 * List the singable lines of an upload, with the facts measured for each.
 *
 * The bytes come from the source cache (the sha256 of an upload that was
 * analyzed before), a local file path, or an http(s) download URL. Which line
 * is the melody stays a human judgement: this only reports measurements, so a
 * model presents the list and asks before learning anything.
 *
 * @param {string | undefined} spec Local file path, http(s) URL, or sha256 of a cached upload.
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService | undefined} service
 * @returns {Promise<string>}
 */
async function importAnalyze(spec, flags, service) {
  if (service === undefined) throw new Error('import analyze needs the service')
  if (typeof spec !== 'string' || spec === '') throw new Error('usage: import analyze <file|url|sha256>')
  const { bytes, name } = await readScoreBytes(spec)
  const info = analyze(service, bytes, name)
  if (jsonWanted(flags)) return json(info)
  const rows = info.candidates.map((candidate) => ({
    id: candidate.id,
    line: truncate(candidate.label, 32),
    notes: String(candidate.notes),
    range: `${candidate.low}–${candidate.high}`,
    median: candidate.medianPitch ?? '',
    mono: `${Math.round(candidate.monophonicRatio * 100)}%`,
    chord: candidate.chordShare === undefined ? '' : `${Math.round(candidate.chordShare * 100)}%`,
    density: String(candidate.density),
    mean: candidate.meanBeats === undefined ? '' : `${candidate.meanBeats}b`,
    span: candidate.endBeat === undefined
      ? String(candidate.startBeat)
      : `${candidate.startBeat}–${candidate.endBeat}b`,
    gap: candidate.longestGapBeats === undefined ? '' : `${candidate.longestGapBeats}b`,
    lyrics: String(candidate.lyrics),
    prog: candidate.program === undefined
      ? ''
      : truncate(`${candidate.program} ${candidate.programName ?? 'GM'}`, 20),
    preview: truncate(candidate.preview ?? '', 24),
  }))
  const meta = [
    `${info.meta.bpm} BPM`,
    `${info.meta.meter.join('/')}`,
    `${info.meta.durationSec}s`,
  ].join(' · ')
  const hints = info.candidates.flatMap((candidate) => {
    const flags = [
      candidate.melodicName === true ? 'track name suggests melody' : '',
      candidate.percussion === true ? 'percussion (channel 10)' : '',
      typeof candidate.maxPolyphony === 'number' && candidate.maxPolyphony > 1 ? `max polyphony ${candidate.maxPolyphony}` : '',
      candidate.rangeWarning ?? '',
      typeof candidate.lyricSample === 'string' && candidate.lyricSample !== '' ? `lyrics: ${candidate.lyricSample}` : '',
    ].filter(Boolean)
    return flags.length === 0 ? [] : [`${candidate.id}: ${flags.join('; ')}`]
  })
  return [
    `${info.name} (${info.importerLabel}) — ${meta}`,
    `sha256: ${info.sha256}`,
    table(['ID', 'LINE', 'NOTES', 'RANGE', 'MED', 'MONO', 'CHORD', 'DENSITY', 'MEAN', 'SPAN', 'GAP', 'LYRICS', 'PROG', 'PREVIEW'], rows),
    ...hints,
    `Learn one with: import learn ${info.sha256} <ID> [--title <title>] [--transpose N]`,
    'Which line is the melody is the human\'s call, so ask before learning.',
  ].join('\n')
}

/**
 * Store one chosen line of an upload as a song.
 *
 * @param {string[]} args [sha256, candidateId]
 * @param {Map<string, any>} flags
 * @param {import('./service.js').SvsService | undefined} service
 * @returns {string}
 */
function importLearn(args, flags, service) {
  if (service === undefined) throw new Error('import learn needs the service')
  const [sha256, candidateId] = args
  if (typeof sha256 !== 'string' || sha256 === '') {
    throw new Error('usage: import learn <sha256> <candidateId> [--title <title>] [--name <file>] [--transpose N] [--language <code>]')
  }
  if (typeof candidateId !== 'string' || candidateId === '') {
    throw new Error(`missing candidate id: "import analyze" prints the line ids, e.g. import learn ${sha256} t1c0`)
  }
  const transpose = flags.has('transpose') ? Number(flags.get('transpose')) : 0
  if (!Number.isInteger(transpose) || Math.abs(transpose) > 24) {
    throw new Error('--transpose must be a whole number of semitones within ±24')
  }
  const title = textFlag(flags, 'title')
  const name = textFlag(flags, 'name')
  const language = textFlag(flags, 'language')
  const result = learn(service, {
    sha256,
    candidateId,
    transpose,
    ...(title === undefined ? {} : { title }),
    ...(name === undefined ? {} : { name }),
    ...(language === undefined ? {} : { language }),
  })
  if (jsonWanted(flags)) return json(result)
  const song = result.song
  return [
    `Learned ${song.id} "${song.title}" — ${song.notes} notes, ${song.lines} lines, ${song.durationSec.toFixed(1)}s`,
    `  line: ${song.line}`,
    ...result.diagnostics.map((entry) => `  ! ${entry}`),
    `Next: "song brief ${song.id}" for the note counts and the range to sing, "lyrics update ${song.id}" to write lyrics.`,
  ].join('\n')
}

const SCORE_DOWNLOAD_TIMEOUT_MS = 30_000

/**
 * Download an http(s) URL with a hard size cap and a usable file name.
 *
 * @param {string} rawUrl
 * @param {number} limit Maximum byte count (maxMidiBytes).
 * @returns {Promise<{ bytes: Uint8Array, name: string }>}
 */
async function fetchScoreBytes(rawUrl, limit) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`invalid URL ${JSON.stringify(rawUrl)}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`only http(s) URLs can be downloaded, not ${JSON.stringify(url.protocol)}`)
  }
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(SCORE_DOWNLOAD_TIMEOUT_MS),
      headers: { accept: '*/*', 'user-agent': 'dclilt-svs' },
    })
  } catch (error) {
    throw new Error(`could not download ${JSON.stringify(rawUrl)}: ${error?.message ?? 'network error'}`)
  }
  if (!response.ok) throw new Error(`could not download ${JSON.stringify(rawUrl)}: HTTP ${response.status}`)

  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    throw new Error(`a score file is at most ${limit} bytes, but this download declares ${declared}`)
  }

  const chunks = []
  let total = 0
  if (response.body !== null) {
    const reader = response.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > limit) {
          await reader.cancel().catch(() => {})
          throw new Error(`a score file is at most ${limit} bytes, download exceeded the limit`)
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
  }
  if (total === 0) throw new Error(`downloaded file from ${JSON.stringify(rawUrl)} is empty`)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  const finalUrl = response.url ? new URL(response.url) : url
  const disposition = response.headers.get('content-disposition') ?? ''
  const starMatch = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  const plainMatch = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)
  let candidate = ''
  try {
    if (starMatch) candidate = decodeURIComponent(starMatch[1].trim())
  } catch { /* fall back to plain filename */ }
  if (!candidate && plainMatch) candidate = plainMatch[1].trim()
  if (!candidate) candidate = finalUrl.searchParams.get('fname') || ''
  if (!candidate) {
    let pathPart = finalUrl.pathname
    try { pathPart = decodeURIComponent(finalUrl.pathname) } catch { /* keep raw escaped pathname */ }
    candidate = basename(pathPart.replace(/\/+$/, ''))
  }
  const clean = candidate.split(/[\\/]/).pop().replace(/[\u0000-\u001f:*?"<>|]+/g, '').trim()
  return { bytes, name: clean || 'download' }
}

/**
 * Read score bytes for the import verbs: a cached upload by sha256, a local
 * file, or a direct http(s) download URL.
 *
 * @param {string} spec
 * @returns {Promise<{ bytes: Uint8Array, name: string }>}
 */
async function readScoreBytes(spec) {
  if (/^[0-9a-f]{64}$/.test(spec)) {
    const bytes = readCachedImport(spec)
    if (bytes !== undefined) return { bytes, name: 'upload' }
    throw new Error(`no upload ${spec} is in the transient import cache; analyze the file path or URL again`)
  }
  const limit = readConfig().maxMidiBytes
  if (/^https?:\/\//i.test(spec)) return fetchScoreBytes(spec, limit)
  let stat
  try {
    stat = statSync(spec)
  } catch {
    throw new Error(`cannot read ${JSON.stringify(spec)}; give a local file path, a downloadable http(s) URL, or the sha256 of a cached upload (a OneBot file_id is not a local path)`)
  }
  if (!stat.isFile()) throw new Error(`${JSON.stringify(spec)} is not a regular file`)
  // No extension or content pre-filter: bytes go straight to registered importers.
  // Refuse only on resource size before reading, so an oversized file never
  // lands in memory; analyze holds the same limit over the bytes themselves.
  if (stat.size > limit) throw new Error(`a score file is at most ${limit} bytes, but this one is ${stat.size}`)
  return { bytes: readFileSync(spec), name: basename(spec) }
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
 * @returns {{ line: number, text: string, language?: string }[]}
 * @throws {Error} On unbalanced markers or a block without a number.
 */
export function parseLyricBlocks(text) {
  const lines = String(text).split(/\r?\n/)
  /** @type {{ line: number, text: string, language?: string }[]} */
  const blocks = []
  let open = false
  /** @type {number | undefined} */
  let line
  /** @type {string | undefined} */
  let language
  /** @type {string[]} */
  let body = []
  for (const raw of lines) {
    const start = /^\s*#\s*START_UPDATE\s*(\d+)?(?:\s+(\S+))?\s*$/.exec(raw)
    if (start !== null) {
      if (open) throw new Error('a "# START_UPDATE" block is still open; close it with "# END_UPDATE"')
      open = true
      line = start[1] === undefined ? undefined : Number(start[1])
      language = start[2] === undefined ? undefined : start[2]
      body = []
      continue
    }
    if (/^\s*#\s*END_UPDATE\s*$/.test(raw)) {
      if (!open) throw new Error('"# END_UPDATE" without a "# START_UPDATE"')
      open = false
      const content = body.join('\n').trim()
      if (line === undefined) {
        const numbered = /^(\d+)\s*:?\s*(?:(\S+)\s*:?)?$/.exec(body.find((entry) => entry.trim() !== '') ?? '')
        if (numbered !== null) {
          line = Number(numbered[1])
          if (language === undefined && numbered[2] !== undefined) language = numbered[2]
          const firstNonEmpty = body.findIndex((entry) => entry.trim() !== '')
          body = body.slice(firstNonEmpty + 1)
        }
      }
      if (line === undefined) throw new Error('a "# START_UPDATE" block needs a line number')
      const lyric = body.join('\n').trim()
      if (lyric === '') throw new Error(`the block for line ${line} is empty`)
      blocks.push({ line, text: lyric, ...(language === undefined ? {} : { language }) })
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
  // One line, no indentation: every consumer of `--json` here is a program
  // (or a model), and the two-space form was a third of the bytes.
  return JSON.stringify(value)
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
    language: normalizeLanguage(song.language) || DEFAULT_LANGUAGE,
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
    `version: ${caps.version}`,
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

/** @returns {string} 语法提示词，单屏可读。 */
export function helpText() {
  return [
    'svs 歌曲库 CLI：svs <组> <动词> …（命令串可省略 "svs" 前缀）',
    '',
    '## 命令（输出类命令支持 --json：单行 JSON 替代表格）',
    'caps | help | version [--json]（version 查当前 DClilt 版本号；--version / -v 等价）',
    'svs audio <jobId> [--mode voice|file] [--json]（按合成任务 id 找回或发送已缓存音频；voice=语音消息，file=音频文件）',
    'svs guide [list|<name>] [--json]（技能库：内置+用户技能；guide compose=乐段旋律创作/参数指南，写新歌前先读）',
    'svs guide install <目录|SKILL.md|URL> [--name N] [--force] | remove <name>（添加/删除用户技能；URL 须指向原始 SKILL.md 文本）',
    '创作与一切修改请用画布工具（模型工具入口已收敛）：svs_melody 生成写画布；svs_canvas_read 查看源文本、svs_canvas_edit 改音高/时值/词/移调/平移；svs_canvas 管理草稿生命周期（load 载入曲库曲目 / undo / clear / save 入库）；svs_sing({canvas:true}) 试听画布。',
    '（本机 CLI 仍可用 compose/edit/lyrics update 管理本地谱面；模型工具 svs 会拒绝这三个命令并指引画布。）',
    'svs usage [--json]（查合成账户配额与用量：套餐、窗口、已用/剩余 credits、调用与音频/GPU 时长；只读）',
    'svs import analyze <file|url|sha256> | learn <sha256> <candId> [--title T] [--name F] [--transpose N] [--language code]',
    'svs song brief <id|歌名> [--variant v2]（演唱前看这一屏：每行歌词/音符数/静音/标注 + range 与每行音节数）',
    'svs song list [--limit N] | show <id> | rename <id> <title> | intro <id> [<txt>（省略=清空）] | language <id> [<code>] | copy <id> [--title T]',
    '         breaks <id> [<note>,...] [--gap B | --none] [--dry-run] | retime <id>（查看 bpm） | delete <id> --yes',
    'svs lyrics show <id> [--lines 1,3-5] [--variant v2] | update <id>（读 stdin 块）',
    'svs notes show <id> [--lines 1,3-5] [--variant v2] [--full]（音高视图；演唱不需要，--full 加 midi/start/dur）',
    'svs annotations show <id> [--lines 1,3-5] | add <id> --line <n> [--kind sing|section|general] <text>',
    '                update <id> <aid> [--line <n>] [--kind ...] [<text>] | remove <id> <aid> | clear <id> [--line <n>] --yes',
    '',
    '## 规则',
    '- 行号 1-based；--lines 1,3-5 = 行 1/3/4/5',
    '- <id> 处可写歌名（精确或不歧义的前缀）；重名/多义时报候选，此时用 id',
    '- break = 1-based 音符号：song breaks sq_1 5,9 → 行2起于音符5，行3起于音符9；音符1恒为行1起点',
    '- 音符全曲从 1 编号：lyrics show 给每行区间，notes show 给音符号',
    '- 新建曲目（文件导入与 compose 写谱）中未提供歌词的音符默认填“呐”（zh）或“la”（其他语言）；之后仍可 lyrics update 修改',
    '- --variant v2 按变体读谱；编辑可移动音符，其行/音符号可能异于原曲',
    '- 引号保留空格：song rename sq_1 "晚风 轻"',
    '- 演唱语言：歌曲有默认语言（song language <id> [<code>]，默认 zh）；svs_sing 的 language 省略时用歌曲语言，syllableLines[].language 可逐行覆盖以混唱；须为声库支持的演唱语言。zh 写无声调拼音音节，其他语言按该语言写发音音节（英文一音符一音节、多音节词拆开写）',
    '- 拖音续音符 "-" 可不写：svs_sing 的 syllableLines[].syllables 只给该行发声位（非 "-" 槽位）的音节，系统按该行已有拖音结构原位补 "-"（song brief 每行 slots 即发声位数）；写满每音一个（含 "-"）则按所写指定拖音',
    '',
    '## compose（仅本机 CLI；写谱，写前先读 svs guide compose）',
    'lines[].notes 是空格分隔的 token：音高:拍数（C4:1、F#4:0.5、C4:0.25、R:1 休止；拍数省略=1，可写 n/d 分数）；',
    '音高可用 MIDI 数字（60:1）；音符按书写顺序连续排布，不写 start；行界即分行；',
    'lyrics 可选且音节数须等于该行音符数，省略时按该行语言填默认音节（zh “呐”，其他 “la”）；第 1 行开头与最后一行末尾不能有 R；',
    'language 可选（默认 zh），行可写 language 覆盖以混唱（zh 行按字分音节，非 zh 行按空格分）；相同谱面（title/bpm/meter/language/lines）重复提交返回既有曲目。',
    '',
    '## 加歌',
    '1. import analyze：读上传（本地文件路径、可直接下载的 http(s) URL 或已缓存 sha256；OneBot file_id 不是本地路径，需先换可下载直链），按内容自动匹配已注册导入器（如 MIDI、DSPX），不按扩展名前置过滤；无法解析时报错并列出支持的格式；成功则按轨/声道列出可唱候选及测量事实',
    '2. 旋律取舍归人：列候选并询问，绝不擅自 learn',
    '3. import learn：存一条成歌；sha256=上传，candId=候选；分行跟随静音，之后可用 song breaks 调整；--transpose 单位半音；--name 记录原文件名；--language 指定歌曲默认语言（缺省沿用候选自带语言）',
    '',
    '## 静音与换气',
    'lyrics show 标注音符后的静音（"rest after 8: 1 s"）；换气规则不是"静音够长"这么简单：',
    '行内静音 ≥0.15 s 即可换气；行末（分句处）要先让 0.3 s 给下一句开头，故需 ≥0.45 s。',
    'song brief 末行的 "breathe ..." 直接列出可换气的音符号，照抄即可；不可用的位置在送唱前就会被拒绝。',
    '',
    '## lyrics update（仅本机 CLI）',
    '每行一块，标记外文本忽略；行号后可加语言短码（如 en）：',
    '  # START_UPDATE 2 en',
    '  la la la',
    '  # END_UPDATE',
    '一音符一音节：zh 句 CJK 每字一音节、其他文字按空格分；非 zh 句按空格分；音节数须等于 song brief 给出的该行音符数。',
    '',
    '## annotations',
    '行级提示：sing(默认，演唱) | section(结构) | general(其他)；text 单行；仅供模型参考，不进合成、不改变音频。',
    '  svs annotations add sq_1 --line 2 --kind sing "副歌加强气息，句尾渐弱"',
    '  分行变动时，标注随其旧行首音符迁入新行。',
  ].join('\n')
}