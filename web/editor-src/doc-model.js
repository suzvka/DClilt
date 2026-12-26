/**
 * Pure StudioDoc helpers for the DClilt piano workbench (no React/DOM imports).
 *
 * Canonical syllable invariant inside the piano editor: `note.lyric` holds the
 * singing syllable (pinyin without tones / en syllable / SP / AP), `note.pinyin`
 * is kept empty, and structured `note.syllable` phoneme specs are omitted so our
 * syllable-level resolver always governs segment payloads.
 *
 * Mirrors `PRIMARY_TRACK_ID` in `core/document.js`.
 */

export const PRIMARY_TRACK_ID = 'vt_main'
const HANZI_RE = /[\u3400-\u9fff\uf900-\ufaff]/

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

function initialSyllableOf(note) {
  const lyric = typeof note.lyric === 'string' ? note.lyric.trim() : ''
  const pinyin = typeof note.pinyin === 'string' ? note.pinyin.trim() : ''
  // Legacy canvas notes may keep a Hanzi display lyric and cache the confirmed
  // syllable in `pinyin`; surface the syllable that will actually be sung.
  if (lyric !== '' && lyric !== '-' && !HANZI_RE.test(lyric)) return lyric
  return pinyin !== '' ? pinyin : lyric
}

function withoutSyllableSpec(note) {
  const { syllable: _spec, ...rest } = note
  return rest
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

/**
 * Normalize a stored `StudioDoc` for editing in the piano roll.
 */
export function prepareEditorDoc(rawScore, { title, language } = {}) {
  const sourceTracks = rawScore && Array.isArray(rawScore.tracks) ? rawScore.tracks : []
  const chosen = pickPrimaryTrack(sourceTracks)
  const lang = cleanLanguage(language) || cleanLanguage(chosen?.language) || 'zh'
  const rawNotes = chosen && Array.isArray(chosen.notes) ? chosen.notes : []
  const notes = normalizeEditorNotes(sortByStart(rawNotes.map((note) => ({
    ...withoutSyllableSpec(note),
    lyric: initialSyllableOf(note),
    pinyin: '',
    groupId: typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : note.id,
  }))))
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
 * `useScoreEditor` commit hook: converge both lyric input and pinyin-override
 * input into `note.lyric`, clear stale `pinyin` overrides, strip materialized
 * `syllable` specs so phoneme-block payloads stay 1 syllable per group.
 */
export function transformCommitDoc(prev, next) {
  const prevTrack = pickPrimaryTrack(prev?.tracks)
  const nextTrack = pickPrimaryTrack(next?.tracks)
  if (nextTrack === null) return next
  const prevById = new Map((prevTrack?.notes ?? []).map((note) => [note.id, note]))
  const notes = nextTrack.notes.map((note) => {
    const old = prevById.get(note.id)
    const lyric = typeof note.lyric === 'string' ? note.lyric.trim() : ''
    const pinyin = typeof note.pinyin === 'string' ? note.pinyin.trim() : ''
    let syllable = lyric
    if (old !== undefined) {
      const oldPinyin = typeof old.pinyin === 'string' ? old.pinyin.trim() : ''
      if (pinyin !== '' && pinyin !== oldPinyin) syllable = pinyin
    } else if (syllable === '' && pinyin !== '') {
      syllable = pinyin
    }
    return { ...withoutSyllableSpec(note), lyric: syllable, pinyin: '' }
  })
  normalizeEditorNotes(sortByStart(notes))
  return {
    ...next,
    tracks: [{ ...nextTrack, id: PRIMARY_TRACK_ID, notes }],
  }
}

/**
 * Build the payload sent to save endpoints: single primary track (`vt_main`),
 * sorted notes, default language on track.
 */
export function singleTrackSaveDoc(doc, { title, language } = {}) {
  const prepared = prepareEditorDoc(doc, { title, language })
  // `prepareEditorDoc` handles sorting, track id and syllable shape; preserve
  // current in-memory lyric values verbatim instead of re-projecting pinyin.
  const chosen = pickPrimaryTrack(doc?.tracks)
  const lang = cleanLanguage(language) || cleanLanguage(chosen?.language) || 'zh'
  const notes = normalizeEditorNotes(sortByStart((chosen?.notes ?? []).map((note) => ({
    ...withoutSyllableSpec(note),
    lyric: typeof note.lyric === 'string' ? note.lyric.trim() : '',
    pinyin: '',
    groupId: typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : note.id,
  }))))
  return {
    ...prepared,
    name: title || prepared.name,
    tracks: [{ ...prepared.tracks[0], language: lang, notes }],
  }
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
