/**
 * Sidecar cache of confirmed singing syllables for library songs.
 *
 * A library song stores written lyrics in its ScoreDoc; the phonetic tokens
 * used to sing a line are explicit inputs (never guessed by G2P). Once a line
 * has been sung successfully, its tokens and the per-token languages they were
 * confirmed in are stored here keyed by a fingerprint of that line's notes
 * (pitch, timing, written syllable, per-note language), so a plain
 * `svs_sing({ songId })` can replay them without asking the model for them
 * again. Languages stay out of the key so replay finds the entry whatever the
 * request default is. Changing any note of the line invalidates just that
 * line's entry.
 *
 * The cache lives beside the library instead of inside `library.json`: singing
 * runs in detached background jobs and must not race with library edits or be
 * blocked by the library's read-only mode.
 *
 * @module svs/core/syllables
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { svsHome } from './library.js'
import { normalizeLanguage } from './languages.js'

/** Most cached lines kept per song/variant before evicting the oldest entries. */
export const MAX_SYLLABLE_ENTRIES = 300

/** Sidecar layout version; older files are ignored and rewritten on the next save. */
const CACHE_VERSION = 2

/** @param {number} value @returns {number} */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * @param {string} songId
 * @param {string | undefined} variantId
 * @returns {string}
 */
function cacheFileKey(songId, variantId) {
  return createHash('sha256').update(`${songId}|${variantId ?? ''}`).digest('hex').slice(0, 24)
}

/**
 * Path of the sidecar file for one song/variant pair.
 * @param {string} songId
 * @param {string | undefined} [variantId]
 * @returns {string}
 */
export function syllableCachePath(songId, variantId) {
  return join(svsHome(), 'syllables', `${cacheFileKey(songId, variantId)}.json`)
}

/**
 * Stable fingerprint of one line's notes (pitch, timing, written syllable and
 * stored per-note language). The confirmed languages live in the entry beside
 * the tokens instead of in the key, so a replay without `lines[].language`
 * still finds the entry and reads the tokens in the language they were
 * confirmed in.
 * @param {object[]} lineNotes
 * @returns {string}
 */
export function lineFingerprint(lineNotes) {
  const payload = {
    notes: lineNotes.map((note) => [
      note.midi,
      round3(note.start),
      round3(note.dur),
      note.syllable ?? '',
      normalizeLanguage(note.language),
    ]),
  }
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

/**
 * @param {string} songId
 * @param {string | undefined} variantId
 * @returns {{ version: number, songId: string, variantId: string | null, entries: Record<string, { syllables: string[], languages?: string[], updatedAt: string }> }}
 */
export function readSyllableCache(songId, variantId) {
  const empty = { version: CACHE_VERSION, songId, variantId: variantId ?? null, entries: {} }
  const path = syllableCachePath(songId, variantId)
  if (!existsSync(path)) return empty
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== CACHE_VERSION) return empty
    if (parsed.entries === null || typeof parsed.entries !== 'object') return empty
    return { ...empty, entries: { ...parsed.entries } }
  } catch {
    return empty
  }
}

/**
 * Look up confirmed syllables for one line, or null when cache misses.
 * @param {string} songId
 * @param {string | undefined} variantId
 * @param {object[]} lineNotes
 * @returns {{ syllables: string[], languages: string[] } | null} `languages`
 *   holds the confirmed language per token, or `[]` when the entry carried none.
 */
export function lookupLineSyllables(songId, variantId, lineNotes) {
  const cache = readSyllableCache(songId, variantId)
  const entry = cache.entries[lineFingerprint(lineNotes)]
  if (entry === null || typeof entry !== 'object' || !Array.isArray(entry.syllables)) return null
  if (entry.syllables.length !== lineNotes.length) return null
  if (entry.syllables.some((token) => typeof token !== 'string' || token.trim() === '')) return null
  const languages = Array.isArray(entry.languages) && entry.languages.length === entry.syllables.length
    ? entry.languages.map((language) => normalizeLanguage(language))
    : []
  return { syllables: [...entry.syllables], languages }
}

/**
 * Merge confirmed line syllables (and the per-token languages they were
 * confirmed in) into the sidecar file atomically.
 * @param {string} songId
 * @param {string | undefined} variantId
 * @param {{ fingerprint: string, syllables: string[], languages?: string[] }[]} updates
 * @returns {boolean} Whether anything was written.
 */
export function writeSyllableLines(songId, variantId, updates) {
  if (!Array.isArray(updates) || updates.length === 0) return false
  const cache = readSyllableCache(songId, variantId)
  const now = new Date().toISOString()
  let changed = false
  for (const update of updates) {
    if (update === null || typeof update !== 'object') continue
    if (typeof update.fingerprint !== 'string' || update.fingerprint === '') continue
    if (!Array.isArray(update.syllables) || update.syllables.length === 0) continue
    if (update.syllables.some((token) => typeof token !== 'string' || token.trim() === '')) continue
    const languages = Array.isArray(update.languages) && update.languages.length === update.syllables.length
      ? update.languages.map((language) => normalizeLanguage(language))
      : null
    cache.entries[update.fingerprint] = {
      syllables: [...update.syllables],
      ...(languages === null ? {} : { languages }),
      updatedAt: now,
    }
    changed = true
  }
  if (!changed) return false
  const keys = Object.keys(cache.entries)
  if (keys.length > MAX_SYLLABLE_ENTRIES) {
    keys.sort((a, b) => String(cache.entries[a]?.updatedAt ?? '').localeCompare(String(cache.entries[b]?.updatedAt ?? '')))
    for (const key of keys.slice(0, keys.length - MAX_SYLLABLE_ENTRIES)) delete cache.entries[key]
  }
  const path = syllableCachePath(songId, variantId)
  mkdirSync(join(svsHome(), 'syllables'), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(cache, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
  return true
}
