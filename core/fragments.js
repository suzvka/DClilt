/**
 * Session-bound melody fragments.
 *
 * A melody returned by `svs_melody({ target: "fragment" })` is kept here under
 * a short `fr_...` id so the model can audition it (`svs_sing({ fragmentId })`)
 * or write it verbatim onto a canvas (`svs_canvas({ action: "apply", ... })`)
 * without re-emitting the notes. Fragments carry the same beat-note shape as
 * canvas notes (including confirmed `pinyin` syllables) and expire after a day.
 *
 * @module svs/core/fragments
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { svsHome } from './library.js'
import { buildLines } from './lines.js'
import { DEFAULT_LANGUAGE, normalizeLanguage } from './languages.js'
import { pitchName } from './midi.js'
import { normalizeSession, serializeCanvasLine } from './canvas.js'

/** Unused fragments are dropped after this long. */
export const FRAGMENT_TTL_MS = 24 * 60 * 60 * 1000
const FRAGMENT_ID_RE = /^fr_[a-z0-9]{6,32}$/

/** @param {number} value @returns {number} */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @returns {string} */
function fragmentsDir() {
  return join(svsHome(), 'fragments')
}

/** @param {string} id @returns {string} */
export function fragmentPath(id) {
  return join(fragmentsDir(), `${id}.json`)
}

/** @param {string} path @param {object} value */
function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
}

/**
 * Keep valid break indices (1..noteCount-1), sorted and de-duplicated.
 * @param {unknown} breaks
 * @param {number} noteCount
 * @returns {number[]}
 */
function normalizeBreaks(breaks, noteCount) {
  const unique = new Set()
  if (Array.isArray(breaks)) {
    for (const raw of breaks) {
      const value = Number(raw)
      if (Number.isInteger(value) && value > 0 && value < noteCount) unique.add(value)
    }
  }
  return [...unique].sort((a, b) => a - b)
}

/**
 * Clone and normalize notes into fragment beat form; the first note starts at 0.
 * @param {object[]} notes
 * @returns {object[]}
 */
function normalizeNotes(notes) {
  const base = Number(notes[0]?.start ?? 0)
  let serial = 0
  return notes.map((note) => {
    serial += 1
    if (note === null || typeof note !== 'object') throw new Error('旋律片段包含非法音符')
    const midi = Math.round(Number(note.midi))
    const dur = round3(Number(note.dur))
    if (!Number.isFinite(midi) || !Number.isFinite(dur) || dur <= 0) {
      throw new Error(`旋律片段第 ${serial} 个音符的音高或时值不合法`)
    }
    const out = {
      midi,
      pitch: typeof note.pitch === 'string' && note.pitch !== '' ? note.pitch : pitchName(midi),
      start: round3(Number(note.start ?? 0) - base),
      dur,
      syllable: typeof note.syllable === 'string' ? note.syllable : '',
      pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
      groupId: typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : `g${serial}`,
    }
    const language = normalizeLanguage(note.language)
    if (language !== '') out.language = language
    return out
  })
}

/**
 * Persist a melody fragment and return the stored record.
 *
 * @param {object} input
 * @returns {object}
 */
export function writeFragment(input) {
  if (input === null || typeof input !== 'object') throw new Error('writeFragment 需要片段对象')
  const session = normalizeSession(input.session)
  if (!Array.isArray(input.notes) || input.notes.length === 0) throw new Error('旋律片段至少需要一个音符')
  const notes = normalizeNotes(input.notes)
  const breaks = normalizeBreaks(input.breaks, notes.length)
  const lineCount = buildLines(notes, breaks).length
  const rawTags = Array.isArray(input.tags) ? input.tags : []
  const tags = Array.from({ length: lineCount }, (_unused, index) => String(rawTags[index] ?? ''))
  const now = new Date().toISOString()
  const id = typeof input.id === 'string' && FRAGMENT_ID_RE.test(input.id)
    ? input.id
    : `fr_${createHash('sha256').update(`${session}|${Date.now()}|${Math.random()}|${notes.length}`).digest('hex').slice(0, 10)}`
  const bpmNumber = Number(input.bpm)
  const bpm = Number.isFinite(bpmNumber) && bpmNumber >= 30 && bpmNumber <= 300 ? Math.round(bpmNumber) : 90
  const meter = Array.isArray(input.meter) && input.meter.length === 2
    ? [Number(input.meter[0]) || 4, Number(input.meter[1]) || 4]
    : [4, 4]
  const frag = {
    version: 1,
    id,
    session,
    title: typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : '未命名旋律',
    bpm,
    meter,
    language: normalizeLanguage(input.language) || DEFAULT_LANGUAGE,
    key: typeof input.key === 'string' && input.key !== '' ? input.key : 'C',
    section: typeof input.section === 'string' && input.section !== '' ? input.section : 'verse',
    mood: typeof input.mood === 'string' && input.mood !== '' ? input.mood : 'neutral',
    seed: Number.isInteger(input.seed) ? input.seed : 0,
    intent: input.intent !== null && typeof input.intent === 'object' && !Array.isArray(input.intent) ? { ...input.intent } : {},
    lyricProxy: input.lyricProxy === true,
    notes,
    breaks,
    tags,
    createdAt: now,
    updatedAt: now,
  }
  mkdirSync(fragmentsDir(), { recursive: true })
  pruneFragments()
  writeJsonAtomic(fragmentPath(id), frag)
  return frag
}

/**
 * Read one fragment owned by `session` and check its TTL.
 * @param {string} id
 * @param {unknown} session
 * @returns {object}
 */
export function readFragment(id, session) {
  const fragId = String(id ?? '').trim()
  if (!FRAGMENT_ID_RE.test(fragId)) {
    throw new Error(`旋律片段 id ${JSON.stringify(id)} 不合法（应形如 fr_xxxxxxxxxx）`)
  }
  const path = fragmentPath(fragId)
  if (!existsSync(path)) throw new Error(`找不到旋律片段 ${fragId}（可能已过期或 id 写错）`)
  let frag
  try {
    frag = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`旋律片段 ${fragId} 文件损坏，无法读取`)
  }
  if (frag === null || typeof frag !== 'object' || !Array.isArray(frag.notes) || frag.notes.length === 0) {
    throw new Error(`旋律片段 ${fragId} 内容不完整`)
  }
  if (frag.session !== normalizeSession(session)) {
    throw new Error(`旋律片段 ${fragId} 不属于当前会话`)
  }
  const updated = Date.parse(frag.updatedAt ?? frag.createdAt ?? '')
  if (Number.isFinite(updated) && Date.now() - updated > FRAGMENT_TTL_MS) {
    rmSync(path, { force: true })
    throw new Error(`旋律片段 ${fragId} 已过期（超过 ${Math.round(FRAGMENT_TTL_MS / 3_600_000)} 小时未使用）；请重新生成`)
  }
  const breaks = normalizeBreaks(frag.breaks, frag.notes.length)
  const lineCount = buildLines(frag.notes, breaks).length
  const rawTags = Array.isArray(frag.tags) ? frag.tags : []
  const tags = Array.from({ length: lineCount }, (_unused, index) => String(rawTags[index] ?? ''))
  return { ...frag, breaks, tags }
}

/**
 * Write confirmed per-note syllables back into a stored fragment. When the
 * caller declared the line's language, persist it on the notes too (or drop it
 * when it matches the fragment's default language), so a later zero-arg
 * `svs_sing({ fragmentId })` replays the line in the confirmed language.
 * @param {string} id
 * @param {unknown} session
 * @param {Map<number, { syllable: string, language: string }>} updates note index -> confirmed syllable and line language
 * @returns {object}
 */
export function updateFragmentSyllables(id, session, updates) {
  const frag = readFragment(id, session)
  if (!(updates instanceof Map) || updates.size === 0) return frag
  const notes = frag.notes.map((note) => ({ ...note }))
  const baseLanguage = normalizeLanguage(frag.language) || DEFAULT_LANGUAGE
  let changed = false
  for (const [index, update] of updates.entries()) {
    if (!Number.isInteger(index) || index < 0 || index >= notes.length) continue
    if (update === null || typeof update !== 'object') continue
    const token = typeof update.syllable === 'string' ? update.syllable.trim() : ''
    if (token === '') continue
    const note = { ...notes[index], pinyin: token }
    const language = normalizeLanguage(update.language)
    if (language !== '') {
      if (language !== baseLanguage) note.language = language
      else delete note.language
    }
    notes[index] = note
    changed = true
  }
  if (!changed) return frag
  const next = { ...frag, notes, updatedAt: new Date().toISOString() }
  mkdirSync(fragmentsDir(), { recursive: true })
  writeJsonAtomic(fragmentPath(frag.id), next)
  return next
}

/**
 * Canvas-format source lines (no line-number gutters) for a fragment, so the
 * text can be fed straight into `svs_canvas_edit` as `oldString`/`newString`.
 * @param {object} frag
 * @returns {string}
 */
export function fragmentSourceText(frag) {
  const notes = Array.isArray(frag.notes) ? frag.notes : []
  if (notes.length === 0) return ''
  const breaks = normalizeBreaks(frag.breaks, notes.length)
  const lines = buildLines(notes, breaks)
  const tags = Array.isArray(frag.tags) ? frag.tags : []
  return lines
    .map((line, index) => serializeCanvasLine(tags[index] ?? '', notes.slice(line.first, line.last + 1)))
    .join('\n')
}

/**
 * Delete fragments whose file has not been touched for longer than the TTL.
 * @param {number} [now]
 */
export function pruneFragments(now = Date.now()) {
  const dir = fragmentsDir()
  if (!existsSync(dir)) return
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const file = join(dir, name)
    try {
      if (now - statSync(file).mtimeMs > FRAGMENT_TTL_MS) rmSync(file, { force: true })
    } catch { /* ignore racing deletes */ }
  }
}
