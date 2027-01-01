/**
 * Full-document score editing for the piano-roll workbench.
 *
 * Unlike `editing.js` (line/lyric index patches) or the canvas beat-note
 * accessors, these functions accept and persist a complete omni-score
 * `StudioDoc v2` for the single primary vocal track (`vt_main`). Every write
 * requires `expectedUpdatedAt` and runs inside the cross-process lock so a
 * browser edit and an agent tool edit never silently overwrite each other.
 *
 * @module svs/core/score-workspace
 */

import { emptyCurves, defaultCurveStep } from '@yungui/omni-score'
import { normalizeAnnotations } from './annotations.js'
import {
  canvasSummary, pushSnapshot, readCanvasByKey, updateCanvasByKey,
} from './canvas.js'
import {
  PRIMARY_TRACK_ID, beatNotesOfDoc, docNotes, normalizeBreaks, normalizeScoreDoc, primaryVocalTrack, songView, withDocLanguage,
} from './document.js'
import { ERROR_CODES, svsError } from './errors.js'
import { buildLines } from './lines.js'
import {
  getSong, MAX_INTRO, MAX_TITLE, putSong, withLibraryLock,
} from './library.js'
import { assertPathSegment } from './score-files.js'
import { lookupLineSyllables } from './syllables.js'
import { normalizeLanguage, parseLanguageCode } from './languages.js'

/** `capabilities.songEditor` flags advertised by every host adapter. */
export const SONG_EDITOR_CAPS = Object.freeze({
  syllableEdits: true,
  annotations: true,
  languages: true,
  scoreEditor: true,
  canvases: true,
  segmentRender: true,
})

/** Default BPM bounds shared with the panel. */
const MIN_BPM = 1
const MAX_BPM = 300

/** Preserve machine error codes; classify plain validation errors as `invalid`. */
function asInvalid(error) {
  if (error?.code !== undefined) return error
  return svsError(ERROR_CODES.INVALID, error instanceof Error ? error.message : String(error))
}

function requirePatch(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw svsError(ERROR_CODES.INVALID, 'patch must be a JSON object')
  }
  if (typeof input.expectedUpdatedAt !== 'string' || input.expectedUpdatedAt.trim() === '') {
    throw svsError(ERROR_CODES.INVALID, 'expectedUpdatedAt must be a non-empty string')
  }
  if (input.score === null || typeof input.score !== 'object' || Array.isArray(input.score)) {
    throw svsError(ERROR_CODES.INVALID, 'score must be a StudioDoc v2 object')
  }
  return input
}

/** Strictly monotonic ISO timestamp so two saves never share a token. */
function nextTimestamp(previousIso) {
  const previousMs = typeof previousIso === 'string' ? Date.parse(previousIso) : NaN
  const nowMs = Date.now()
  const ms = Number.isFinite(previousMs) && nowMs <= previousMs ? previousMs + 1 : nowMs
  return new Date(ms).toISOString()
}

/** Order raw StudioNotes by `(start, id)` before normalization. */
function sortRawNotesByStart(notes) {
  return [...notes].sort((a, b) => {
    const startA = Number(a?.start)
    const startB = Number(b?.start)
    const safeA = Number.isFinite(startA) ? startA : Infinity
    const safeB = Number.isFinite(startB) ? startB : Infinity
    if (safeA !== safeB) return safeA < safeB ? -1 : 1
    const idA = typeof a?.id === 'string' ? a.id : ''
    const idB = typeof b?.id === 'string' ? b.id : ''
    return idA < idB ? -1 : idA > idB ? 1 : 0
  })
}

/**
 * Normalize an arbitrary StudioDoc v2 into DClilt's single-primary-vocal-track
 * invariant: one vocal track with id `vt_main`, notes sorted by `(start, id)`
 * (matching omni-score `resolveTimeline`), default language set, valid tempo.
 * All note-level extensions (`groupId`, `language`, `syllable` specs) survive.
 *
 * @param {object} rawDoc
 * @param {{ title?: string, language?: string }} [options]
 */
export function normalizeSingleTrackDoc(rawDoc, options = {}) {
  try {
    if (rawDoc === null || typeof rawDoc !== 'object' || rawDoc.version !== 2 || !Array.isArray(rawDoc.tracks)) {
      throw new Error('score must be a StudioDoc v2 with tracks')
    }
    const vocals = rawDoc.tracks.filter((track) => track !== null && typeof track === 'object' && track.kind === 'vocal')
    if (vocals.length === 0) throw new Error('乐谱至少需要一条人声轨（vocal）')
    const chosen = vocals.find((track) => track.id === PRIMARY_TRACK_ID) ?? vocals[0]

    const rawTitle = typeof options.title === 'string' && options.title.trim() !== ''
      ? options.title.trim().slice(0, MAX_TITLE)
      : (typeof rawDoc.name === 'string' && rawDoc.name.trim() !== '' ? rawDoc.name.trim().slice(0, MAX_TITLE) : '未命名乐谱')
    const tempo = Number(rawDoc.tempo)
    if (!Number.isFinite(tempo) || tempo < MIN_BPM || tempo > MAX_BPM) {
      throw new Error(`tempo must be between ${MIN_BPM} and ${MAX_BPM}`)
    }
    const lang = normalizeLanguage(options.language) || normalizeLanguage(chosen.language)
    // Sort BEFORE `normalizeScoreDoc`: `normalizeStudioNotes` makes a melisma
    // tail (`'-'`) inherit the groupId of the previous array entry, so unsorted
    // input would bind `'-'` to the wrong group.
    const orderedNotes = sortRawNotesByStart(Array.isArray(chosen.notes) ? chosen.notes : [])
    const base = normalizeScoreDoc({
      ...rawDoc,
      name: rawTitle,
      tempo,
      tracks: [{ ...chosen, notes: orderedNotes }],
    }, {
      name: rawTitle,
      tempo,
      ...(lang === '' ? {} : { language: lang }),
    })
    const track = base.tracks[0]
    const notes = [...track.notes].sort((a, b) => (
      a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    ))
    const { language: _oldLanguage, ...trackRest } = track
    const primaryTrack = {
      ...trackRest,
      id: PRIMARY_TRACK_ID,
      kind: 'vocal',
      name: typeof track.name === 'string' && track.name !== '' ? track.name : '主唱',
      ...(lang === '' ? {} : { language: lang }),
      notes,
      curves: track.curves && Number(track.curves.stepTick) > 0 ? track.curves : emptyCurves(defaultCurveStep(base.ticksPerBeat)),
    }
    return { ...base, version: 2, name: rawTitle, tempo, tracks: [primaryTrack] }
  } catch (error) {
    throw asInvalid(error)
  }
}

/**
 * Remap line breaks, tags and annotations by surviving note IDs (never raw
 * numeric indices, which shift when notes are inserted or removed).
 *
 * @param {object} oldDoc
 * @param {number[]} oldBreaks
 * @param {string[]} [oldTags]
 * @param {object} newDoc Normalized single-track doc (notes already sorted).
 * @param {{ explicitBreaks?: number[] }} [options]
 */
export function remapLineMeta(oldDoc, oldBreaks, oldTags = [], newDoc, options = {}) {
  const oldNotes = docNotes(oldDoc)
  const newNotes = docNotes(newDoc)
  const normalizedOldBreaks = normalizeBreaks(oldBreaks, oldNotes.length)
  const oldLines = buildLines(beatNotesOfDoc(oldDoc), normalizedOldBreaks)
  const newIndexById = new Map(newNotes.map((note, index) => [note.id, index]))

  const nextBreaks = Array.isArray(options.explicitBreaks)
    ? normalizeBreaks(options.explicitBreaks, newNotes.length)
    : (() => {
        const breaks = new Set()
        for (const oldLine of oldLines.slice(1)) {
          for (let i = oldLine.first; i <= oldLine.last; i++) {
            const id = oldNotes[i]?.id
            if (id !== undefined && newIndexById.has(id)) {
              const idx = newIndexById.get(id)
              if (idx >= 1 && idx < newNotes.length) breaks.add(idx)
              break
            }
          }
        }
        return [...breaks].sort((a, b) => a - b)
      })()

  const nextLines = buildLines(beatNotesOfDoc(newDoc), nextBreaks)
  /** @type {number[]} 0-based new line index for each new note index */
  const newLineOfNoteIndex = []
  nextLines.forEach((line, li) => {
    for (let i = line.first; i <= line.last; i++) newLineOfNoteIndex[i] = li
  })

  /** 0-based old line index -> 0-based new line index (-1 when whole old line deleted). */
  const oldToNewLine = oldLines.map((oldLine) => {
    for (let i = oldLine.first; i <= oldLine.last; i++) {
      const id = oldNotes[i]?.id
      if (id !== undefined && newIndexById.has(id)) {
        const idx = newIndexById.get(id)
        return newLineOfNoteIndex[idx] ?? -1
      }
    }
    return -1
  })

  const nextTags = Array.from({ length: nextLines.length }, () => '')
  oldLines.forEach((_line, li) => {
    const mapped = oldToNewLine[li]
    const tag = typeof oldTags[li] === 'string' ? oldTags[li] : ''
    if (mapped >= 0 && nextTags[mapped] === '' && tag !== '') nextTags[mapped] = tag
  })

  return {
    breaks: nextBreaks,
    lines: nextLines,
    tags: nextTags,
    /** Map old stored annotations onto new lines; an explicit patch wins verbatim. */
    annotations(existing, explicit) {
      if (explicit !== undefined) {
        if (nextLines.length === 0) {
          if (Array.isArray(explicit) && explicit.length === 0) return []
          throw svsError(ERROR_CODES.INVALID, '空乐谱不能携带行注释')
        }
        try { return normalizeAnnotations(explicit, nextLines.length) } catch (error) { throw asInvalid(error) }
      }
      if (nextLines.length === 0) return []
      const mapped = []
      for (const annotation of Array.isArray(existing) ? existing : []) {
        const oldLi = Number(annotation?.line) - 1
        const mappedLine = oldToNewLine[oldLi]
        if (mappedLine !== undefined && mappedLine >= 0) mapped.push({ ...annotation, line: mappedLine + 1 })
      }
      try { return normalizeAnnotations(mapped, nextLines.length) } catch (error) { throw asInvalid(error) }
    },
  }
}

/**
 * Save a full `StudioDoc` edit to a library song with optimistic concurrency.
 *
 * @param {string} id
 * @param {{ score: object, expectedUpdatedAt: string, title?: string, language?: string, intro?: string, breaks?: number[], annotations?: object[] }} patch
 */
export function saveSongScore(id, patch) {
  try {
    if (typeof id !== 'string' || id.trim() === '') {
      throw svsError(ERROR_CODES.INVALID, 'a song id is required')
    }
    requirePatch(patch)
    return withLibraryLock(() => {
      const current = getSong(id)
      if (current === undefined) throw svsError(ERROR_CODES.NOT_FOUND, `no song has id ${JSON.stringify(id)}`)
      if (patch.expectedUpdatedAt !== current.updatedAt) {
        throw svsError(ERROR_CODES.CONFLICT, '曲目已在别处更新。请加载最新版，或先下载当前乐谱备份。', {
          currentUpdatedAt: current.updatedAt,
        })
      }

      const title = patch.title !== undefined
        ? (typeof patch.title === 'string' && patch.title.trim() !== '' ? patch.title.trim().slice(0, MAX_TITLE) : null)
        : (typeof current.title === 'string' && current.title !== '' ? current.title : 'Untitled')
      if (title === null) throw new Error('title must be a non-empty string')
      const language = patch.language !== undefined
        ? parseLanguageCode(patch.language, { where: 'language' })
        : (normalizeLanguage(current.language) || 'zh')

      const nextDoc = normalizeSingleTrackDoc(patch.score, { title, language })
      const meta = remapLineMeta(current.score, current.breaks, [], nextDoc, {
        ...(Array.isArray(patch.breaks) ? { explicitBreaks: patch.breaks } : {}),
      })
      const annotations = meta.annotations(current.annotations, patch.annotations)
      const intro = patch.intro !== undefined ? patch.intro : (current.intro ?? '')
      if (typeof intro !== 'string') throw new Error('intro must be a string')

      const oldBreaks = normalizeBreaks(current.breaks, docNotes(current.score).length)
      const breaksChanged = JSON.stringify(meta.breaks) !== JSON.stringify(oldBreaks)
      const manual = { ...(current.manual ?? {}) }
      if (title !== current.title) manual.title = true
      if (nextDoc.tempo !== current.score?.tempo) manual.tempo = true
      if (language !== current.language) manual.language = true
      if (breaksChanged) {
        manual.lines = true
        current.segmentation = { ...(current.segmentation ?? {}), mode: 'manual', at: nextTimestamp(current.updatedAt) }
      }
      if (patch.annotations !== undefined) manual.annotations = true
      if (patch.intro !== undefined) manual.intro = true

      current.score = nextDoc
      current.title = title
      current.language = language
      current.breaks = meta.breaks
      current.annotations = annotations
      current.intro = intro.slice(0, MAX_INTRO)
      current.manual = manual
      current.updatedAt = nextTimestamp(current.updatedAt)

      putSong(current)
      return { song: songView(current) }
    })
  } catch (error) {
    throw asInvalid(error)
  }
}

/**
 * Song view for the piano workbench: fill each note's confirmed syllable from
 * the line cache (sidecar) so a song that was already sung once opens ready to
 * play without entering syllables again. Returns a derived clone; the stored
 * score is never modified.
 *
 * @param {object} song hydrated song record from `getSong`
 */
export function editorSongView(song) {
  const view = songView(song)
  const score = view.score
  const track = score !== null && typeof score === 'object' ? primaryVocalTrack(score) : undefined
  const notes = track && Array.isArray(track.notes) ? track.notes : []
  const beatNotes = Array.isArray(view.notes) ? view.notes : []
  const lines = Array.isArray(view.lines) ? view.lines : []
  if (notes.length === 0 || notes.length !== beatNotes.length || lines.length === 0) return view
  const filled = notes.map((note) => ({ ...note }))
  let changed = false
  for (const line of lines) {
    const hit = lookupLineSyllables(song.id, undefined, beatNotes.slice(line.first, line.last + 1))
    if (hit === null) continue
    for (let index = line.first; index <= line.last; index++) {
      if (Array.isArray(filled[index].syllable?.phonemes) && filled[index].syllable.phonemes.length > 0) continue
      const token = hit.syllables[index - line.first]
      if (filled[index].pinyin !== token) {
        filled[index].pinyin = token
        changed = true
      }
    }
  }
  if (!changed) return view
  const nextScore = {
    ...score,
    tracks: score.tracks.map((item) => (item === track ? { ...track, notes: filled } : item)),
  }
  return { ...view, score: nextScore, notes: beatNotesOfDoc(nextScore) }
}

/**
 * Panel view of one canvas by opaque key; never includes raw `session` or snapshots.
 * @param {string} key
 */
export function loadCanvasDocument(key) {
  try {
    const state = readCanvasByKey(key)
    if (state === null) throw svsError(ERROR_CODES.NOT_FOUND, `画布 ${key} 不存在`)
    return { canvas: canvasSummary(state), score: state.score, updatedAt: state.updatedAt }
  } catch (error) {
    throw asInvalid(error)
  }
}

/**
 * Save a full `StudioDoc` edit to a session canvas by opaque `key` under its
 * cross-process lock. Pushes an undo snapshot (keeping the last 5), bypasses the
 * legacy `_canvasNotes` projection and remaps `breaks`/`tags` by note id.
 *
 * @param {string} key
 * @param {{ score: object, expectedUpdatedAt: string, title?: string, language?: string, breaks?: number[] }} patch
 */
export function saveCanvasDocument(key, patch) {
  try {
    assertPathSegment(key, 'canvas key')
    requirePatch(patch)
    const updated = updateCanvasByKey(key, (state) => {
      if (state.updatedAt !== patch.expectedUpdatedAt) {
        throw svsError(ERROR_CODES.CONFLICT, '画布已在别处更新（例如 Agent 刚修改过）。请加载最新版，或先下载当前乐谱备份。', {
          currentUpdatedAt: state.updatedAt,
        })
      }
      const title = patch.title !== undefined
        ? (typeof patch.title === 'string' && patch.title.trim() !== '' ? patch.title.trim().slice(0, MAX_TITLE) : null)
        : (typeof state.title === 'string' && state.title !== '' ? state.title : '未命名画布')
      if (title === null) throw new Error('title must be a non-empty string')
      const language = patch.language !== undefined
        ? parseLanguageCode(patch.language, { where: 'language' })
        : (normalizeLanguage(state.language) || 'zh')
      const nextDoc = normalizeSingleTrackDoc(patch.score, { title, language })
      const meta = remapLineMeta(state.score, state.breaks, state.tags, nextDoc, {
        ...(Array.isArray(patch.breaks) ? { explicitBreaks: patch.breaks } : {}),
      })

      // Snapshot BEFORE replacing score; pushSnapshot flushes _canvasNotes (still the old ones).
      pushSnapshot(state, '钢琴窗编辑')
      state.score = withDocLanguage(nextDoc, language)
      state.title = title
      state.bpm = state.score.tempo
      state.language = language
      state.breaks = meta.breaks
      state.tags = meta.tags
    })
    return { canvas: canvasSummary(updated), score: updated.score, updatedAt: updated.updatedAt }
  } catch (error) {
    throw asInvalid(error)
  }
}

