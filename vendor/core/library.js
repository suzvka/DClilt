/**
 * On-disk song library.
 *
 * Layout below the data directory the embedding adapter chose:
 *
 * ```
 * config.json          synth endpoint + ingest defaults
 * library.json         song manifest (atomic rewrite); each record holds host
 *                      metadata, line breaks and `scorePath` (library version 8)
 * scores/<id>.osr      omni-score StudioDoc v2 per song, referenced relatively
 * sources/<sha>.mid    immutable uploaded score bytes, content-addressed
 * media/<id>.<ext>     rendered audio cache keyed by job id (or content hash),
 *                      pruned oldest-first past `mediaCacheLimitMB`
 * ```
 *
 * Storing the original bytes content-addressed is what makes `pipelineVersion`
 * meaningful. The score file itself is format-neutral (`StudioDoc` v2), so
 * lines, beat notes and bpm are projections derived on read and never
 * persisted in the manifest.
 *
 * @module svs/core/library
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ensureSongDocument, hydrateSong, persistedSong } from './document.js'
import { withFileLock } from './file-lock.js'
import { builtinProvider, normalizeConfig } from './providers.js'
import {
  STORAGE_VERSION, readScoreFile, resolveScoreFilePath, writeJsonAtomic, writeScoreFile,
} from './score-files.js'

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
    writeJsonAtomic(path, initial)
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
  writeJsonAtomic(join(svsHome(), 'config.json'), next)
  return next
}

/** Longest title an agent or a human may set. */
export const MAX_TITLE = 120
/** Longest intro an agent or a human may set. */
export const MAX_INTRO = 2000

/** The on-disk shape this build writes. Older records are migrated at startup. */
export const LIBRARY_VERSION = STORAGE_VERSION

/** @returns {string} */
function manifestPath() {
  return join(svsHome(), 'library.json')
}

/** Cross-process lock path for `library.json` + `scores/*.osr` mutations. */
export function libraryLockPath() {
  return join(svsHome(), 'locks', 'library.lock')
}

/**
 * Serialize a synchronous library read-modify-write section across processes.
 * Re-entrant inside one process for synchronous callbacks (`putSong`, `editSong`).
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function withLibraryLock(fn) {
  return withFileLock(libraryLockPath(), fn)
}

/**
 * Read the raw song manifest without loading any `.osr` score files.
 * @returns {{ version: number, songs: object[] }}
 */
function readManifest() {
  const path = manifestPath()
  if (!existsSync(path)) return { version: LIBRARY_VERSION, songs: [] }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.songs)) {
      return { version: LIBRARY_VERSION, songs: [] }
    }
    return { version: typeof parsed.version === 'number' ? parsed.version : 1, songs: parsed.songs }
  } catch {
    throw new Error(`library.json is unreadable; move ${path} aside to start over`)
  }
}

/** @param {object[]} songs */
function writeManifest(songs) {
  writeJsonAtomic(manifestPath(), { version: LIBRARY_VERSION, songs })
}

/**
 * Load one manifest record together with its external `.osr` score.
 * @param {object} record
 */
function loadSongRecord(record) {
  if (record === null || typeof record !== 'object') {
    throw new Error('library.json contains a non-object song record')
  }
  if (record.formatVersion !== LIBRARY_VERSION || typeof record.scorePath !== 'string') {
    throw new Error(
      `song ${JSON.stringify(record.id ?? '(unknown)')} is not migrated to library version ${LIBRARY_VERSION}; restart DClilt to run startup migration`,
    )
  }
  const file = resolveScoreFilePath(svsHome(), record.scorePath, 'scores')
  const score = readScoreFile(file, `song ${record.id}`)
  return hydrateSong({ ...record, score })
}

/**
 * Read every stored song with its score loaded from `.osr`.
 * @returns {{ version: number, songs: object[] }}
 */
export function readLibrary() {
  const manifest = readManifest()
  return { version: LIBRARY_VERSION, songs: manifest.songs.map(loadSongRecord) }
}

/**
 * Write the whole library (scores first, then the manifest).
 * @param {{ version?: number, songs: object[] }} library
 */
export function writeLibrary(library) {
  return withLibraryLock(() => writeLibraryLocked(library))
}

function writeLibraryLocked(library) {
  ensureDir()
  const songs = Array.isArray(library?.songs) ? library.songs : []
  const persisted = songs.map((song) => {
    if (song === null || typeof song !== 'object') throw new Error('library song must be an object')
    if (song.score !== undefined && song.score !== null) {
      ensureSongDocument(song)
      hydrateSong(song)
      const file = resolveScoreFilePath(svsHome(), song.scorePath, 'scores')
      writeScoreFile(file, song.score, `song ${song.id}`)
      return persistedSong(song)
    }
    if (song.formatVersion !== LIBRARY_VERSION || typeof song.scorePath !== 'string') {
      throw new Error(`song ${JSON.stringify(song.id ?? '(unknown)')} is missing its score document`)
    }
    return persistedSong(song)
  })
  writeManifest(persisted)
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

/**
 * Manifest summaries newest first by creation time (scores are not loaded).
 * @returns {object[]}
 */
export function listSongs() {
  const stamp = (song) => String(song.createdAt ?? song.ingest?.createdAt ?? '')
  return readManifest().songs.slice().sort((a, b) => stamp(b).localeCompare(stamp(a)))
}

/** @param {string} id @returns {object | undefined} */
export function getSong(id) {
  const record = readManifest().songs.find((song) => song?.id === id)
  return record === undefined ? undefined : loadSongRecord(record)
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
  if (byId !== undefined) return loadSongRecord(byId)
  const titlesOf = (matches) => matches.map((entry) => `${entry.id} "${entry.title}"`).join(', ')
  const titled = wanted === '' ? [] : songs.filter((entry) => String(entry.title ?? '').trim() === wanted)
  if (titled.length === 1) return loadSongRecord(titled[0])
  if (titled.length > 1) throw new Error(`${titled.length} songs are titled ${JSON.stringify(wanted)}; use the id: ${titlesOf(titled)}`)
  const prefixed = wanted === '' ? [] : songs.filter((entry) => String(entry.title ?? '').startsWith(wanted))
  if (prefixed.length === 1) return loadSongRecord(prefixed[0])
  if (prefixed.length > 1) throw new Error(`${prefixed.length} songs start with ${JSON.stringify(wanted)}; use the id: ${titlesOf(prefixed)}`)
  const known = titlesOf(songs.slice(0, 12))
  throw new Error(`no song is ${JSON.stringify(wanted)}${known === '' ? '' : `; known songs: ${known}`}`)
}

/**
 * Insert or replace one song.
 * @param {object} song
 */
export function putSong(song) {
  return withLibraryLock(() => putSongLocked(song))
}

/** Unlocked inner implementation; callers already hold the library lock. */
function putSongLocked(song) {
  ensureSongDocument(song)
  hydrateSong(song)
  const file = resolveScoreFilePath(svsHome(), song.scorePath, 'scores')
  writeScoreFile(file, song.score, `song ${song.id}`)
  const manifest = readManifest()
  const songs = manifest.songs.slice()
  const index = songs.findIndex((entry) => entry?.id === song.id)
  const persisted = persistedSong(song)
  if (index === -1) songs.push(persisted)
  else songs[index] = persisted
  ensureDir()
  writeManifest(songs)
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
  const now = new Date().toISOString()
  const copy = {
    ...JSON.parse(JSON.stringify(persistedSong(origin))),
    score: JSON.parse(JSON.stringify(origin.score)),
    id: freshSongId(),
    title: typeof overrides.title === 'string' && overrides.title.trim() !== ''
      ? overrides.title.trim()
      : `${origin.title} (copy)`,
    copiedFrom: { songId: origin.id, at: now },
    createdAt: now,
    updatedAt: now,
  }
  if (typeof overrides.intro === 'string') copy.intro = overrides.intro
  delete copy.scorePath
  putSong(copy)
  return copy
}

/**
 * @returns {string} An unused `sq_<8 hex>` id.
 */
export function freshSongId() {
  const existing = new Set(readManifest().songs.map((song) => song?.id))
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = `sq_${randomBytes(4).toString('hex')}`
    if (!existing.has(id)) return id
  }
  throw new Error('could not allocate a song id')
}

/**
 * @param {string} id
 * @returns {boolean} Whether a song was removed.
 */
export function removeSong(id) {
  return withLibraryLock(() => removeSongLocked(id))
}

function removeSongLocked(id) {
  const manifest = readManifest()
  const before = manifest.songs.length
  const target = manifest.songs.find((song) => song?.id === id)
  const songs = manifest.songs.filter((song) => song?.id !== id)
  if (songs.length === before) return false
  ensureDir()
  writeManifest(songs)
  if (target !== undefined && typeof target.scorePath === 'string') {
    try {
      rmSync(resolveScoreFilePath(svsHome(), target.scorePath, 'scores'), { force: true })
    } catch {
      // A malformed legacy path must not prevent removing the manifest entry.
    }
  }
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
  const referenced = new Set(readManifest().songs.map((song) => song.source?.sha256).filter(Boolean))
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