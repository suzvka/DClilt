/**
 * Editing a learned song in place — the one document mutation the core owns.
 *
 * A song is a document: notes, the line breaks over them, per-note syllables,
 * line annotations, a title and an intro. The panel, the CLI and any other base
 * send the same patch shape; this module validates it and stores it once, so an
 * adapter cannot invent a second (slightly different) editing rule.
 *
 * Every patch field is optional:
 *
 * - `expectedUpdatedAt` optimistic concurrency token; mismatch is a conflict.
 * - `breaks` note indices (0-based) that begin a new line.
 * - `lines` `{ first, last }` bounds, converted to breaks.
 * - `syllableEdits` sparse per-note lyrics, `{ index, syllable }`.
 * - `language` the song default language, marked `manual.language`.
 * - `languageEdits` sparse per-note language overrides, `{ index, language }`; an empty code clears it.
 * - `tempo` the song's BPM, written into `score.tempo` and marked `manual.tempo`.
 * - `title`, `intro`.
 * - `annotations` the complete line-level hint list, `{ id?, line, kind?, text }`.
 *
 * @module svs/core/editing
 */

import { getSong, updateSong, withLibraryLock, MAX_INTRO, MAX_TITLE } from './library.js'
import { applyLanguageEdits, applySyllableEdits, publicSong } from './ingest.js'
import { ERROR_CODES, svsError } from './errors.js'
import { normalizeAnnotations, remapAnnotations } from './annotations.js'
import { assertLines, breaksOf, buildLines, normalizeLines, parseLanguageCode } from './score.js'
import { beatNotesOfDoc, withDocLanguage } from './document.js'

/**
 * Apply a patch to one in-memory song record.
 *
 * Exported so an importer or a test can reuse the exact rules without touching
 * the library. A throw leaves the caller's record unwritten, which is what
 * makes an update atomic.
 *
 * @param {any} record A song record (mutated in place).
 * @param {object} [patch] See the module header.
 * @returns {any} The same record.
 * @throws {Error} On an invalid line set or syllable edit.
 */
export function applyEdit(record, patch = {}) {
  try {
    return applyPatch(record, patch)
  } catch (error) {
    // Score helpers throw plain Errors; the document edit classifies them so
    // every adapter can map one code instead of guessing from the message.
    if (error?.code !== undefined) throw error
    throw svsError(ERROR_CODES.INVALID, error instanceof Error ? error.message : String(error))
  }
}

/** @param {any} record @param {object} patch */
function applyPatch(record, patch) {
  const currentLines = Array.isArray(record.lines) ? record.lines : []
  const noteView = record.score ? beatNotesOfDoc(record.score) : record.notes
  /** @type {object[]} */
  let nextLines = currentLines
  if (Array.isArray(patch.breaks)) {
    nextLines = buildLines(noteView, patch.breaks)
  } else if (Array.isArray(patch.lines)) {
    const bounds = normalizeLines(patch.lines)
    assertLines(noteView.length, bounds)
    nextLines = buildLines(noteView, breaksOf(bounds))
  }

  // A line hint follows the first note of its old line into the new line set,
  // so changing breaks never silently moves a hint to unrelated music. The
  // list is validated against the resulting line count before anything is
  // assigned, which is what keeps one bad annotation from half-applying.
  const nextAnnotations = patch.annotations === undefined
    ? (nextLines === currentLines ? undefined : remapAnnotations(record.annotations ?? [], currentLines, nextLines))
    : normalizeAnnotations(patch.annotations, nextLines.length)

  if (nextLines !== currentLines) {
    // `breaks` is the stored line truth; assigning `lines` too keeps plain
    // spread copies (no accessor) readable for callers of `applyEdit`.
    record.breaks = breaksOf(nextLines)
    record.lines = nextLines
    markManualLines(record)
  }
  if (nextAnnotations !== undefined) record.annotations = nextAnnotations

  applySyllableEdits(record, patch.syllableEdits)
  if (patch.language !== undefined) {
    if (typeof patch.language !== 'string') throw new Error('language must be a language code such as "zh" or "en"')
    record.language = parseLanguageCode(patch.language, { where: 'language' })
    if (record.score !== undefined) record.score = withDocLanguage(record.score, record.language)
    record.manual = { ...(record.manual ?? {}), language: true }
  }
  applyLanguageEdits(record, patch.languageEdits)

  if (patch.tempo !== undefined) {
    if (typeof patch.tempo !== 'number' || !Number.isFinite(patch.tempo) || patch.tempo <= 0) {
      throw new Error('tempo must be a positive number')
    }
    record.score = { ...record.score, tempo: patch.tempo }
    record.manual = { ...(record.manual ?? {}), tempo: true }
  }
  if (typeof patch.title === 'string' && patch.title.trim() !== '') {
    record.title = patch.title.trim().slice(0, MAX_TITLE)
    if (record.score !== undefined) record.score = { ...record.score, name: record.title }
    record.manual = { ...(record.manual ?? {}), title: true }
  }
  if (typeof patch.intro === 'string') {
    record.intro = patch.intro.slice(0, MAX_INTRO)
    record.manual = { ...(record.manual ?? {}), intro: true }
  }
  if (patch.annotations !== undefined) {
    record.manual = { ...(record.manual ?? {}), annotations: true }
  }
  return record
}

/**
 * Apply a patch to a stored song and write it once.
 *
 * @param {string} id
 * @param {object} [patch] See the module header.
 * @returns {object} The panel-facing summary (`publicSong`), without notes.
 * @throws {Error & { code: string }} `invalid`, `not-found` or `conflict`.
 */
export function editSong(id, patch = {}) {
  if (typeof id !== 'string' || id === '') {
    throw svsError(ERROR_CODES.INVALID, 'a song id is required')
  }
  if (patch === null || typeof patch !== 'object') {
    throw svsError(ERROR_CODES.INVALID, 'the edit body must be a JSON object')
  }
  return withLibraryLock(() => {
    const current = getSong(id)
    if (current === undefined) {
      throw svsError(ERROR_CODES.NOT_FOUND, `no song has id ${JSON.stringify(id)}`)
    }
    if (patch.expectedUpdatedAt !== undefined && patch.expectedUpdatedAt !== current.updatedAt) {
      throw svsError(ERROR_CODES.CONFLICT, '曲目已在别处更新。请重新打开后再编辑。', {
        currentUpdatedAt: current.updatedAt,
      })
    }
    return publicSong(updateSong(id, (record) => applyEdit(record, patch)))
  })
}

/** @param {any} record */
function markManualLines(record) {
  record.segmentation = { ...(record.segmentation ?? {}), mode: 'manual', at: new Date().toISOString() }
  record.manual = { ...(record.manual ?? {}), lines: true }
}
