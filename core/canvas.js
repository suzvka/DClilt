/**
 * Per-session score canvas: a scratch workspace outside the song library.
 *
 * Session is a host-level abstraction (`context.session`, supplied by every bot
 * adapter and never filled by the model). Each session owns one canvas file
 * under `<svsHome>/canvas/<key>.json`, so stateless CLI subprocess calls keep
 * working on the same draft. Melodies land here without `putSong`; all edits
 * happen here; singing reads directly from here. Only an explicit `save`
 * writes a song into the library.
 *
 * Views come in two tiers:
 * - L1 (`renderCanvasView`): pitch tokens and lyric/melisma tokens aligned
 *   one-to-one by position, so the model sees contour and `-` slots at once and
 *   can turn the lyric row into pinyin without counting characters.
 * - L2 (`detail: true`, max 4 lines): per-note position, pitch/MIDI, offset and
 *   duration inside the line, plus cached pinyin — for precise local edits.
 *
 * @module svs/core/canvas
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash } from 'node:crypto'
import { freshSongId, svsHome } from './library.js'
import { applyOps, buildLines, expandSyllables, resolveRange } from './score.js'
import { MAX_RENDERED_REST_SECONDS, breathSlots } from './compile.js'
import { DOC_TICKS_PER_BEAT, hydrateSong, scoreDurationSeconds } from './document.js'
import { normalizeLanguage } from './languages.js'
import { pitchName } from './midi.js'

export const DEFAULT_SESSION = 'default'
const MAX_SESSION_LEN = 200
const MAX_SNAPSHOTS = 5
const MAX_TITLE = 120

/** Section intent code -> short Chinese label shown on canvas lines. */
export const SECTION_LABELS = {
  verse: '主歌',
  chorus: '副歌',
  insertion: '间插',
  bridge: '桥段',
  outro: '尾奏',
}

export function sectionLabel(section) {
  return SECTION_LABELS[section] ?? (section || '乐段')
}

/**
 * Normalize a host session identifier. Missing session shares `'default'`
 * (CLI / single-session hosts); AstrBot passes its `unified_msg_origin`.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSession(value) {
  if (value === undefined || value === null || String(value).trim() === '') return DEFAULT_SESSION
  const session = String(value).trim()
  if (session.length > MAX_SESSION_LEN) throw new Error(`session id is too long (max ${MAX_SESSION_LEN} chars)`)
  return session
}

/** @param {string} session @returns {string} */
export function sessionKey(session) {
  const raw = normalizeSession(session)
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 32)
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 10)
  return `${safe || 's'}-${hash}`
}

/** @param {string} session @returns {string} */
export function canvasPath(session) {
  return join(svsHome(), 'canvas', `${sessionKey(session)}.json`)
}

/** @param {object} value */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @param {object} value */
function round2(value) {
  return Math.round(value * 100) / 100
}

/**
 * Fresh empty canvas state.
 * @param {{ session: string, title?: string, bpm?: number, language?: string }} input
 */
export function createCanvas({ session, title = '未命名画布', bpm = 90, language = 'zh' }) {
  return {
    version: 1,
    session: normalizeSession(session),
    title,
    bpm,
    meter: [4, 4],
    language,
    notes: [],
    breaks: [],
    tags: [],
    snapshots: [],
    savedSongId: null,
    updatedAt: new Date().toISOString(),
  }
}

/**
 * Read a session's canvas from disk, or null when the session has none yet.
 * @param {string} session
 */
export function readCanvas(session) {
  const path = canvasPath(session)
  if (!existsSync(path)) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.notes)) return null
    parsed.breaks = Array.isArray(parsed.breaks) ? parsed.breaks : []
    parsed.snapshots = Array.isArray(parsed.snapshots) ? parsed.snapshots : []
    const lineCount = buildLines(parsed.notes, parsed.breaks).length
    if (!Array.isArray(parsed.tags) || parsed.tags.length !== lineCount) {
      parsed.tags = buildLines(parsed.notes, parsed.breaks).map(() => '')
    }
    return parsed
  } catch {
    return null
  }
}

/** @param {object} state */
export function requireCanvas(session) {
  const state = readCanvas(session)
  if (state === null) {
    throw new Error('当前会话的画布还是空的。先用 svs_melody 生成乐段（自动写入画布），或用 svs_canvas({ action: "load", songId }) 载入已有曲目再改。')
  }
  return state
}

/** @param {object} state */
export function writeCanvas(state) {
  state.updatedAt = new Date().toISOString()
  const path = canvasPath(state.session)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(state), 'utf8')
  renameSync(tmp, path)
  return state
}

/**
 * Snapshot the current content before a mutation (keep the latest 5).
 * @param {object} state
 * @param {string} label
 */
export function pushSnapshot(state, label) {
  state.snapshots = Array.isArray(state.snapshots) ? state.snapshots : []
  state.snapshots.push({
    label: String(label ?? 'edit'),
    at: new Date().toISOString(),
    title: state.title,
    bpm: state.bpm,
    language: state.language || 'zh',
    meter: Array.isArray(state.meter) ? [...state.meter] : [4, 4],
    savedSongId: state.savedSongId || null,
    notes: state.notes.map((note) => ({ ...note })),
    breaks: [...state.breaks],
    tags: [...state.tags],
  })
  while (state.snapshots.length > MAX_SNAPSHOTS) state.snapshots.shift()
}

/** Restore the most recent snapshot; returns its label. */
export function undoCanvas(state) {
  if (!Array.isArray(state.snapshots) || state.snapshots.length === 0) {
    throw new Error('画布没有可回退的快照（新写入或空画布无可撤销操作）。')
  }
  const snap = state.snapshots.pop()
  state.title = snap.title
  state.bpm = snap.bpm
  state.language = snap.language ?? state.language ?? 'zh'
  state.meter = Array.isArray(snap.meter) && snap.meter.length === 2
    ? [...snap.meter]
    : (Array.isArray(state.meter) ? [...state.meter] : [4, 4])
  state.savedSongId = snap.savedSongId ?? null
  state.notes = snap.notes.map((note) => ({ ...note }))
  state.breaks = [...snap.breaks]
  state.tags = [...snap.tags]
  return snap.label
}

/** Line summaries derived from a canvas's notes and breaks. */
export function canvasLines(state) {
  return buildLines(state.notes, state.breaks)
}

/** Convert a built melody record's ScoreDoc notes to canvas beat notes (keeping groups and melisma). */
function melodyBeatNotes(record) {
  const ppq = record.score.ticksPerBeat || DOC_TICKS_PER_BEAT
  return record.score.notes.map((docNote) => {
    const out = {
      midi: docNote.midi,
      pitch: pitchName(docNote.midi),
      start: round3(docNote.start / ppq),
      dur: round3(docNote.length / ppq),
      syllable: docNote.lyric || '呐',
      pinyin: '',
      groupId: docNote.groupId || '',
    }
    const language = normalizeLanguage(docNote.language)
    if (language !== '') out.language = language
    return out
  })
}

/** End beat of a run of notes (max onset + duration). */
function runEndBeats(notes) {
  return notes.reduce((max, note) => Math.max(max, note.start + note.dur), 0)
}

/** Next bar line at or after a position, leaving at least one beat of room if already on the bar. */
function nextBarBeats(endBeats, beatsPerBar) {
  const bar = Math.max(1, Number(beatsPerBar) || 4)
  const onBar = Math.abs(endBeats / bar - Math.round(endBeats / bar)) < 1e-6
  return onBar ? endBeats + bar : Math.ceil(endBeats / bar - 1e-9) * bar
}

/** Rebuild `breaks` from per-line note counts and `tags` parallel to lines. */
function breaksFromLineCounts(counts) {
  const breaks = []
  let cursor = 0
  for (let index = 0; index < counts.length; index++) {
    cursor += counts[index]
    if (index + 1 < counts.length) breaks.push(cursor)
  }
  return breaks
}

/**
 * Place a generated section onto a canvas (append by default, or replace `range`).
 * Returns the new/updated state plus the 1-based range of written lines.
 * Does not write the library and does not touch disk by itself.
 */
export function placeMelodyOnCanvas(state, { session, title, record, section, range }) {
  const partNotes = melodyBeatNotes(record)
  const partBreaks = Array.isArray(record.breaks) ? record.breaks : []
  const partLineObjs = buildLines(partNotes, partBreaks)
  const partTag = sectionLabel(section)

  if (state === null) {
    state = createCanvas({ session, title, bpm: record.score.tempo, language: record.language || 'zh' })
  } else {
    pushSnapshot(state, range === undefined ? `生成追加「${title}」` : `生成替换 ${range}`)
    // An empty canvas left by clear still carries the default 90 BPM; adopt the
    // first section's tempo with its title so intent.tempo survives clear -> melody.
    if (state.notes.length === 0) {
      if (title) state.title = title
      const partTempo = Number(record?.score?.tempo)
      if (Number.isFinite(partTempo) && partTempo > 0) state.bpm = Math.round(partTempo)
    }
  }

  const baseBeatsPerBar = state.meter?.[0] ?? 4
  // Shift part so its first note sits at local beat 0 before anchoring on the canvas.
  const partShift0 = partNotes[0].start
  const zeroPart = partNotes.map((note) => ({ ...note, start: round3(Math.max(0, note.start - partShift0)) }))
  const partCounts = partLineObjs.map((line) => line.last - line.first + 1)
  const partTags = partCounts.map(() => partTag)

  let combinedNotes = []
  let lineCounts = []
  let tags = []
  let writtenFrom = 1

  if (range === undefined || range === '') {
    const anchor = state.notes.length === 0 ? 0 : nextBarBeats(runEndBeats(state.notes), baseBeatsPerBar)
    const placed = zeroPart.map((note) => ({ ...note, start: round3(note.start + anchor) }))
    writtenFrom = buildLines(state.notes, state.breaks).length + 1
    combinedNotes = [...state.notes.map((note) => ({ ...note })), ...placed]
    lineCounts = [...buildLines(state.notes, state.breaks).map((l) => l.last - l.first + 1), ...partCounts]
    tags = [...state.tags, ...partTags]
  } else {
    const lines = buildLines(state.notes, state.breaks)
    const sel = resolveRange(range, lines)
    const prefixNotes = state.notes.slice(0, sel.first).map((note) => ({ ...note }))
    const suffixNotes = state.notes.slice(sel.last + 1).map((note) => ({ ...note }))
    const prefixAnchor = prefixNotes.length === 0 ? 0 : nextBarBeats(runEndBeats(prefixNotes), baseBeatsPerBar)
    const placedPart = zeroPart.map((note) => ({ ...note, start: round3(note.start + prefixAnchor) }))

    let placedSuffix = suffixNotes
    if (suffixNotes.length > 0) {
      const suffixShift = nextBarBeats(runEndBeats(placedPart), baseBeatsPerBar) - suffixNotes[0].start
      placedSuffix = suffixNotes.map((note) => ({ ...note, start: round3(Math.max(0, note.start + suffixShift)) }))
    }

    const prefixLineObjs = lines.slice(0, sel.from - 1)
    const suffixLineObjs = lines.slice(sel.to)
    writtenFrom = sel.from
    combinedNotes = [...prefixNotes, ...placedPart, ...placedSuffix]
    lineCounts = [
      ...prefixLineObjs.map((l) => l.last - l.first + 1),
      ...partCounts,
      ...suffixLineObjs.map((l) => l.last - l.first + 1),
    ]
    tags = [...state.tags.slice(0, sel.from - 1), ...partTags, ...state.tags.slice(sel.to)]
  }

  state.notes = combinedNotes
  state.breaks = breaksFromLineCounts(lineCounts)
  state.tags = tags
  const writtenTo = writtenFrom + partCounts.length - 1
  return { state, writtenFrom, writtenTo }
}

/**
 * Replace the canvas content with notes/lines from a stored library song
 * (never mutates the library song; previous canvas is snapshotted for undo).
 */
export function loadSongIntoCanvas(state, song, range, session, title) {
  const allLines = song.lines
  const sel = resolveRange(range, allLines)
  const slice = song.notes.slice(sel.first, sel.last + 1).map((note) => ({
    midi: note.midi,
    pitch: note.pitch || pitchName(note.midi),
    start: round3(note.start - song.notes[sel.first].start),
    dur: round3(note.dur),
    syllable: typeof note.syllable === 'string' && note.syllable !== '' ? note.syllable : '呐',
    pinyin: typeof note.pinyin === 'string' ? note.pinyin : '',
    groupId: '',
    ...(normalizeLanguage(note.language) !== '' ? { language: normalizeLanguage(note.language) } : {}),
  }))
  let groupSerial = 0
  for (let i = 0; i < slice.length; i++) {
    if (slice[i].syllable !== '-' || i === 0) groupSerial += 1
    slice[i].groupId = `g${groupSerial}`
  }
  const selectedLines = allLines.slice(sel.from - 1, sel.to)
  const counts = selectedLines.map((l) => l.last - l.first + 1)

  const baseSession = normalizeSession(session ?? state?.session)
  const fresh = createCanvas({
    session: baseSession,
    title: (title && title.trim()) || (typeof song.title === 'string' && song.title !== '' ? song.title : '画布草稿'),
    bpm: Math.min(300, Math.max(1, Math.round(song.bpm || 90))),
    language: song.language || 'zh',
  })
  fresh.meter = Array.isArray(song.meter) && song.meter.length === 2 ? [...song.meter] : [4, 4]
  if (state !== null && state.notes.length > 0) {
    pushSnapshot(state, `载入库曲「${song.title}」前`)
    fresh.snapshots = state.snapshots
  }
  fresh.notes = slice
  fresh.breaks = breaksFromLineCounts(counts)
  fresh.tags = counts.map(() => '库曲')
  return { state: fresh, loadedFrom: sel.from, loadedTo: sel.to }
}

/**
 * Apply canvas edit ops (via `applyOps` with line preservation) plus optional
 * bpm/title changes. Line tags follow their notes' source lines.
 */
export function applyCanvasEdits(service, state, { ops = [], bpm, title } = {}) {
  if ((!Array.isArray(ops) || ops.length === 0) && bpm === undefined && (title === undefined || String(title).trim() === '')) {
    throw new Error('画布 edit 需要 ops（如 patchNotes/setText/transpose/setNotes/drop）、bpm 或 title 至少一项。')
  }
  pushSnapshot(state, '画布修改')
  if (Array.isArray(ops) && ops.length > 0) {
    const lines = buildLines(state.notes, state.breaks)
    const tagged = state.notes.map((note, index) => {
      let li = 0
      while (li + 1 < lines.length && index > lines[li].last) li += 1
      return { ...note, lineTag: state.tags[li] ?? '' }
    })
    const edited = applyOps(service, {
      notes: tagged,
      lines,
      segmentation: { mode: 'composed' },
      ingest: { phraseGapBeats: 1.5 },
      bpm: state.bpm,
      meter: state.meter,
      language: state.language,
    }, ops)
    state.notes = edited.notes.map((note) => {
      const { lineTag: _tag, ...clean } = note
      return clean
    })
    state.breaks = edited.lines.slice(1).map((l) => l.first)
    state.tags = edited.lines.map((l) => edited.notes[l.first]?.lineTag ?? '')
  }
  if (bpm !== undefined) {
    const value = Number(bpm)
    if (!Number.isFinite(value) || value < 30 || value > 300) throw new Error(`bpm must be a number between 30 and 300 (got ${JSON.stringify(bpm)})`)
    state.bpm = Math.round(value)
  }
  if (title !== undefined && String(title).trim() !== '') {
    const text = String(title).trim()
    if (text.length > MAX_TITLE) throw new Error(`title must be at most ${MAX_TITLE} characters`)
    state.title = text
  }
  return state
}

/** Cached-pinyin syllable tokens for one line (or null when any note lacks cached pinyin). */
function cachedLineSyllables(notes, line) {
  const tokens = []
  for (let i = line.first; i <= line.last; i++) {
    const token = typeof notes[i].pinyin === 'string' ? notes[i].pinyin.trim() : ''
    if (token === '') return null
    tokens.push(token)
  }
  return tokens
}

/**
 * Resolve per-line syllables for canvas singing, reusing cached LLM-written
 * pinyin for lines omitted from `lyrics` (or whose syllables are blank).
 * Returns `{ lines, updates: Map<noteIndex, string>, missing: number[] }`.
 * No G2P: every returned syllable is either `'-'` or pinyin previously given by the model.
 */
export function canvasSyllables(state, rangeOpt, lyrics) {
  const lines = canvasLines(state)
  const sel = resolveRange(rangeOpt, lines)
  const given = new Map()
  for (const entry of Array.isArray(lyrics) ? lyrics : []) {
    const number = Number(entry?.line)
    if (!Number.isInteger(number) || number < sel.from || number > sel.to) {
      throw new Error(`lines 行号 ${JSON.stringify(entry?.line)} 不在本次演唱范围（第 ${sel.from}–${sel.to} 行）内。`)
    }
    if (given.has(number)) throw new Error(`lines 里第 ${number} 行重复了，每行最多给一项。`)
    given.set(number, entry)
  }
  const missing = []
  const updates = new Map()
  const outLines = []
  for (let lineNo = sel.from; lineNo <= sel.to; lineNo++) {
    const line = lines[lineNo - 1]
    const count = line.last - line.first + 1
    const entry = given.get(lineNo)
    const raw = entry && typeof entry.syllables === 'string' ? entry.syllables.trim() : ''
    if (raw !== '') {
      const tokens = raw.split(/\s+/).filter(Boolean)
      const template = state.notes.slice(line.first, line.last + 1).map((note) => note.syllable ?? '')
      const expanded = expandSyllables(tokens, template)
      if (expanded === null) {
        const slots = template.filter((syllable) => syllable !== '-').length
        const choices = slots < count && slots > 0
          ? `须一音符一个（含 "-"），或只写 ${slots} 个发声位（系统按「词」行自动原位补 "-"）`
          : '须一音符一个'
        throw new Error(`第 ${lineNo} 行有 ${count} 个音符，但 syllables 有 ${tokens.length} 个音节；${choices}。`)
      }
      outLines.push({ line: lineNo, syllables: expanded.join(' '), ...(entry?.language !== undefined ? { language: entry.language } : {}) })
      for (let i = 0; i < count; i++) updates.set(line.first + i, expanded[i])
      continue
    }
    const cached = cachedLineSyllables(state.notes, line)
    if (cached !== null) {
      outLines.push({ line: lineNo, syllables: cached.join(' ') })
    } else {
      missing.push(lineNo)
    }
  }
  if (missing.length > 0) {
    throw new Error(`第 ${missing.join('、')} 行还没有已缓存的拼音音节（或改过音符结构需重填）。请为这些行传 lines: [{ line, syllables }]，按画布「词」行把汉字换成无声调拼音；可只写非 "-" 发声位（系统自动原位补 "-"），也可写满每音一个（含 "-"）（SP=休止，AP=气口）。`)
  }
  return { lines: outLines, updates, range: `p${sel.from}..p${sel.to}`, first: sel.first, last: sel.last }
}

/** Write verified pinyin syllables back onto canvas notes' `pinyin` cache (never touches `syllable` lyrics). */
export function applySyllableCache(state, updates) {
  for (const [index, token] of updates.entries()) {
    if (index >= 0 && index < state.notes.length) state.notes[index] = { ...state.notes[index], pinyin: token }
  }
}

/**
 * Render the canvas view. L1 aligns pitch and lyric tokens column by column;
 * L2 (`detail`) lists per-note position, pitch/MIDI, relative start, duration and pinyin.
 * `onlyLines` restricts the view to those 1-based line numbers — used to echo
 * every line touched by a multi-range edit instead of the first screen.
 */
export function renderCanvasView(state, { range, detail = false, maxLines, onlyLines } = {}) {
  const bpm = state.bpm
  const lines = buildLines(state.notes, state.breaks)
  const totalNotes = state.notes.length
  const lastEnd = lines.length === 0 ? 0 : state.notes[lines[lines.length - 1].last].start + state.notes[lines[lines.length - 1].last].dur
  const durationSec = round2(lastEnd * 60 / Math.max(1, bpm))
  const head = `画布《${state.title}》· ${lines.length} 行 · ${totalNotes} 音 · ${durationSec}s · ${bpm} BPM · ${state.meter[0]}/${state.meter[1]}${state.savedSongId ? ` · 已存曲库 ${state.savedSongId}` : ''}`
  if (lines.length === 0) {
    return { text: `${head}\n画布当前为空：用 svs_melody 生成第一段旋律（自动追加进画布），或 svs_canvas({ action: "load", songId }) 载入已有曲目。`, totalLines: 0, totalNotes: 0, durationSec }
  }

  const sel = resolveRange(range, lines)
  const picked = Array.isArray(onlyLines)
    ? [...new Set(onlyLines.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= lines.length))].sort((a, b) => a - b)
    : []
  // A picked line list (multi-range edit echo) may be non-contiguous; otherwise walk the range.
  const targets = picked.length > 0 ? picked : Array.from({ length: sel.to - sel.from + 1 }, (_unused, index) => sel.from + index)
  const limit = maxLines ?? (detail ? 4 : 20)
  if (detail && targets.length > limit) {
    throw new Error(`detail 视图一次最多看 ${limit} 行（当前选中 ${targets.length} 行），请用 range 如 "p2" 或 "p2..p4" 指定要微调的乐句。`)
  }

  const breathe = breathSlots(state.notes, {
    first: 1,
    cuts: lines.slice(1).map((l) => l.first),
    maxRestBeats: (MAX_RENDERED_REST_SECONDS * bpm) / 60,
    bpm,
  })
  const globalBreathe = `换气位(breatheAfter可填): ${breathe.length > 0 ? breathe.join(',') : '（无可用行末静音）'}`

  const selectedLineNumbers = targets.slice(0, limit)
  const rows = []
  let prevLineNo = 0
  for (const lineNo of selectedLineNumbers) {
    if (prevLineNo !== 0 && lineNo > prevLineNo + 1) rows.push('  …')
    prevLineNo = lineNo
    const line = lines[lineNo - 1]
    const rowNotes = state.notes.slice(line.first, line.last + 1)
    const count = rowNotes.length
    const slots = rowNotes.filter((n) => n.syllable !== '-').length
    const tag = state.tags[lineNo - 1] ? ` [${state.tags[lineNo - 1]}]` : ''
    let gapText = ' · 末行'
    if (lineNo < lines.length) {
      const gapBeats = Math.max(0, state.notes[line.last + 1].start - (state.notes[line.last].start + state.notes[line.last].dur))
      gapText = gapBeats > 0.001 ? ` · 后静音 ${round2(gapBeats * 60 / bpm)}s` : ' · 后紧接'
    }
    const lineBreathe = breathe.filter((n) => n > line.first && n <= line.last + 1)
    const firstStart = round2(state.notes[line.first].start)
    const lastEnd = round2(state.notes[line.last].start + state.notes[line.last].dur)
    const meta = `${lineNo}${tag} 拍${firstStart}起·末音尾${lastEnd} · 音${line.first + 1}–${line.last + 1} · ${slots}字/${count}音${gapText}${lineBreathe.length ? ` · 气口 ${lineBreathe.join(',')}` : ''}`
    rows.push(meta)
    if (detail) {
      rowNotes.forEach((note, i) => {
        const pinyin = note.pinyin ? ` · 拼音:${note.pinyin}` : ''
        rows.push(`   位${i + 1}: ${note.pitch}(${note.midi}) 行内拍 ${round3(note.start - rowNotes[0].start)} 长${round3(note.dur)} 词「${note.syllable || '?'}」${pinyin}`)
      })
    } else {
      rows.push(`  音: ${rowNotes.map((n) => n.pitch).join(' ')}`)
      rows.push(`  词: ${rowNotes.map((n) => n.syllable || '?').join(' ')}`)
    }
  }
  const tail = []
  const omitted = targets.length - selectedLineNumbers.length
  if (omitted > 0) {
    const lastShown = selectedLineNumbers[selectedLineNumbers.length - 1]
    tail.push(picked.length > 0
      ? `（另有 ${omitted} 个改动行未显示；用 range 分段查看）`
      : `（其余 ${omitted} 行省略；用 range "p${lastShown + 1}..p${sel.to}" 分段查看）`)
  }
  tail.push(globalBreathe)
  const melodyHint = identicalMelodyHint(state, lines)
  if (melodyHint !== '') tail.push(melodyHint)
  return {
    text: [head, ...rows, ...tail].join('\n'),
    totalLines: lines.length,
    totalNotes,
    durationSec,
    shownFrom: selectedLineNumbers[0],
    shownTo: selectedLineNumbers[selectedLineNumbers.length - 1],
    breathe,
  }
}

/**
 * Deterministic repetition signal: groups of >= 3 lines whose pitch AND
 * duration sequences match exactly. Two-line repetition can be a deliberate
 * motif, so it stays unflagged, and nothing is emitted when no such group
 * exists (a warning shown on every view just gets ignored).
 */
function identicalMelodyHint(state, lines) {
  const groups = new Map()
  lines.forEach((line, index) => {
    let sig = ''
    for (let i = line.first; i <= line.last; i++) {
      const note = state.notes[i]
      sig += `${note.midi}:${round3(note.dur)},`
    }
    if (!groups.has(sig)) groups.set(sig, [])
    groups.get(sig).push(index + 1)
  })
  const repeated = [...groups.values()].filter((nums) => nums.length >= 3)
  if (repeated.length === 0) return ''
  const spans = repeated.map((nums) => {
    const parts = []
    let start = nums[0]
    let prev = nums[0]
    for (let i = 1; i <= nums.length; i++) {
      const n = nums[i]
      if (n === prev + 1) { prev = n; continue }
      parts.push(start === prev ? `${start}` : `${start}–${prev}`)
      if (n === undefined) break
      start = n
      prev = n
    }
    return `第 ${parts.join('、')} 行`
  }).join('；')
  return `旋律提示：${spans}旋律（音高与节奏）完全相同。如觉单调，用 svs_canvas({ action: "edit", ops: [{ kind: "patchNotes", range: "p2", changes: "4:F4" }] }) 错开其中几行音高（changes 为行内 1-based 音序号:音高；只改音高，时值/歌词/拼音缓存不动）。`
}

/**
 * Convert a canvas into a library song record (not yet stored; pass to `putSong`).
 * `base` is an existing library record to overwrite (explicit save target or
 * this canvas's previously saved song); its id, intro, createdAt and variants
 * are kept so overwriting never destroys unrelated song metadata.
 */
export function canvasToSongRecord(state, base = null) {
  const ppq = DOC_TICKS_PER_BEAT
  const docNotes = state.notes.map((note, index) => ({
    id: `n${index + 1}`,
    start: Math.max(0, Math.round(note.start * ppq)),
    length: Math.max(1, Math.round(note.dur * ppq)),
    midi: Math.round(note.midi),
    lyric: note.syllable || '呐',
    pinyin: note.pinyin || '',
    groupId: note.groupId || `n${index + 1}`,
    ...(normalizeLanguage(note.language) !== '' ? { language: normalizeLanguage(note.language) } : {}),
  }))
  const scoreDoc = { version: 1, name: state.title, tempo: state.bpm, ticksPerBeat: ppq, notes: docNotes }
  const now = new Date().toISOString()
  const id = base?.id || state.savedSongId || freshSongId()
  return hydrateSong({
    id,
    title: state.title,
    intro: typeof base?.intro === 'string' ? base.intro : '由 DClilt 画布创作保存',
    language: state.language || 'zh',
    source: { format: 'canvas', name: state.title, bytes: 0, importer: 'dclilt-canvas' },
    candidate: { id: 'canvas', label: 'canvas' },
    score: scoreDoc,
    meter: state.meter,
    durationSec: scoreDurationSeconds(scoreDoc),
    breaks: [...state.breaks],
    annotations: [],
    segmentation: { mode: 'composed', gapBeats: 1.5, at: now },
    ingest: { pipelineVersion: 2, phraseGapBeats: 1.5, createdAt: base?.createdAt || now },
    createdAt: base?.createdAt || now,
    updatedAt: now,
    manual: { ...(base?.manual ?? {}), lines: true, lyrics: true },
    diagnostics: [],
    variants: Array.isArray(base?.variants) ? base.variants : [],
  })
}
