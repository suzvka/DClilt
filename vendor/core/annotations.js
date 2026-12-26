/**
 * Line-level inline annotations attached to a learned song.
 *
 * An annotation is a hint for whoever sings the score — usually the model that
 * reads the library: a performance direction ("副歌加强气息，句尾渐弱"), a
 * section marker ("从这里进入桥段"), or any other note about a line. It is
 * deliberately **not** part of the synthesis request: the compile step and the
 * synth providers never see it, because the current services accept no text
 * control. The value of an annotation is that `svs lyrics show` prints it under
 * its line, so the model can decide how to transliterate, breathe and split.
 *
 * Annotations are anchored to a stored line (1-based), not to a note. Changing
 * line breaks remaps them by the line's first note, so a hint follows its music
 * instead of jumping to whatever line happens to reuse the number.
 *
 * @module svs/core/annotations
 */

import { randomBytes } from 'node:crypto'

/** Most annotations one song may hold. */
export const MAX_ANNOTATIONS = 200
/** Longest annotation text, in characters. */
export const MAX_ANNOTATION_TEXT = 500

/** Kinds an annotation may have. `sing` is the default hint. */
export const ANNOTATION_KINDS = ['sing', 'section', 'general']
/** Kind used when a caller omits it. */
export const DEFAULT_ANNOTATION_KIND = 'sing'

/** Human-facing label per kind, shared by the CLI and the panel. */
export const ANNOTATION_KIND_LABELS = {
  sing: '演唱',
  section: '段落',
  general: '注释',
}

/** The id shape this module generates and accepts. */
const ANNOTATION_ID = /^an_[0-9a-z]{4,32}$/

/**
 * @typedef {object} SongAnnotation
 * @property {string} id Stable `an_…` id.
 * @property {number} line 1-based stored line number.
 * @property {'sing'|'section'|'general'} kind What the hint is about.
 * @property {string} text One-line hint, trimmed.
 */

/**
 * @param {string} kind
 * @returns {string} A label for display, falling back to the raw kind.
 */
export function annotationKindLabel(kind) {
  return ANNOTATION_KIND_LABELS[kind] ?? String(kind ?? '')
}

/**
 * Validate and normalize a complete annotation list.
 *
 * The array is authoritative: callers that want to add, edit or remove one
 * annotation pass the whole next list, so the document edit stays a single
 * atomic write. Missing ids are generated; supplied ids must be unique and
 * shaped like one of ours.
 *
 * @param {unknown} value Candidate array.
 * @param {number} lineCount How many lines the song has after the edit.
 * @returns {SongAnnotation[]}
 * @throws {Error} With a message a human can act on.
 */
export function normalizeAnnotations(value, lineCount) {
  if (!Array.isArray(value)) throw new Error('annotations must be an array of { line, kind?, text }')
  if (value.length > MAX_ANNOTATIONS) {
    throw new Error(`a song holds at most ${MAX_ANNOTATIONS} annotations (got ${value.length})`)
  }
  const count = Number(lineCount)
  if (!Number.isInteger(count) || count < 1) {
    throw new Error('annotations need a song with at least one line')
  }

  /** @type {Set<string>} */
  const seen = new Set()
  /** @type {SongAnnotation[]} */
  const out = []
  for (const [index, entry] of value.entries()) {
    const where = `annotation ${index + 1}`
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${where} must be an object like { line: 2, kind: "sing", text: "副歌加强" }`)
    }
    const line = Number(entry.line)
    if (!Number.isInteger(line) || line < 1 || line > count) {
      throw new Error(`${where} has line ${JSON.stringify(entry.line)}; choose 1..${count}`)
    }
    const kind = entry.kind === undefined || entry.kind === null || entry.kind === ''
      ? DEFAULT_ANNOTATION_KIND
      : String(entry.kind)
    if (!ANNOTATION_KINDS.includes(kind)) {
      throw new Error(`${where} has kind ${JSON.stringify(entry.kind)}; choose ${ANNOTATION_KINDS.join(', ')}`)
    }
    if (typeof entry.text !== 'string') throw new Error(`${where} needs text`)
    const text = entry.text.trim()
    if (text === '') throw new Error(`${where} needs non-empty text`)
    if (text.length > MAX_ANNOTATION_TEXT) {
      throw new Error(`${where} is ${text.length} characters; keep an annotation to ${MAX_ANNOTATION_TEXT} or fewer`)
    }
    if (/[\r\n]/.test(text)) throw new Error(`${where} must be one line; annotations are shown inline`)

    let id
    if (entry.id === undefined || entry.id === null || entry.id === '') {
      id = freshId(seen)
    } else {
      id = String(entry.id)
      if (!ANNOTATION_ID.test(id)) {
        throw new Error(`${where} has id ${JSON.stringify(entry.id)}; ids are generated as an_<hex>`)
      }
      if (seen.has(id)) throw new Error(`${where} repeats id ${id}`)
    }
    seen.add(id)
    out.push({ id, line, kind, text })
  }
  return out
}

/**
 * Move annotations with their music when line breaks change.
 *
 * Each annotation follows the first note of the line it was attached to into
 * whichever line now contains that note. A merge can therefore put several
 * annotations on one line, which the display handles; a split keeps a hint with
 * the first half.
 *
 * @param {SongAnnotation[]} annotations Existing, already valid list.
 * @param {{ first: number, last: number }[]} oldLines Lines before the break edit.
 * @param {{ first: number, last: number }[]} newLines Lines after it.
 * @returns {SongAnnotation[]}
 */
export function remapAnnotations(annotations, oldLines, newLines) {
  if (!Array.isArray(annotations) || annotations.length === 0) return []
  const before = Array.isArray(oldLines) ? oldLines : []
  const after = Array.isArray(newLines) ? newLines : []
  if (after.length === 0) return []
  /** @type {SongAnnotation[]} */
  const out = []
  for (const annotation of annotations) {
    const line = Number(annotation?.line)
    const source = before[line - 1]
    if (source === undefined || !Number.isInteger(source.first)) continue
    const anchor = source.first
    const index = after.findIndex((candidate) => candidate.first <= anchor && anchor <= candidate.last)
    if (index === -1) continue
    out.push({ ...annotation, line: index + 1 })
  }
  return out
}

/**
 * @param {any} song
 * @param {number} line 1-based.
 * @returns {SongAnnotation[]} Annotations attached to that line, in stored order.
 */
export function annotationsForLine(song, line) {
  const target = Number(line)
  return (song?.annotations ?? []).filter((annotation) => Number(annotation?.line) === target)
}

/**
 * @param {any} song
 * @returns {number}
 */
export function annotationCount(song) {
  return Array.isArray(song?.annotations) ? song.annotations.length : 0
}

/**
 * @param {Set<string>} seen
 * @returns {string} An unused `an_<8 hex>` id.
 */
function freshId(seen) {
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = `an_${randomBytes(4).toString('hex')}`
    if (!seen.has(id)) return id
  }
  throw new Error('could not allocate an annotation id')
}
