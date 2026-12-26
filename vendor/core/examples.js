/**
 * Bundled example songs.
 *
 * Like bundled skills (`skills/<name>/SKILL.md`), example songs ship inside the
 * package under `examples/<name>/`:
 *
 * ```
 * examples/<name>/song.json    one stored song record (legacy library v7
 *                              shape, converted to a StudioDoc v2 `.osr`
 *                              when seeded into a fresh library; breaks +
 *                              host metadata)
 * examples/<name>/source.mid   original score bytes named by `source.sha256`
 * ```
 *
 * Seeding only runs while `library.json` does not exist yet: a fresh data
 * directory starts with the examples in its library, and a library that
 * already exists is never touched, so an example a user edits or deletes stays
 * that way.
 *
 * @module svs/core/examples
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureSongDocument, hydrateSong } from './document.js'
import { LIBRARY_VERSION, putSource, svsHome, writeLibrary } from './library.js'

/** Package-root `examples/` (next to `core/`). */
const BUNDLED_ROOT = fileURLToPath(new URL('../examples/', import.meta.url))

/**
 * Read the bundled examples without touching the library.
 * @returns {{ song: object, source?: Uint8Array }[]}
 */
function readExamples() {
  if (!existsSync(BUNDLED_ROOT)) return []
  const names = readdirSync(BUNDLED_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const examples = []
  for (const name of names) {
    const dir = join(BUNDLED_ROOT, name)
    const songFile = join(dir, 'song.json')
    if (!existsSync(songFile)) continue
    const song = JSON.parse(readFileSync(songFile, 'utf8'))
    ensureSongDocument(song)
    hydrateSong(song)
    const sourceFile = join(dir, 'source.mid')
    examples.push({
      song,
      ...(existsSync(sourceFile) ? { source: new Uint8Array(readFileSync(sourceFile)) } : {}),
    })
  }
  return examples
}

/**
 * Install the bundled example songs into a fresh library.
 *
 * Does nothing when `library.json` already exists, so it is safe to call on
 * every start. The source file is verified against the record's
 * `source.sha256` before anything is written.
 *
 * @returns {{ seeded: string[] }} Ids written; empty when the library already existed.
 */
export function seedExamples() {
  if (existsSync(join(svsHome(), 'library.json'))) return { seeded: [] }
  const examples = readExamples()
  if (examples.length === 0) return { seeded: [] }
  for (const { song, source } of examples) {
    if (source === undefined) continue
    const sha = createHash('sha256').update(source).digest('hex')
    if (song.source?.sha256 !== sha) {
      throw new Error(`bundled example ${JSON.stringify(song.id)}: source.mid does not match source.sha256`)
    }
  }
  for (const { source } of examples) {
    if (source !== undefined) putSource(source)
  }
  writeLibrary({ version: LIBRARY_VERSION, songs: examples.map(({ song }) => song) })
  return { seeded: examples.map(({ song }) => song.id) }
}
