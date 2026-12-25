/**
 * Startup migrations: legacy library (v1–v7) and session canvases (v1) to the
 * omni-score `StudioDoc` v2 storage format.
 *
 * - Library songs are converted one by one into `scores/<id>.osr`; a record
 *   that fails conversion is moved out of the active manifest into
 *   `quarantine/<id>.json` and listed in `migration-report.json`.
 * - Quarantine files are retried on every 0.3.x start, so fixes in later
 *   patch releases can recover old songs without losing their original data.
 * - Legacy session canvases are converted in place to `canvas/<key>.osr` plus
 *   version-2 metadata; their old undo snapshots are dropped on migration.
 * - Before changing `library.json` for the first time, its original bytes are
 *   copied to `backups/library.v<old>.json` (never overwritten afterwards).
 * - Migration runs once at startup under a cross-process lock, before tools or
 *   HTTP routes are served; reads never trigger writes.
 *
 * @module svs/core/migrations
 */

import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { LIBRARY_VERSION, svsHome } from './library.js'
import {
  DEFAULT_LANGUAGE, normalizeLanguage,
} from './languages.js'
import {
  DOC_TICKS_PER_BEAT, beatNotesOfDoc, breaksOfLines, normalizeBreaks, scoreDurationSeconds, studioDocFromNotes,
} from './document.js'
import { buildLines } from './lines.js'
import {
  canvasScoreRelativePath, resolveScoreFilePath, songScoreRelativePath, writeJsonAtomic, writeScoreFile,
} from './score-files.js'

/** Canvas metadata version written/migrated here (kept in sync with canvas.js). */
const CANVAS_VERSION = 2

const LOCK_STALE_MS = 120_000
const LOCK_WAIT_MS = 15_000

/** @param {unknown} value @param {number} fallback */
function positive(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** @param {string} root */
function quarantineDirOf(root) {
  return join(root, 'quarantine')
}

/** @param {string} root */
function canvasDirOf(root) {
  return join(root, 'canvas')
}

/** @param {string} root */
function reportPathOf(root) {
  return join(root, 'migration-report.json')
}

/** A manifest record already in the current storage format. */
function isMigratedRecord(record) {
  return isObject(record) && record.formatVersion === LIBRARY_VERSION && typeof record.scorePath === 'string'
}

/**
 * Acquire the cross-process migration lock (`.migration.lock`).
 * @param {string} root
 * @returns {() => void} release function
 */
function acquireLock(root) {
  mkdirSync(root, { recursive: true })
  const lockPath = join(root, '.migration.lock')
  const started = Date.now()
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx')
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 'utf8')
      closeSync(fd)
      return () => {
        try { rmSync(lockPath, { force: true }) } catch { /* best effort */ }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      try {
        stale = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS
      } catch {
        continue
      }
      if (stale) {
        try { rmSync(lockPath, { force: true }) } catch { /* raced with another waiter */ }
        continue
      }
      if (Date.now() - started > LOCK_WAIT_MS) {
        throw new Error('另一个 DClilt 进程正在迁移曲库，请稍后重试。')
      }
      sleepSync(50)
    }
  }
}

/* ------------------------------------------------------ legacy song records */

/** @param {any} variant */
function shiftVariant(variant) {
  if (!isObject(variant) || !Array.isArray(variant.ops)) return variant
  return {
    ...variant,
    ops: variant.ops.map((op) => isObject(op) && typeof op.range === 'string'
      ? { ...op, range: shiftRange(op.range) }
      : op),
  }
}

/** @param {string} range */
function shiftRange(range) {
  return range.replace(/^p(\d+)(?:\.\.p?(\d+))?$/, (_whole, from, to) => (
    to === undefined ? `p${Number(from) + 1}` : `p${Number(from) + 1}..p${Number(to) + 1}`
  ))
}

/**
 * Turn legacy beat/score notes into StudioNotes in ticks, preserving ids,
 * pinyin, language overrides and melisma (`'-'`) groups.
 */
function studioNotesFromLegacy(rawNotes, ppq) {
  const usedIds = new Set()
  const out = []
  for (const [index, raw] of rawNotes.entries()) {
    if (!isObject(raw)) throw new Error(`第 ${index + 1} 个音符不是对象`)
    let id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : ''
    if (id === '' || usedIds.has(id)) {
      let serial = index + 1
      do {
        id = `n${serial}`
        serial += 1
      } while (usedIds.has(id))
    }
    usedIds.add(id)

    const isBeatNote = typeof raw.dur === 'number' && typeof raw.length !== 'number'
    const startRaw = Number(raw.start ?? 0)
    const lengthRaw = isBeatNote ? Number(raw.dur ?? 0) : Number(raw.length ?? 0)
    const midiRaw = Number(raw.midi ?? 0)
    if (!Number.isFinite(startRaw) || !Number.isFinite(lengthRaw)) {
      throw new Error(`第 ${index + 1} 个音符的拍位或时值不是有限数字`)
    }
    if (!Number.isFinite(midiRaw)) throw new Error(`第 ${index + 1} 个音符的音高不是有限数字`)
    const start = Math.max(0, Math.round(isBeatNote ? startRaw * ppq : startRaw))
    const length = Math.max(1, Math.round(isBeatNote ? lengthRaw * ppq : lengthRaw))
    const midi = Math.round(midiRaw)
    if (midi < 0 || midi > 127) throw new Error(`第 ${index + 1} 个音符的音高 ${midi} 超出 MIDI 范围 0–127`)
    const lyric = isBeatNote
      ? (typeof raw.syllable === 'string' ? raw.syllable : (typeof raw.lyric === 'string' ? raw.lyric : ''))
      : (typeof raw.lyric === 'string' ? raw.lyric : (typeof raw.syllable === 'string' ? raw.syllable : ''))
    const pinyin = typeof raw.pinyin === 'string' ? raw.pinyin : ''
    const language = normalizeLanguage(raw.language)
    let groupId = typeof raw.groupId === 'string' && raw.groupId !== '' ? raw.groupId : id
    if (lyric.trim() === '-' && out.length > 0) groupId = out[out.length - 1].groupId
    out.push({
      id,
      start,
      length,
      midi,
      lyric,
      pinyin,
      ...(language === '' ? {} : { language }),
      groupId,
    })
  }
  return out
}

/**
 * Convert one pre-v8 manifest record into `{ record, doc }`.
 * Pure: performs no disk I/O, so a bad record throws before anything is saved.
 *
 * @param {unknown} rawSong
 * @param {number} sourceVersion library-level version the record came from
 */
export function convertLegacySongRecord(rawSong, sourceVersion = 7) {
  const next = isObject(rawSong) ? { ...rawSong } : null
  if (next === null) throw new Error('曲目记录不是对象')
  if (typeof next.id !== 'string' || next.id.trim() === '') throw new Error('曲目记录缺少 id')
  const id = next.id.trim()
  songScoreRelativePath(id) // validates safe path segment
  next.id = id

  let version = Number.isFinite(sourceVersion) ? sourceVersion : 7
  if (version >= LIBRARY_VERSION) {
    // A legacy record injected into an already-v8 manifest: infer the shape.
    if (Array.isArray(next.phrases)) version = 2
    else if (next.score === undefined || next.score === null) version = 4
    else version = 7
  }

  if (typeof next.intro !== 'string') next.intro = ''
  if (!Array.isArray(next.annotations)) next.annotations = []
  if (typeof next.createdAt !== 'string') next.createdAt = next.ingest?.createdAt ?? new Date(0).toISOString()
  if (typeof next.updatedAt !== 'string') next.updatedAt = next.createdAt
  if (!isObject(next.manual)) next.manual = {}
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

  const scoreName = isObject(next.score) && typeof next.score.name === 'string' && next.score.name.trim() !== ''
    ? next.score.name
    : undefined
  const title = typeof next.title === 'string' && next.title.trim() !== ''
    ? next.title
    : (scoreName ?? 'Untitled')
  const language = normalizeLanguage(next.language) || DEFAULT_LANGUAGE
  next.title = title
  next.language = language

  let ppq = DOC_TICKS_PER_BEAT
  let tempo = positive(next.bpm, 120)
  let rawNotes
  let rawBreaks
  if (version < 5) {
    rawNotes = Array.isArray(next.notes) ? next.notes : []
    rawBreaks = Array.isArray(next.breaks) ? next.breaks : breaksOfLines(next.lines)
  } else if (isObject(next.score) && Array.isArray(next.score.notes)) {
    ppq = positive(next.score.ticksPerBeat, DOC_TICKS_PER_BEAT)
    tempo = positive(next.score.tempo, tempo)
    rawNotes = next.score.notes
    rawBreaks = Array.isArray(next.breaks) ? next.breaks : (version < 6 ? breaksOfLines(next.lines) : [])
  } else if (Array.isArray(next.notes)) {
    rawNotes = next.notes
    rawBreaks = Array.isArray(next.breaks) ? next.breaks : breaksOfLines(next.lines)
  } else {
    throw new Error('曲目记录既没有 score 也没有 notes')
  }

  const notes = studioNotesFromLegacy(rawNotes, ppq)
  const doc = studioDocFromNotes(notes, { name: title, tempo, ticksPerBeat: ppq, language })
  const normalizedBreaks = normalizeBreaks(rawBreaks, notes.length)

  const record = {
    ...next,
    title,
    language,
    scorePath: songScoreRelativePath(id),
    formatVersion: LIBRARY_VERSION,
    noteCount: notes.length,
    breaks: normalizedBreaks,
    durationSec: scoreDurationSeconds(doc),
  }
  delete record.score
  delete record.notes
  delete record.bpm
  delete record.lines
  delete record.phrases
  return { record, doc }
}

/**
 * Convert one legacy session canvas JSON object into its v2 metadata + doc.
 * @param {unknown} parsed
 * @param {string} key file stem under `canvas/`
 */
export function convertLegacyCanvasRecord(parsed, key) {
  if (!isObject(parsed)) throw new Error('画布记录不是对象')
  if (!Array.isArray(parsed.notes)) throw new Error('旧画布缺少 notes 数组')
  const scorePath = canvasScoreRelativePath(key)
  const title = typeof parsed.title === 'string' && parsed.title.trim() !== '' ? parsed.title : '未命名画布'
  const tempo = positive(parsed.bpm, 90)
  const language = normalizeLanguage(parsed.language) || 'zh'
  const doc = studioDocFromNotes(studioNotesFromLegacy(parsed.notes, DOC_TICKS_PER_BEAT), {
    name: title,
    tempo,
    ticksPerBeat: DOC_TICKS_PER_BEAT,
    language,
  })
  const noteCount = doc.tracks.find((track) => track.kind === 'vocal')?.notes.length ?? 0
  const breaks = Array.isArray(parsed.breaks) ? parsed.breaks : []
  const normalizedBreaks = normalizeBreaks(breaks, noteCount)
  const lines = buildLines(beatNotesOfDoc(doc), normalizedBreaks)
  const tags = Array.isArray(parsed.tags) && parsed.tags.length === lines.length
    ? parsed.tags.map((tag) => String(tag ?? ''))
    : lines.map(() => '')
  const session = typeof parsed.session === 'string' && parsed.session !== '' ? parsed.session : key
  return {
    manifest: {
      version: CANVAS_VERSION,
      session,
      scorePath,
      title,
      bpm: tempo,
      meter: Array.isArray(parsed.meter) && parsed.meter.length === 2 ? [...parsed.meter] : [4, 4],
      language,
      breaks: normalizedBreaks,
      tags,
      snapshots: [],
      savedSongId: typeof parsed.savedSongId === 'string' && parsed.savedSongId !== '' ? parsed.savedSongId : null,
      sourceNoteOffset: Number.isInteger(parsed.sourceNoteOffset) && parsed.sourceNoteOffset > 0 ? parsed.sourceNoteOffset : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
    },
    doc,
  }
}

/* ----------------------------------------------------------- file helpers */

/** @param {string} rawSong @param {unknown} record @returns {string} */
function quarantineFileName(record, rawText) {
  const id = isObject(record) && typeof record.id === 'string' ? record.id : ''
  try {
    if (id !== '') return `${songScoreRelativePath(id).slice('scores/'.length, -'.osr'.length)}.json`
  } catch { /* fall through to hash name */ }
  const hash = createHash('sha256').update(String(rawText)).digest('hex').slice(0, 10)
  return `unknown-${hash}.json`
}

/** @param {unknown} value */
function titleOfRecord(value) {
  if (!isObject(value)) return ''
  return typeof value.title === 'string' ? value.title : ''
}

/** Copy original library JSON to backups/ once per source version. */
function backupLibraryBaseline(root, oldVersion) {
  const source = join(root, 'library.json')
  if (!existsSync(source)) return undefined
  const rel = `backups/library.v${oldVersion}.json`
  const target = join(root, 'backups', `library.v${oldVersion}.json`)
  if (!existsSync(target)) {
    mkdirSync(join(root, 'backups'), { recursive: true })
    copyFileSync(source, target)
  }
  return rel
}

/** @param {string} root @param {string} key */
function backupCanvasBaseline(root, key) {
  const source = join(root, 'canvas', `${key}.json`)
  if (!existsSync(source)) return
  const dir = join(root, 'backups', 'canvas')
  mkdirSync(dir, { recursive: true })
  const target = join(dir, `${key}.json`)
  if (!existsSync(target)) copyFileSync(source, target)
}

/* ------------------------------------------------------------- entry points */

/**
 * Quick scan deciding whether any migration work exists, without taking the
 * lock or creating files. Keeps every normal read-only CLI start cheap.
 * @param {string} root
 */
function quickNeedsWork(root) {
  const quarantineDir = quarantineDirOf(root)
  try {
    if (existsSync(quarantineDir) && readdirSync(quarantineDir).some((name) => name.endsWith('.json'))) return true
  } catch { return true }
  const libraryPath = join(root, 'library.json')
  if (existsSync(libraryPath)) {
    try {
      const parsed = JSON.parse(readFileSync(libraryPath, 'utf8'))
      if (!isObject(parsed) || !Array.isArray(parsed.songs)) return true
      if (parsed.version !== LIBRARY_VERSION) return true
      if (parsed.songs.some((song) => !isMigratedRecord(song))) return true
    } catch {
      return true
    }
  }
  const canvasDir = canvasDirOf(root)
  if (existsSync(canvasDir)) {
    let names
    try { names = readdirSync(canvasDir).filter((name) => name.endsWith('.json')) } catch { return true }
    for (const name of names) {
      try {
        const parsed = JSON.parse(readFileSync(join(canvasDir, name), 'utf8'))
        if (!isObject(parsed) || parsed.version < CANVAS_VERSION || typeof parsed.scorePath !== 'string') return true
      } catch {
        return true
      }
    }
  }
  return false
}

/** @param {string} root */
function emptyReport() {
  return {
    version: 1,
    at: new Date().toISOString(),
    libraryVersion: LIBRARY_VERSION,
    migrated: [],
    failed: [],
    canvas: { migrated: [], failed: [] },
  }
}

/** @param {string} root @returns {object | null} */
function readExistingReport(root) {
  try {
    const parsed = JSON.parse(readFileSync(reportPathOf(root), 'utf8'))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Run all startup migrations once. Cheap no-op when the data directory is
 * already in the current storage format.
 *
 * @returns {object} report summary (also written to `migration-report.json` when work happened)
 */
export function runStartupMigrations() {
  const root = svsHome()
  if (!quickNeedsWork(root)) {
    const existing = readExistingReport(root)
    return {
      skipped: true,
      pending: readMigrationStatus().pending,
      report: existing,
    }
  }
  const release = acquireLock(root)
  try {
    return runMigrationsUnderLock(root)
  } finally {
    release()
  }
}

/** @param {string} root */
function runMigrationsUnderLock(root) {
  const report = emptyReport()
  const quarantineDir = quarantineDirOf(root)
  const existingReport = readExistingReport(root)
  let workDone = false
  let manifestWritable = false
  let oldVersion = LIBRARY_VERSION
  let songs = []

  /* ------------------------------------------------------------- library */
  const libraryPath = join(root, 'library.json')
  let libraryExists = existsSync(libraryPath)
  let rawLibraryText = null
  if (libraryExists) {
    try {
      rawLibraryText = readFileSync(libraryPath, 'utf8')
      const parsed = JSON.parse(rawLibraryText)
      if (!isObject(parsed) || !Array.isArray(parsed.songs)) {
        throw new Error('library.json 缺少 songs 数组')
      }
      oldVersion = typeof parsed.version === 'number' ? parsed.version : 1
      songs = parsed.songs
      manifestWritable = true
    } catch (error) {
      report.libraryError = `library.json 无法读取，已保留原文件未做迁移：${error instanceof Error ? error.message : String(error)}`
    }
  }

  if (manifestWritable) {
    report.fromVersion = oldVersion
    const hasUnmigrated = songs.some((song) => !isMigratedRecord(song))
    const needsMigrate = hasUnmigrated || oldVersion < LIBRARY_VERSION
    if (needsMigrate) {
      report.backup = backupLibraryBaseline(root, oldVersion)
    }

    const active = []
    const activeIds = new Set()
    const failedById = new Map()
    const migratedNow = []

    for (const raw of songs) {
      if (isMigratedRecord(raw)) {
        if (typeof raw.id === 'string' && !activeIds.has(raw.id)) {
          active.push(raw)
          activeIds.add(raw.id)
        }
        continue
      }
      workDone = true
      try {
        const { record, doc } = convertLegacySongRecord(raw, oldVersion)
        const target = resolveScoreFilePath(root, record.scorePath, 'scores')
        writeScoreFile(target, doc, `song ${record.id}`)
        if (!activeIds.has(record.id)) {
          active.push(record)
          activeIds.add(record.id)
        }
        migratedNow.push({ id: record.id, title: record.title })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const name = quarantineFileName(raw, JSON.stringify(raw, null, 2))
        mkdirSync(quarantineDir, { recursive: true })
        const quarantineFile = `quarantine/${name}`
        writeJsonAtomic(join(root, quarantineFile), {
          id: isObject(raw) && typeof raw.id === 'string' ? raw.id : null,
          title: titleOfRecord(raw),
          sourceVersion: oldVersion,
          reason,
          quarantinedAt: new Date().toISOString(),
          song: raw,
        })
        failedById.set(quarantineFile, {
          id: isObject(raw) && typeof raw.id === 'string' ? raw.id : null,
          title: titleOfRecord(raw),
          reason,
          quarantineFile,
        })
      }
    }

    /* --------------------------------------------- retry quarantined songs */
    const quarantineEntries = listQuarantineFiles(root)
    for (const entry of quarantineEntries) {
      const quarantineFile = `quarantine/${entry.name}`
      if (failedById.has(quarantineFile)) continue // failed again above; wrapper already rewritten
      workDone = true
      let parsed
      try {
        parsed = JSON.parse(readFileSync(entry.path, 'utf8'))
      } catch (error) {
        const reason = `隔离文件无法读取：${error instanceof Error ? error.message : String(error)}`
        failedById.set(quarantineFile, { id: null, title: '', reason, quarantineFile })
        continue
      }
      const raw = isObject(parsed) && Object.hasOwn(parsed, 'song') ? parsed.song : parsed
      const sourceVersion = isObject(parsed) && typeof parsed.sourceVersion === 'number' ? parsed.sourceVersion : 7
      try {
        const { record, doc } = convertLegacySongRecord(raw, sourceVersion)
        const target = resolveScoreFilePath(root, record.scorePath, 'scores')
        writeScoreFile(target, doc, `song ${record.id}`)
        if (!activeIds.has(record.id)) {
          active.push(record)
          activeIds.add(record.id)
          migratedNow.push({ id: record.id, title: record.title })
        }
        rmSync(entry.path, { force: true })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        writeJsonAtomic(entry.path, {
          id: isObject(raw) && typeof raw.id === 'string' ? raw.id : null,
          title: titleOfRecord(raw),
          sourceVersion,
          reason,
          quarantinedAt: new Date().toISOString(),
          song: raw,
        })
        failedById.set(quarantineFile, {
          id: isObject(raw) && typeof raw.id === 'string' ? raw.id : null,
          title: titleOfRecord(raw),
          reason,
          quarantineFile,
        })
      }
    }

    report.migrated = migratedNow
    report.failed = [...failedById.values()]
    if (needsMigrate) workDone = true

    if (workDone) {
      writeJsonAtomic(libraryPath, { version: LIBRARY_VERSION, songs: active })
      libraryExists = true
    }
  } else {
    // Library missing or corrupt: still surface existing quarantine failures.
    report.failed = listQuarantineFiles(root).map((entry) => ({
      id: null,
      title: '',
      reason: '等待曲库恢复后重试',
      quarantineFile: `quarantine/${entry.name}`,
    }))
    if (isObject(existingReport) && Array.isArray(existingReport.failed)) {
      const byFile = new Map(report.failed.map((item) => [item.quarantineFile, item]))
      for (const item of existingReport.failed) {
        if (isObject(item) && typeof item.quarantineFile === 'string' && !byFile.has(item.quarantineFile)) {
          report.failed.push(item)
        }
      }
    }
  }

  /* -------------------------------------------------------------- canvas */
  const canvasDir = canvasDirOf(root)
  if (existsSync(canvasDir)) {
    let names = []
    try {
      names = readdirSync(canvasDir).filter((name) => name.endsWith('.json')).sort()
    } catch (error) {
      report.canvas.failed.push({ file: 'canvas/', reason: error instanceof Error ? error.message : String(error) })
    }
    for (const name of names) {
      const path = join(canvasDir, name)
      let parsed
      try {
        parsed = JSON.parse(readFileSync(path, 'utf8'))
      } catch (error) {
        workDone = true
        report.canvas.failed.push({ file: `canvas/${name}`, reason: `无法解析：${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      if (isObject(parsed) && parsed.version >= CANVAS_VERSION && typeof parsed.scorePath === 'string') {
        continue
      }
      workDone = true
      const key = basename(name, '.json')
      try {
        const { manifest, doc } = convertLegacyCanvasRecord(parsed, key)
        backupCanvasBaseline(root, key)
        const scoreFile = resolveScoreFilePath(root, manifest.scorePath, 'canvas')
        writeScoreFile(scoreFile, doc, `canvas ${key}`)
        writeJsonAtomic(path, manifest)
        report.canvas.migrated.push({ file: `canvas/${name}` })
      } catch (error) {
        report.canvas.failed.push({ file: `canvas/${name}`, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }

  if (workDone || report.libraryError || report.failed.length > 0 || report.canvas.failed.length > 0) {
    writeJsonAtomic(reportPathOf(root), report)
  } else if (existingReport !== null && report.failed.length === 0 && report.canvas.failed.length === 0) {
    // Nothing to do under the lock (another process just finished); update our view from disk.
    return readExistingReport(root) ?? report
  }
  return report
}

/** @param {string} root */
function listQuarantineFiles(root) {
  const dir = quarantineDirOf(root)
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => ({ name, path: join(dir, name) }))
  } catch {
    return []
  }
}

/**
 * Live migration status for capabilities / callers: counts pending failures
 * from quarantine files and the report, plus the report/backup paths.
 */
export function readMigrationStatus() {
  const root = svsHome()
  const report = readExistingReport(root)
  const quarantineEntries = listQuarantineFiles(root)
  const pendingSongs = quarantineEntries.length
  const pendingCanvas = Array.isArray(report?.canvas?.failed) ? report.canvas.failed.length : 0
  const libraryError = typeof report?.libraryError === 'string' && report.libraryError !== '' ? report.libraryError : null
  const pending = pendingSongs + pendingCanvas + (libraryError ? 1 : 0)
  if (report === null && quarantineEntries.length === 0) return { pending: 0 }
  return {
    pending,
    pendingSongs,
    pendingCanvas,
    ...(libraryError ? { libraryError } : {}),
    ...(report !== null ? {
      at: report.at,
      reportPath: 'migration-report.json',
      ...(typeof report.backup === 'string' ? { backup: report.backup } : {}),
      ...(report.canvas !== undefined ? { canvas: report.canvas } : {}),
      ...(Array.isArray(report.failed) ? { failed: report.failed } : {}),
    } : {}),
  }
}
