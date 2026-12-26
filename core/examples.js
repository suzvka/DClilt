/**
 * Bundled example songs.
 *
 * Like bundled skills (`skills/<name>/SKILL.md`), example songs ship inside the
 * package under `examples/<name>/`:
 *
 * ```
 * examples/<name>/song.json    one library v8 manifest record (no inline
 *                              `score`, no source MIDI metadata)
 * examples/<name>/score.osr    bundled StudioDoc v2 score file
 * ```
 *
 * Seeding only runs while `library.json` does not exist yet: a fresh data
 * directory starts with the examples in its library, and a library that
 * already exists is never touched, so an example a user edits or deletes stays
 * that way.
 *
 * @module svs/core/examples
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureSongDocument, hydrateSong } from './document.js'
import { LIBRARY_VERSION, svsHome, writeLibrary } from './library.js'
import { readScoreFile } from './score-files.js'

/** Package-root `examples/` (next to `core/`). */
const BUNDLED_ROOT = fileURLToPath(new URL('../examples/', import.meta.url))

/**
 * Read the bundled examples without touching the library.
 * @returns {object[]}
 */
function readExamples() {
  if (!existsSync(BUNDLED_ROOT)) return []
  const names = readdirSync(BUNDLED_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const songs = []
  for (const name of names) {
    const dir = join(BUNDLED_ROOT, name)
    const songFile = join(dir, 'song.json')
    if (!existsSync(songFile)) continue
    const song = JSON.parse(readFileSync(songFile, 'utf8'))
    song.score = readScoreFile(join(dir, 'score.osr'), `bundled example ${JSON.stringify(song.id ?? name)}`)
    ensureSongDocument(song)
    hydrateSong(song)
    songs.push(song)
  }
  return songs
}

/**
 * Install the bundled example songs into a fresh library.
 *
 * Does nothing when `library.json` already exists, so it is safe to call on
 * every start. `writeLibrary` writes each bundled score to `scorePath` and the
 * manifest records to `library.json`.
 *
 * @returns {{ seeded: string[] }} Ids written; empty when the library already existed.
 */
export function seedExamples() {
  if (existsSync(join(svsHome(), 'library.json'))) return { seeded: [] }
  const songs = readExamples()
  if (songs.length === 0) return { seeded: [] }
  writeLibrary({ version: LIBRARY_VERSION, songs })
  return { seeded: songs.map(({ id }) => id) }
}
