/**
 * On-disk score files (`.osr`, omni-score StudioDoc v2) and safe path helpers.
 *
 * Songs and canvases keep their host metadata in JSON manifests and point at
 * an `.osr` file with a root-relative `scorePath`. Paths are always derived by
 * the core from an id / session key; a relative path read back from metadata
 * is validated so it can never escape `scores/` or `canvas/`.
 *
 * @module svs/core/score-files
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { deserializeOsr, serializeOsr } from '@yungui/omni-score'
import { ERROR_CODES, svsError } from './errors.js'

/** On-disk song manifest and score-storage version written by this build. */
export const STORAGE_VERSION = 8

/** Directory below `svsHome()` holding library song scores. */
export const SONG_SCORES_DIR = 'scores'
/** Canvas metadata directory below `svsHome()`. */
export const CANVAS_DIR = 'canvas'

/** A single path segment safe for a song id or canvas session key. */
const SEGMENT_RE = /^[A-Za-z0-9_-]+$/

/** @param {unknown} value @param {string} what @returns {string} */
export function assertPathSegment(value, what) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw svsError(ERROR_CODES.INVALID, `${what} must be a non-empty string`)
  }
  const segment = value.trim()
  if (!SEGMENT_RE.test(segment) || segment === '.' || segment === '..') {
    throw svsError(ERROR_CODES.INVALID, `${what} contains unsupported path characters: ${JSON.stringify(value)}`)
  }
  return segment
}

/** Root-relative path for one library song's score file. */
export function songScoreRelativePath(songId) {
  return `${SONG_SCORES_DIR}/${assertPathSegment(songId, 'song id')}.osr`
}

/** Root-relative path for one session canvas's score file. */
export function canvasScoreRelativePath(key) {
  return `${CANVAS_DIR}/${assertPathSegment(key, 'canvas key')}.osr`
}

/**
 * Turn a metadata `scorePath` into an absolute file path inside the allowed
 * directory below `root`.
 *
 * @param {string} root `svsHome()`
 * @param {unknown} relativePath
 * @param {'scores'|'canvas'} expectedDir
 * @returns {string}
 */
export function resolveScoreFilePath(root, relativePath, expectedDir) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    throw svsError(ERROR_CODES.INVALID, 'scorePath must be a non-empty relative path')
  }
  const clean = relativePath.trim()
  if (clean.includes('\\') || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) {
    throw svsError(ERROR_CODES.INVALID, `scorePath must be relative to the data directory: ${relativePath}`)
  }
  const parts = clean.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw svsError(ERROR_CODES.INVALID, `scorePath must not contain empty or parent segments: ${relativePath}`)
  }
  if (parts.length !== 2 || parts[0] !== expectedDir || !parts[1].endsWith('.osr')) {
    throw svsError(ERROR_CODES.INVALID, `scorePath must look like "${expectedDir}/<name>.osr": ${relativePath}`)
  }
  const base = resolve(root, expectedDir)
  const target = resolve(root, ...parts)
  if (target !== base && !target.startsWith(`${base}${sep}`)) {
    throw svsError(ERROR_CODES.INVALID, `scorePath escapes ${expectedDir}/: ${relativePath}`)
  }
  return target
}

/**
 * Read and validate an `.osr` file.
 * @param {string} filePath
 * @param {string} label Context for error messages.
 */
export function readScoreFile(filePath, label) {
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw svsError(ERROR_CODES.NOT_FOUND, `${label}: 乐谱文件不存在（${filePath}）；若搬迁后的乐谱丢失，可从 backups/ 备份重新恢复`)
    }
    throw svsError(ERROR_CODES.INVALID, `${label}: 无法读取乐谱文件（${filePath}）：${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return deserializeOsr(text)
  } catch (error) {
    throw svsError(ERROR_CODES.INVALID, `${label}: 乐谱文件损坏（${filePath}）：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Atomically write a StudioDoc as `.osr` (validated through `serializeOsr`).
 * @param {string} filePath
 * @param {object} doc
 * @param {string} [label]
 */
export function writeScoreFile(filePath, doc, label = 'score') {
  let text
  try {
    text = serializeOsr(doc)
  } catch (error) {
    throw svsError(ERROR_CODES.INVALID, `${label}: 乐谱内容不合法：${error instanceof Error ? error.message : String(error)}`)
  }
  writeTextAtomic(filePath, text)
}

/**
 * Atomically write UTF-8 text (temp file + rename). The temp file is removed
 * when anything fails, so a busy target on Windows leaves no litter behind.
 * @param {string} filePath
 * @param {string} text
 */
export function writeTextAtomic(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, filePath)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/** @param {string} filePath @param {unknown} value */
export function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`)
}
