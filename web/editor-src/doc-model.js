/**
 * Pure StudioDoc helpers for the DClilt piano workbench (no React/DOM imports).
 *
 * Canonical shape inside the piano editor mirrors omni-score's StudioNote:
 * `note.lyric` is the display lyric (Hanzi / en word / pinyin / SP / AP),
 * `note.pinyin` is an optional pronunciation override (confirmed syllable),
 * and `note.syllable` is an optional explicit phoneme spec. Nothing here
 * rewrites one field into another: pronunciation resolution happens in the
 * editor backend (lexicon G2P) and the server-side segment renderer.
 *
 * Mirrors `PRIMARY_TRACK_ID` in `core/document.js`.
 */

import { phonemeUnitSignature, validAutomationLayer } from '@yungui/omni-score'

export const PRIMARY_TRACK_ID = 'vt_main'

export function sortByStart(notes) {
  return [...notes].sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

function cleanLanguage(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

function pickPrimaryTrack(tracks) {
  const list = Array.isArray(tracks) ? tracks.filter((t) => t && t.kind === 'vocal') : []
  return list.find((t) => t.id === PRIMARY_TRACK_ID) ?? list[0] ?? null
}

/**
 * Give every syllable carrier its own group id, mirroring
 * `normalizeStudioNotes` in `core/document.js`: old scores reused per-line
 * ids (`g1`, `g2`, …) across sections and omni-score would treat later
 * carriers with a reused id as melisma members of the first group (their
 * lyric is blanked → unknown `note.id`). `-` tails keep inheriting the group
 * of the previous note; notes with a blank lyric (merged melisma members) do
 * not claim an id of their own.
 */
function assignGroupIds(notes) {
  const used = new Set()
  let previous = null
  for (const note of notes) {
    const lyric = typeof note.lyric === 'string' ? note.lyric.trim() : ''
    let groupId = typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : note.id
    if (lyric === '-' && previous !== null) {
      groupId = previous.groupId
    } else if (lyric !== '') {
      if (used.has(groupId)) {
        let candidate = note.id
        let serial = 1
        while (candidate === '' || used.has(candidate)) {
          candidate = `${note.id}~${serial}`
          serial += 1
        }
        groupId = candidate
      }
      used.add(groupId)
    }
    note.groupId = groupId
    previous = note
  }
  return notes
}

/**
 * A melisma group is one sustained syllable: omni-score inserts a gap rest for
 * any positive hole between two notes and that rest ends the open group, so a
 * tail after the hole would land in its own unit without a lyric. MIDI imports
 * leave such holes (sub-tick rounding like 54935+602 → 55538, or a short
 * performance pause inside a held syllable); make each group's notes touch by
 * extending the earlier member to the next member's onset.
 */
function closeMelismaGaps(notes) {
  for (let index = 1; index < notes.length; index++) {
    const previous = notes[index - 1]
    const note = notes[index]
    if (note.groupId !== previous.groupId) continue
    const end = previous.start + previous.length
    if (note.start > end) {
      previous.length = note.start - previous.start
    } else if (note.start < end && note.start > previous.start) {
      previous.length = Math.max(1, note.start - previous.start)
    }
  }
  return notes
}

function normalizeEditorNotes(notes) {
  return closeMelismaGaps(assignGroupIds(notes))
}

function editorNote(note) {
  return {
    ...note,
    lyric: typeof note.lyric === 'string' ? note.lyric : '',
    pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
    groupId: typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : note.id,
  }
}

/**
 * Normalize a stored `StudioDoc` for editing in the piano roll. Lyric,
 * pronunciation override and explicit `syllable` specs are kept verbatim.
 */
export function prepareEditorDoc(rawScore, { title, language } = {}) {
  const sourceTracks = rawScore && Array.isArray(rawScore.tracks) ? rawScore.tracks : []
  const chosen = pickPrimaryTrack(sourceTracks)
  const lang = cleanLanguage(language) || cleanLanguage(chosen?.language) || 'zh'
  const rawNotes = chosen && Array.isArray(chosen.notes) ? chosen.notes : []
  const notes = normalizeEditorNotes(sortByStart(rawNotes.map(editorNote)))
  const track = {
    id: PRIMARY_TRACK_ID,
    kind: 'vocal',
    name: typeof chosen?.name === 'string' && chosen.name !== '' ? chosen.name : '主唱',
    language: lang,
    notes,
    curves: chosen?.curves ?? { stepTick: 62.5, curves: [] },
  }
  const ppq = Number(rawScore?.ticksPerBeat) > 0 ? Number(rawScore.ticksPerBeat) : 1000
  if (!chosen?.curves) track.curves = { stepTick: Math.max(1, Math.round(ppq / 16)), curves: [] }
  return {
    ...(rawScore && typeof rawScore === 'object' ? rawScore : {}),
    version: 2,
    name: typeof title === 'string' && title.trim() !== '' ? title.trim() : (rawScore?.name ?? '未命名乐谱'),
    tempo: Number(rawScore?.tempo) > 0 ? Number(rawScore.tempo) : 120,
    ticksPerBeat: ppq,
    tracks: [track],
  }
}

/**
 * `useScoreEditor` commit hook: keep the note fields omni-score produced
 * (lyric, pinyin override, explicit syllable spec, automation layers) and only
 * re-normalize group ids / melisma gaps on cloned notes.
 */
export function transformCommitDoc(prev, next) {
  const nextTrack = pickPrimaryTrack(next?.tracks)
  if (nextTrack === null) return next
  const notes = normalizeEditorNotes(sortByStart(nextTrack.notes.map((note) => ({ ...note }))))
  return {
    ...next,
    tracks: [{ ...nextTrack, id: PRIMARY_TRACK_ID, notes }],
  }
}

/**
 * Build the payload sent to save endpoints: single primary track (`vt_main`),
 * sorted notes, default language on track. All note fields are preserved.
 */
export function singleTrackSaveDoc(doc, { title, language } = {}) {
  return prepareEditorDoc(doc, { title, language })
}

/** Sparse `{ [noteId]: language }` map for per-note language overrides. */
export function sparseNoteLanguages(doc) {
  const track = pickPrimaryTrack(doc?.tracks)
  const out = {}
  for (const note of track?.notes ?? []) {
    const lang = cleanLanguage(note.language)
    if (lang !== '') out[note.id] = lang
  }
  return out
}

/** RenderState phoneme token shape accepted by DCsynth (`lang/name`); SP/AP are the only bare tokens. */
const STATE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_-]*\/[^/\s]+$/

function isStatePhonemeToken(token) {
  return token === 'SP' || token === 'AP' || STATE_TOKEN_RE.test(token)
}

/**
 * Whether one segment view can be predicted at all: every non-rest unit must
 * resolve to RenderState tokens (`lang/name`, `SP`, `AP`) and at least one
 * real `lang/name` token must exist — mirroring the server's `phonemeState`
 * eligibility so auto prediction never fires a request the server would refuse
 * (e.g. legacy single-token syllables from a degraded voicebank lexicon).
 */
function segmentPredictable(view) {
  const payload = view?.payload
  const syllables = Array.isArray(payload?.syllables) ? payload.syllables : []
  const groups = Array.isArray(view?.groups) ? view.groups : []
  if (!Array.isArray(payload?.unknown) || payload.unknown.length > 0 || syllables.length === 0) return false
  let sawPhonemeToken = false
  for (let index = 0; index < syllables.length; index++) {
    const tokens = Array.isArray(syllables[index]?.phonemes) ? syllables[index].phonemes : []
    if (tokens.length === 0) return false
    if (groups[index]?.rest === true) continue
    if (!tokens.every((token) => typeof token === 'string' && isStatePhonemeToken(token.trim()))) return false
    if (tokens.some((token) => token.includes('/'))) sawPhonemeToken = true
  }
  return sawPhonemeToken
}

/**
 * Carrier notes whose syllable lacks a valid omni-score edit layer
 * (`syllable.automation` for the current token/language signature) and can
 * therefore be auto-predicted. The three layers stay omni-score's:
 * - raw layer: derived from note seconds, never stored;
 * - edit layer: the only layer prediction writes (`applyAutomationDurations`);
 * - user layer: `syllable.user` boundary offsets, untouched by prediction.
 *
 * `key` identifies the pending set by carrier id + phoneme signature so the
 * editor only retries when the required prediction actually changed.
 *
 * @param {object} doc StudioDoc
 * @param {Array<{ payload: any, groups: any[] }>} views omni-score SegmentView[]
 * @returns {{ key: string, carrierIds: string[] }}
 */
export function pendingDurationPredictions(doc, views) {
  const notes = new Map()
  for (const track of Array.isArray(doc?.tracks) ? doc.tracks : []) {
    for (const note of Array.isArray(track?.notes) ? track.notes : []) notes.set(note.id, note)
  }
  const entries = []
  const carrierIds = []
  const seen = new Set()
  for (const view of Array.isArray(views) ? views : []) {
    if (!segmentPredictable(view)) continue
    const syllables = view.payload.syllables
    for (let index = 0; index < view.groups.length; index++) {
      const group = view.groups[index]
      if (!group || group.rest || group.unknown || group.synthetic) continue
      const carrierId = Array.isArray(group.ids) ? group.ids[0] : undefined
      if (typeof carrierId !== 'string' || carrierId === '') continue
      const syllable = syllables[index]
      if (!syllable || !Array.isArray(syllable.phonemes) || syllable.phonemes.length === 0) continue
      const carrier = notes.get(carrierId)
      if (!carrier) continue
      const spec = carrier.syllable
      const hasSpec = spec !== undefined && spec !== null
        && Array.isArray(spec.phonemes) && spec.phonemes.length > 0
      const signature = hasSpec
        ? phonemeUnitSignature(spec.phonemes, spec.language)
        : phonemeUnitSignature(syllable.phonemes, syllable.language)
      if (hasSpec && validAutomationLayer(spec.automation, spec.phonemes.length, signature)) continue
      entries.push(`${carrierId}\u0000${signature}`)
      if (!seen.has(carrierId)) {
        seen.add(carrierId)
        carrierIds.push(carrierId)
      }
    }
  }
  return { key: entries.join('\n'), carrierIds }
}
