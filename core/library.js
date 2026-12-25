/**
 * On-disk song library.
 *
 * Layout below the data directory the embedding adapter chose:
 *
 * ```
 * config.json          synth endpoint + ingest defaults
 * library.json         song manifest (atomic rewrite); each record holds a
 *                      canonical ScoreDoc in `score` plus its line breaks
 *                      (`breaks`) (library version 7)
 * sources/<sha>.mid    immutable uploaded score bytes, content-addressed
 * media/<id>.<ext>     rendered audio cache keyed by job id (or content hash),
 *                      pruned oldest-first past `mediaCacheLimitMB`
 * ```
 *
 * Storing the original bytes content-addressed is what makes `pipelineVersion`
 * meaningful. The stored document itself is format-neutral (`score` + line
 * breaks), so lines, beat notes and bpm are projections derived on read and
 * never persisted.
 *
 * @module svs/core/library
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { breaksOfLines, createScoreDoc, ensureSongDocument, hydrateSong, persistedSong } from './document.js'
import { builtinProvider, normalizeConfig } from './providers.js'

/** Default synth settings written on first read. */
export const DEFAULT_CONFIG = {
  /** Registered synth provider id; empty selects the only one registered. */
  synthProvider: 'dcsynth',
  /** Reference HTTP provider: POST target. Empty = not configured. */
  synthUrl: '',
  /** Environment variable holding the bearer token for that endpoint. */
  synthKeyEnv: 'DCSYNTH_API_TOKEN',
  /** Selected service provider id (see `providers`). */
  activeProvider: 'dcsynth',
  /** Service provider connections (DCSVS protocol); built-in DCsynth first, then custom ones. */
  providers: [builtinProvider()],
  /** Voicebank requested when the caller names none. */
  defaultVoice: '',
  /** Silence in beats that starts a new phrase. */
  phraseGapBeats: 1.5,
  /** Upload cap for one score file. */
  maxMidiBytes: 4 * 1024 * 1024,
  /** Register the silent mock provider (development only). */
  enableMockSynth: false,
  /** Deadline for one synth request. */
  timeoutMs: 120_000,
  /** Cap for rendered audio cached under media/, in MiB; the oldest files are pruned past it. */
  mediaCacheLimitMB: 512,
  /** How many phrases may be in flight at once. */
  synthConcurrency: 3,
  /** Extra attempts for one phrase whose failure looks transient. */
  synthRetries: 2,
  // Legacy keys kept for CLI backward compat; normalizeConfig strips them.
  dcsynthToken: '',
  dcsynthSinger: '',
  dcsynthEngine: 'diffsinger',
  dcsynthSpeaker: '',
}

/**
 * Where this process keeps its library: the adapter's choice, else `$SVS_HOME`,
 * else `$DSH_HOME/svs` (what a dsh installation expects), else `~/.svs`.
 *
 * The core never reads a host's environment on its own beyond this fallback
 * chain, so a bot base can put the library wherever it likes.
 * @type {string | undefined}
 */
let configuredDataDir

/**
 * Point the library at one directory. Call once, before the first read; an
 * adapter that embeds the core owns the choice.
 * @param {{ dataDir: string }} options
 */
export function configure({ dataDir }) {
  if (typeof dataDir !== 'string' || dataDir.trim() === '') {
    throw new Error('configure({ dataDir }) needs a non-empty path')
  }
  configuredDataDir = dataDir
}

/** @returns {string} The library root, resolved without touching the disk. */
export function svsHome() {
  if (configuredDataDir !== undefined) return configuredDataDir
  if (process.env.SVS_HOME !== undefined && process.env.SVS_HOME !== '') return process.env.SVS_HOME
  if (process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== '') return join(process.env.DSH_HOME, 'svs')
  return join(homedir(), '.svs')
}

/** @param {...string} parts @returns {string} */
function ensureDir(...parts) {
  const dir = join(svsHome(), ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Read the config file, filling defaults for missing keys. */
export function readConfig() {
  const path = join(svsHome(), 'config.json')
  if (!existsSync(path)) {
    const initial = normalizeConfig(DEFAULT_CONFIG)
    ensureDir()
    writeJson(path, initial)
    return initial
  }
  try {
    return normalizeConfig({ ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(path, 'utf8')) })
  } catch {
    // A corrupt config must not hide the plugin: fall back to defaults and let
    // the next write repair the file.
    return normalizeConfig({ ...DEFAULT_CONFIG })
  }
}

/** @param {Partial<typeof DEFAULT_CONFIG>} patch */
export function writeConfig(patch) {
  const next = normalizeConfig({ ...readConfig(), ...patch })
  writeJson(join(svsHome(), 'config.json'), next)
  return next
}

/**
 * @param {string} path
 * @param {unknown} value
 */
function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
}

/** Longest title an agent or a human may set. */
export const MAX_TITLE = 120
/** Longest intro an agent or a human may set. */
export const MAX_INTRO = 2000

/** The on-disk shape this build writes. Older records need `migrateSong`. */
export const LIBRARY_VERSION = 7

/**
 * Bring one stored record up to the current shape.
 *
 * - **1 → 2** numbered lines from 0 and had no `intro`; version 2 numbers them
 *   from 1, so the line indices and the ranges baked into stored variant ops
 *   both shift by one.
 * - **2 → 3** renamed the stored `phrases` to `lines` (the unit lyrics, notes
 *   and ranges address) and recorded how those lines came to be.
 * - **3 → 4** added line-level `annotations`; older records get an empty list,
 *   which is also what every existing field keeps working with.
 * - **4 → 5** replaced the importer-shaped `notes`/`bpm` fields with a
 *   canonical `score: ScoreDoc` (`@yungui/omni-score`). The beat-note view is
 *   derived on read through non-enumerable accessors.
 * - **5 → 6** replaced the materialized `lines` summary with the break list
 *   (`breaks`). Line summaries are derived from `score` + `breaks` on read.
 * - **6 → 7** added the stored song `language` (default `zh`); per-note
 *   `language` overrides stay optional on `score.notes`.
 *
 * @param {any} song
 * @param {number} version The version the record was written with.
 * @returns {any}
 */
function migrateSong(song, version) {
  const next = { ...song }
  if (typeof next.intro !== 'string') next.intro = ''
  if (version < 7 && (typeof next.language !== 'string' || next.language.trim() === '')) next.language = 'zh'
  if (!Array.isArray(next.annotations)) next.annotations = []
  if (typeof next.createdAt !== 'string') next.createdAt = next.ingest?.createdAt ?? new Date(0).toISOString()
  if (typeof next.updatedAt !== 'string') next.updatedAt = next.createdAt
  if (next.manual === undefined || next.manual === null) next.manual = {}
  if (version < 3) {
    if (Array.isArray(next.phrases) && !Array.isArray(next.lines)) next.lines = next.phrases
    delete next.phrases
    if (next.segmentation === undefined) {
      next.segmentation = {
        mode: 'gap',
        gapBeats: next.ingest?.phraseGapBeats ?? 1.5,
        at: next.createdAt,
      }
    }
  }
  if (version < 2) {
    if (Array.isArray(next.lines)) next.lines = next.lines.map((line, index) => ({ ...line, i: index + 1 }))
    if (Array.isArray(next.variants)) next.variants = next.variants.map(shiftVariant)
  }
  if (version < 5) {
    if (next.score === undefined || next.score === null) {
      const tempo = Number(next.bpm) > 0 ? Number(next.bpm) : 120
      next.score = createScoreDoc({
        name: next.title ?? 'Untitled',
        tempo,
        notes: Array.isArray(next.notes) ? next.notes : [],
      })
    }
    delete next.notes
    delete next.bpm
  }
  if (version < 6) {
    if (!Array.isArray(next.breaks)) next.breaks = breaksOfLines(next.lines)
    delete next.lines
  }
  ensureSongDocument(next)
  return hydrateSong(next)
}

/** @param {any} variant */
function shiftVariant(variant) {
  if (variant === null || typeof variant !== 'object' || !Array.isArray(variant.ops)) return variant
  return {
    ...variant,
    ops: variant.ops.map((op) => op !== null && typeof op === 'object' && typeof op.range === 'string'
      ? { ...op, range: shiftRange(op.range) }
      : op),
  }
}

/**
 * @param {string} range A stored phrase range such as `p4..p7`.
 * @returns {string} The same range numbering from 1.
 */
function shiftRange(range) {
  return range.replace(/^p(\d+)(?:\.\.p?(\d+))?$/, (_whole, from, to) => (
    to === undefined ? `p${Number(from) + 1}` : `p${Number(from) + 1}..p${Number(to) + 1}`
  ))
}

/** @returns {{ version: number, songs: object[] }} */
export function readLibrary() {
  const path = join(svsHome(), 'library.json')
  if (!existsSync(path)) return { version: LIBRARY_VERSION, songs: [] }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(parsed.songs)) return { version: LIBRARY_VERSION, songs: [] }
    const version = typeof parsed.version === 'number' ? parsed.version : 1
    return { version: LIBRARY_VERSION, songs: parsed.songs.map((song) => migrateSong(song, version)) }
  } catch {
    throw new Error(`library.json is unreadable; move ${path} aside to start over`)
  }
}

/** @param {{ version: number, songs: object[] }} library */
export function writeLibrary(library) {
  ensureDir()
  writeJson(join(svsHome(), 'library.json'), {
    version: LIBRARY_VERSION,
    songs: library.songs.map(persistedSong),
  })
}

/**
 * Store score bytes by content hash.
 * @param {Uint8Array} bytes
 * @returns {string} sha256 hex.
 */
export function putSource(bytes) {
  const dir = ensureDir('sources')
  const sha = createHash('sha256').update(bytes).digest('hex')
  const path = join(dir, `${sha}.mid`)
  if (!existsSync(path)) writeFileSync(path, bytes)
  return sha
}

/**
 * @param {string} sha
 * @returns {Uint8Array}
 */
export function readSource(sha) {
  return readFileSync(join(svsHome(), 'sources', `${sha}.mid`))
}

const MEDIA_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/i
const MEDIA_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i

/**
 * Persist a rendered audio buffer under the media directory, atomically named
 * by `id` (or content hash when omitted).
 *
 * The directory is a cache: once it grows past `mediaCacheLimitMB` the oldest
 * files are removed, never the one just stored.
 * @param {Uint8Array} bytes
 * @param {string} format File extension without a dot.
 * @param {string} [id] Optional job id used as the file stem.
 * @returns {{ name: string, file: string }} Route-relative name and absolute path.
 */
export function putMedia(bytes, format, id) {
  const dir = ensureDir('media')
  let stem
  if (id !== undefined) {
    if (typeof id !== 'string' || !MEDIA_ID_PATTERN.test(id)) throw new Error('invalid media id')
    stem = id
  } else {
    stem = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  }
  const safe = /^[a-z0-9]{1,8}$/i.test(format) ? format.toLowerCase() : 'bin'
  const name = `${stem}.${safe}`
  const file = join(dir, name)
  if (!existsSync(file)) {
    const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
    writeFileSync(tmp, bytes)
    renameSync(tmp, file)
  }
  pruneMedia(readConfig().mediaCacheLimitMB * 1024 * 1024, { keep: name })
  return { name, file }
}

/** @param {string} name @returns {string} */
export function mediaPath(name) {
  if (typeof name !== 'string' || !MEDIA_NAME_PATTERN.test(name) || name.includes('..')) {
    throw new Error('invalid media name')
  }
  return join(svsHome(), 'media', name)
}

/**
 * Locate one cached audio file by job id (or exact cached file name).
 *
 * @param {string} id
 * @returns {{ name: string, file: string, format: string, bytes: number, mtimeMs: number } | undefined}
 */
export function findMedia(id) {
  if (typeof id !== 'string' || id.trim() === '') return undefined
  const key = id.trim()
  const dir = join(svsHome(), 'media')
  if (!existsSync(dir)) return undefined

  if (key.includes('.')) {
    let file
    try { file = mediaPath(key) } catch { return undefined }
    const stat = statSync(file, { throwIfNoEntry: false })
    if (stat?.isFile() !== true) return undefined
    const dot = key.lastIndexOf('.')
    return {
      name: key,
      file,
      format: dot >= 0 ? key.slice(dot + 1).toLowerCase() : 'bin',
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
    }
  }

  if (!MEDIA_ID_PATTERN.test(key)) return undefined
  const prefix = `${key}.`
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || name.startsWith('.')) continue
    const ext = name.slice(prefix.length)
    if (!/^[a-z0-9]{1,8}$/i.test(ext)) continue
    const file = join(dir, name)
    const stat = statSync(file, { throwIfNoEntry: false })
    if (stat?.isFile() !== true) continue
    return {
      name,
      file,
      format: ext.toLowerCase(),
      bytes: stat.size,
      mtimeMs: stat.mtimeMs,
    }
  }
  return undefined
}

/**
 * How much rendered audio the media cache holds right now.
 * @returns {{ count: number, bytes: number }}
 */
export function mediaUsage() {
  const dir = join(svsHome(), 'media')
  if (!existsSync(dir)) return { count: 0, bytes: 0 }
  let count = 0
  let bytes = 0
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue
    const stat = statSync(join(dir, name), { throwIfNoEntry: false })
    if (stat?.isFile() !== true) continue
    count++
    bytes += stat.size
  }
  return { count, bytes }
}

/**
 * Delete the oldest cached audio until the directory fits `maxBytes`.
 * @param {number} maxBytes
 * @param {{ keep?: string }} [options] `keep` is never deleted (the file being stored).
 * @returns {{ removed: number, freedBytes: number, remainingBytes: number, remainingCount: number }}
 */
export function pruneMedia(maxBytes, { keep } = {}) {
  const dir = join(svsHome(), 'media')
  if (!existsSync(dir)) return { removed: 0, freedBytes: 0, remainingBytes: 0, remainingCount: 0 }
  const entries = []
  let total = 0
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue
    const stat = statSync(join(dir, name), { throwIfNoEntry: false })
    if (stat?.isFile() !== true) continue
    entries.push({ name, bytes: stat.size, mtimeMs: stat.mtimeMs })
    total += stat.size
  }
  let removed = 0
  let freedBytes = 0
  let remainingCount = entries.length
  if (total > maxBytes) {
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const entry of entries) {
      if (total <= maxBytes) break
      if (entry.name === keep) continue
      rmSync(join(dir, entry.name), { force: true })
      total -= entry.bytes
      freedBytes += entry.bytes
      removed++
      remainingCount--
    }
  }
  return { removed, freedBytes, remainingBytes: total, remainingCount }
}

/**
 * Delete every cached rendered audio file.
 * @returns {{ removed: number, freedBytes: number }}
 */
export function clearMedia() {
  const dir = join(svsHome(), 'media')
  if (!existsSync(dir)) return { removed: 0, freedBytes: 0 }
  let removed = 0
  let freedBytes = 0
  for (const name of readdirSync(dir)) {
    if (name.startsWith('.')) continue
    const path = join(dir, name)
    const stat = statSync(path, { throwIfNoEntry: false })
    if (stat?.isFile() !== true) continue
    rmSync(path, { force: true })
    removed++
    freedBytes += stat.size
  }
  return { removed, freedBytes }
}

/** @returns {object[]} Songs newest first by creation time. */
export function listSongs() {
  const stamp = (song) => String(song.createdAt ?? song.ingest?.createdAt ?? '')
  return readLibrary().songs.slice().sort((a, b) => stamp(b).localeCompare(stamp(a)))
}

/** @param {string} id @returns {object | undefined} */
export function getSong(id) {
  return readLibrary().songs.find((song) => song.id === id)
}

/**
 * Read one song by id, or by the name a conversation actually used.
 *
 * A user says 《晚风》, not `sq_1a2b3c`, and asking the model to list first just
 * to learn an id costs a whole turn before the one call it wanted to make. So:
 * an exact id wins, then an exact title, then a unique title prefix. Anything
 * ambiguous is refused with the candidates — guessing would sing the wrong song.
 *
 * @param {string} ref
 * @returns {object}
 * @throws {Error} When nothing matches, or more than one song does.
 */
export function requireSong(ref) {
  const wanted = String(ref ?? '').trim()
  const songs = listSongs()
  const byId = songs.find((entry) => entry.id === wanted)
  if (byId !== undefined) return byId
  const titlesOf = (matches) => matches.map((entry) => `${entry.id} "${entry.title}"`).join(', ')
  const titled = wanted === '' ? [] : songs.filter((entry) => String(entry.title ?? '').trim() === wanted)
  if (titled.length === 1) return titled[0]
  if (titled.length > 1) throw new Error(`${titled.length} songs are titled ${JSON.stringify(wanted)}; use the id: ${titlesOf(titled)}`)
  const prefixed = wanted === '' ? [] : songs.filter((entry) => String(entry.title ?? '').startsWith(wanted))
  if (prefixed.length === 1) return prefixed[0]
  if (prefixed.length > 1) throw new Error(`${prefixed.length} songs start with ${JSON.stringify(wanted)}; use the id: ${titlesOf(prefixed)}`)
  const known = titlesOf(songs.slice(0, 12))
  throw new Error(`no song is ${JSON.stringify(wanted)}${known === '' ? '' : `; known songs: ${known}`}`)
}

/**
 * Insert or replace one song.
 * @param {object} song
 */
export function putSong(song) {
  ensureSongDocument(song)
  hydrateSong(song)
  const library = readLibrary()
  const index = library.songs.findIndex((entry) => entry.id === song.id)
  if (index === -1) library.songs.push(song)
  else library.songs[index] = song
  writeLibrary(library)
}

/**
 * Read, change and store one song, stamping `updatedAt`.
 * @param {string} id
 * @param {(song: any) => void} mutate Mutates the record in place.
 * @returns {any} The stored record.
 */
export function updateSong(id, mutate) {
  const song = requireSong(id)
  mutate(song)
  song.updatedAt = new Date().toISOString()
  putSong(song)
  return song
}

/**
 * Duplicate a song under a fresh id. Everything travels with it — notes,
 * lines, lyrics, variants, source reference — because a copy is a new
 * document, not a re-import.
 * @param {string} id
 * @param {{ title?: string, intro?: string }} [overrides]
 * @returns {any} The new record.
 */
export function copySong(id, overrides = {}) {
  const origin = requireSong(id)
  const copy = JSON.parse(JSON.stringify(origin))
  const now = new Date().toISOString()
  copy.id = freshSongId()
  copy.title = typeof overrides.title === 'string' && overrides.title.trim() !== ''
    ? overrides.title.trim()
    : `${origin.title} (copy)`
  if (typeof overrides.intro === 'string') copy.intro = overrides.intro
  copy.copiedFrom = { songId: origin.id, at: now }
  copy.createdAt = now
  copy.updatedAt = now
  putSong(copy)
  return copy
}

/**
 * @returns {string} An unused `sq_<8 hex>` id.
 */
export function freshSongId() {
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = `sq_${randomBytes(4).toString('hex')}`
    if (getSong(id) === undefined) return id
  }
  throw new Error('could not allocate a song id')
}

/**
 * @param {string} id
 * @returns {boolean} Whether a song was removed.
 */
export function removeSong(id) {
  const library = readLibrary()
  const before = library.songs.length
  library.songs = library.songs.filter((song) => song.id !== id)
  if (library.songs.length === before) return false
  writeLibrary(library)
  return true
}

/**
 * Append a variant to a stored song.
 * @param {string} songId
 * @param {object} variant
 * @returns {object} The stored song.
 * @throws {Error} When the song is unknown.
 */
export function addVariant(songId, variant) {
  const song = getSong(songId)
  if (song === undefined) throw new Error(`no song ${songId}`)
  song.variants = [...(song.variants ?? []), variant]
  putSong(song)
  return song
}

/** @param {string} id @returns {object | undefined} */
export function findVariant(song, id) {
  if (id === undefined) return undefined
  return (song.variants ?? []).find((variant) => variant.id === id)
}

/** Delete every stored score whose bytes are no longer referenced by a song. */
export function pruneSources() {
  const referenced = new Set(readLibrary().songs.map((song) => song.source?.sha256).filter(Boolean))
  const dir = join(svsHome(), 'sources')
  if (!existsSync(dir)) return 0
  let removed = 0
  for (const name of readdirSync(dir)) {
    const sha = name.replace(/\.mid$/, '')
    if (referenced.has(sha)) continue
    rmSync(join(dir, name), { force: true })
    removed++
  }
  return removed
}