/**
 * Section melody creation through DCsynth (`POST /v1/melody/generate` and
 * `POST /v1/melody/continue`).
 *
 * The model writes one continuous 4/4 section from Chinese lyric lines (or
 * syllable-count placeholder lines for wordless melodies) plus a section intent
 * (`section`, `mood`, `key`, `tempo`, `vocalRange`, `creativity`), then `seed`
 * picks among candidate realizations (omitted `seed` draws a fresh non-zero
 * seed; pass the returned `seed` back explicitly to reproduce a take). The
 * returned score becomes beat notes for the canvas or a melody fragment with
 * `groupId` + `'-'` for melisma continuation notes.
 *
 * @module svs/core/melody
 */

import { createHash, randomInt } from 'node:crypto'
import { DOC_TICKS_PER_BEAT, hydrateSong, scoreDurationSeconds, studioDocFromNotes } from './document.js'
import { MAX_TITLE, readConfig } from './library.js'
import { PIPELINE_VERSION } from './score.js'
import { HANZI } from './languages.js'
import { pitchName } from './midi.js'
import { sectionLabel } from './canvas.js'

export const MELODY_SECTIONS = ['verse', 'chorus', 'insertion', 'bridge', 'outro']
export const MELODY_MOODS = ['neutral', 'negative', 'positive']

const INTENT_FIELDS = new Set(['key', 'tempo', 'mood', 'section', 'vocalRange', 'creativity'])
const MAX_LINES = 64
const MAX_RAW_LINE_CHARS = 1024
const MAX_LINE_SYLLABLES = 127
const MAX_SEED = 0xffffffff
const MIN_RANGE_MIDI = 35
const MAX_RANGE_MIDI = 94
const CONTINUATION_PPQ = 1000
const CONTINUATION_LOW_MIDI = 35
const CONTINUATION_HIGH_MIDI = 94
const SINGLE_HANZI_RE = /^[\u3400-\u9fff\uf900-\ufaff]$/

/**
 * Validate and normalize one `svs_melody` call into a DCsynth request shape.
 *
 * Only the fields `/v1/melody/generate` accepts are allowed through (its intent
 * schema is strict and rejects extras with 422). Chinese lyric punctuation is
 * left for the server to clean so its `punctuation_removed` warnings stay true.
 *
 * @param {unknown} args Tool arguments (`title`, `lines?`, `syllableCounts?`, `syllables?`, `intent?`, `seed?`, `melody?`).
 * @returns {{ title: string, lines: string[], lyricProxy: boolean, syllables?: string[], request: { lines: string[], intent?: object, seed?: number, melody?: string } }}
 */
export function prepareMelodyInput(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('svs_melody 需要参数对象 { title, lines 或 syllableCounts, intent?, seed? }。')
  }
  const input = /** @type {Record<string, any>} */ (args)
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') throw new Error('svs_melody 需要非空 title（曲目或乐段标题）。')
  if (title.length > MAX_TITLE) throw new Error(`title 最长 ${MAX_TITLE} 字（当前 ${title.length} 字）。`)

  const hasLines = input.lines !== undefined && input.lines !== null
  const hasCounts = input.syllableCounts !== undefined && input.syllableCounts !== null
  if (hasLines && hasCounts) {
    throw new Error('svs_melody 的 lines 与 syllableCounts 只能二选一：给 lines（中文歌词）或 syllableCounts（每行音节槽数，用占位字驱动生成）。')
  }
  if (!hasLines && !hasCounts) {
    throw new Error('svs_melody 需要 lines（中文歌词数组，一行一句，1–64 行）或 syllableCounts（每行音节槽数数组，1–64 项，每项 1–127）。')
  }
  let lines
  let lyricProxy = false
  if (hasLines) {
    if (!Array.isArray(input.lines) || input.lines.length === 0) {
      throw new Error('svs_melody 需要非空 lines：中文歌词数组，一行一句（1–64 行）。')
    }
    if (input.lines.length > MAX_LINES) throw new Error(`lines 最多 ${MAX_LINES} 行（当前 ${input.lines.length} 行）；请分乐段调用。`)
    lines = input.lines.map((line, index) => {
      if (typeof line !== 'string' || line.trim() === '') {
        throw new Error(`lines 第 ${index + 1} 行必须是非空歌词字符串。`)
      }
      const trimmed = line.trim()
      if (Array.from(trimmed).length > MAX_RAW_LINE_CHARS) {
        throw new Error(`lines 第 ${index + 1} 行过长（上限 ${MAX_RAW_LINE_CHARS} 字，清洗后每行不超过 127 字）。`)
      }
      return trimmed
    })
  } else {
    if (!Array.isArray(input.syllableCounts) || input.syllableCounts.length === 0) {
      throw new Error('syllableCounts 必须是非空数组：每行音节槽数（1–64 项，每项 1–127 的整数）。')
    }
    if (input.syllableCounts.length > MAX_LINES) {
      throw new Error(`syllableCounts 最多 ${MAX_LINES} 行（当前 ${input.syllableCounts.length} 行）；请分乐段调用。`)
    }
    const counts = input.syllableCounts.map((value, index) => {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_LINE_SYLLABLES) {
        throw new Error(`syllableCounts 第 ${index + 1} 项必须是 1–${MAX_LINE_SYLLABLES} 的整数（收到 ${JSON.stringify(value)}）。`)
      }
      return value
    })
    lines = counts.map((count) => '啦'.repeat(count))
    lyricProxy = true
  }

  let syllables
  if (input.syllables !== undefined && input.syllables !== null) {
    if (!Array.isArray(input.syllables)) {
      throw new Error('syllables 必须是字符串数组，与 lines（或 syllableCounts）逐行对应，每项是空格分隔的演唱音节。')
    }
    if (input.syllables.length !== lines.length) {
      throw new Error(`syllables 有 ${input.syllables.length} 行，但本次旋律有 ${lines.length} 行；须与 lines/syllableCounts 等长。`)
    }
    syllables = input.syllables.map((line, index) => {
      if (typeof line !== 'string' || line.trim() === '') {
        throw new Error(`syllables 第 ${index + 1} 行必须是非空字符串（该行各发声位的演唱音节，空格分隔）。`)
      }
      return line.trim()
    })
  }

  let intent
  if (input.intent !== undefined && input.intent !== null) {
    if (typeof input.intent !== 'object' || Array.isArray(input.intent)) {
      throw new Error('intent 必须是对象（可选字段：key, tempo, mood, section, vocalRange, creativity）。')
    }
    const unknown = Object.keys(input.intent).filter((key) => !INTENT_FIELDS.has(key)).sort()
    if (unknown.length > 0) {
      throw new Error(`intent 含不支持的字段 ${JSON.stringify(unknown)}；只支持 key, tempo, mood, section, vocalRange, creativity。`)
    }
    intent = {}
    if (input.intent.key !== undefined) {
      if (typeof input.intent.key !== 'string' || input.intent.key.trim() === '') throw new Error('intent.key 必须是调性名字符串，如 "C"、"Am"、"F#m"。')
      intent.key = input.intent.key.trim()
    }
    if (input.intent.tempo !== undefined) {
      const tempo = Number(input.intent.tempo)
      if (typeof input.intent.tempo !== 'number' || !Number.isFinite(tempo) || tempo < 30 || tempo > 300) {
        throw new Error(`intent.tempo 必须是 30–300 的数字（收到 ${JSON.stringify(input.intent.tempo)}）。`)
      }
      intent.tempo = tempo
    }
    if (input.intent.mood !== undefined) {
      if (!MELODY_MOODS.includes(input.intent.mood)) throw new Error(`intent.mood 只能是 ${MELODY_MOODS.join(' / ')}（收到 ${JSON.stringify(input.intent.mood)}）。`)
      intent.mood = input.intent.mood
    }
    if (input.intent.section !== undefined) {
      if (!MELODY_SECTIONS.includes(input.intent.section)) throw new Error(`intent.section 只能是 ${MELODY_SECTIONS.join(' / ')}（收到 ${JSON.stringify(input.intent.section)}）。`)
      intent.section = input.intent.section
    }
    if (input.intent.vocalRange !== undefined) {
      const range = input.intent.vocalRange
      if (!Array.isArray(range) || range.length !== 2 || range.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('intent.vocalRange 必须是 [最低音 MIDI, 最高音 MIDI] 两个数字，如 [60, 74]。')
      }
      if (range[0] < MIN_RANGE_MIDI || range[1] > MAX_RANGE_MIDI || range[0] >= range[1]) {
        throw new Error(`intent.vocalRange 须满足 ${MIN_RANGE_MIDI} ≤ 最低音 < 最高音 ≤ ${MAX_RANGE_MIDI}（收到 ${JSON.stringify(range)}）。`)
      }
      intent.vocalRange = [range[0], range[1]]
    }
    if (input.intent.creativity !== undefined) {
      const creativity = input.intent.creativity
      if (typeof creativity !== 'number' || !Number.isFinite(creativity) || creativity < 0 || creativity > 1) {
        throw new Error(`intent.creativity 必须是 0–1 的数字（收到 ${JSON.stringify(creativity)}）。`)
      }
      intent.creativity = creativity
    }
  }

  let seed
  if (input.seed !== undefined && input.seed !== null) {
    if (typeof input.seed !== 'number' || !Number.isInteger(input.seed) || input.seed < 0 || input.seed > MAX_SEED) {
      throw new Error(`seed 必须是 0–${MAX_SEED} 的整数（收到 ${JSON.stringify(input.seed)}）。`)
    }
    seed = input.seed
  } else {
    // Omitted seed draws a fresh non-zero seed: fixed default 0 plus uniform line
    // lengths repeatedly made the model produce the exact same melody per line.
    seed = randomInt(1, MAX_SEED + 1)
  }

  let melodyId
  if (input.melody !== undefined && input.melody !== null && input.melody !== '') {
    if (typeof input.melody !== 'string' || input.melody.trim() === '') throw new Error('melody 必须是非空的旋律服务 ID 字符串。')
    melodyId = input.melody.trim()
  }

  return {
    title,
    lines,
    lyricProxy,
    ...(syllables !== undefined ? { syllables } : {}),
    request: {
      lines,
      ...(intent !== undefined ? { intent } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(melodyId !== undefined ? { melody: melodyId } : {}),
    },
  }
}

/**
 * Convert a DCsynth melody result into beat notes for the canvas/fragment
 * layer, keeping only sentences from `fromSentence` (new continuation lines).
 *
 * Mapping follows the canonical score's own indices:
 * - notes are ordered by `startTick`; each `sentenceIndex` run is one DClilt
 *   line (`breaks` keep this partition across variant edits);
 * - silence (`startTick` gaps) stays implicit in beat positions, so the singer
 *   compiler inserts `SP` rests and breath slots without adding fake notes;
 * - within a line, distinct `syllableIndex` values are the singing slots. The
 *   first note of a slot carries the hanzi character (or the placeholder) and
 *   each later note of the same slot carries `'-'` — DCsynth `/synth`'s native
 *   melisma token, accepted verbatim by `svs_sing`;
 * - when explicit `syllables` are given (one whitespace-separated token list
 *   per new line, aligned to those slots), the first note of each slot stores
 *   its token in `pinyin` and continuations store `'-'`, so a later
 *   `svs_sing({ canvas: true })` / `svs_sing({ fragmentId })` can sing the
 *   explicit pronunciation without asking for it again.
 *
 * @param {{ title?: string, request: object, result: object, syllables?: string[], fromSentence?: number, lyricProxy?: boolean }} input
 * @returns {{
 *   notes: object[], breaks: number[], tags: string[], warnings: string[],
 *   info: { key: string, section: string, mood: string, seed: number },
 *   tempo: number, lyricProxy: boolean, syllableLineCounts: number[],
 * }}
 */
export function buildMelodyPart({ title = '', request, result, syllables, fromSentence = 0, lyricProxy = false }) {
  const score = result?.score
  if (score === null || typeof score !== 'object' || !Array.isArray(score.notes)) {
    throw new Error('DCsynth 旋律结果缺少 score.notes。')
  }
  const ppq = Number(score.ppq) > 0 ? Number(score.ppq) : 480
  const sentenceChars = (Array.isArray(score.sentences) ? score.sentences : []).map((line) => Array.from(String(line ?? '')))
  const startIndex = Math.max(0, Math.trunc(Number(fromSentence) || 0))

  const ordered = score.notes
    .map((note, index) => ({ note, index }))
    .filter(({ note }) => note !== null && typeof note === 'object'
      && Number.isFinite(note.pitch) && Number.isFinite(note.startTick)
      && Number.isFinite(note.durationTicks) && note.durationTicks > 0
      && Math.max(0, Math.trunc(Number(note.sentenceIndex) || 0)) >= startIndex)
    .sort((a, b) => a.note.startTick - b.note.startTick || a.index - b.index)
  if (ordered.length === 0) {
    throw new Error(startIndex > 0 ? '旋律服务未生成新的续写乐句。' : 'DCsynth 返回的旋律谱面没有有效音符。')
  }

  // New sentences in service order; each run of notes sharing sentenceIndex is one line.
  /** @type {Map<number, object[]>} */
  const bySentence = new Map()
  for (const { note } of ordered) {
    const sentenceIndex = Math.max(0, Math.trunc(Number(note.sentenceIndex) || 0))
    if (!bySentence.has(sentenceIndex)) bySentence.set(sentenceIndex, [])
    bySentence.get(sentenceIndex).push(note)
  }

  const info = melodyInfo(request, result)
  const tempo = melodyTempo(request, score)
  const tag = sectionLabel(info.section)
  /** @type {object[]} */
  const notes = []
  /** @type {number[]} */
  const breaks = []
  /** @type {string[]} */
  const tags = []
  /** @type {number[]} */
  const syllableLineCounts = []
  let groupSerial = 0

  for (const [sentenceIndex, rawNotes] of [...bySentence.entries()].sort((a, b) => a[0] - b[0])) {
    const lineIndex = sentenceIndex - startIndex
    const lineNotes = rawNotes.map((note) => ({
      midi: Math.min(127, Math.max(0, Math.round(note.pitch))),
      start: round3(Math.max(0, Number(note.startTick)) / ppq),
      dur: round3(Math.max(1 / DOC_TICKS_PER_BEAT, Number(note.durationTicks) / ppq)),
      syllableIndex: Math.max(0, Math.trunc(Number(note.syllableIndex) || 0)),
    }))
    const indices = [...new Set(lineNotes.map((note) => note.syllableIndex))].sort((a, b) => a - b)
    const slotIndex = new Map(indices.map((value, index) => [value, index]))
    let tokens = null
    if (syllables !== undefined) {
      if (lineIndex < 0 || lineIndex >= syllables.length) {
        throw new Error(`旋律服务返回的第 ${lineIndex + 1} 句超出了本次提供的 syllables（共 ${syllables.length} 行）；本次未写入。`)
      }
      tokens = String(syllables[lineIndex]).trim().split(/\s+/).filter(Boolean)
      if (tokens.length !== indices.length) {
        const clean = sentenceChars[sentenceIndex]?.join('') ?? ''
        throw new Error(`syllables 第 ${lineIndex + 1} 行需要 ${indices.length} 个音节（该行按 syllableIndex 去重共 ${indices.length} 个发声位），实给 ${tokens.length} 个；该行清洗后歌词为「${clean}」。本次未写入。`)
      }
      for (const [k, token] of tokens.entries()) {
        if (token === '-') {
          throw new Error(`syllables 第 ${lineIndex + 1} 行第 ${k + 1} 个音节不能是 "-"；"-" 只用于拖音续位，拖音位置由旋律自动推导。本次未写入。`)
        }
        if (HANZI.test(token)) {
          throw new Error(`syllables 第 ${lineIndex + 1} 行第 ${k + 1} 个音节是汉字 ${JSON.stringify(token)}；演唱音节须显式给出：zh 写无声调拼音，en 写英文音节。本次未写入。`)
        }
      }
    }
    if (notes.length > 0) breaks.push(notes.length)
    tags.push(tag)
    syllableLineCounts.push(indices.length)

    const seen = new Set()
    const groupIds = new Map()
    for (const note of lineNotes) {
      const groupKey = `${sentenceIndex}:${note.syllableIndex}`
      if (!groupIds.has(groupKey)) {
        groupSerial += 1
        groupIds.set(groupKey, `g${groupSerial}`)
      }
      const first = !seen.has(note.syllableIndex)
      seen.add(note.syllableIndex)
      const char = sentenceChars[sentenceIndex]?.[note.syllableIndex] || '呐'
      const pinyin = tokens === null ? '' : (first ? tokens[slotIndex.get(note.syllableIndex)] : '-')
      notes.push({
        midi: note.midi,
        pitch: pitchName(note.midi),
        start: note.start,
        dur: note.dur,
        syllable: first ? char : '-',
        pinyin,
        groupId: groupIds.get(groupKey),
      })
    }
  }

  return {
    notes,
    breaks,
    tags,
    warnings: formatMelodyWarnings(result.warnings),
    info,
    tempo,
    lyricProxy,
    syllableLineCounts,
  }
}

/**
 * Convert a DCsynth melody result into an unstored song record plus warnings.
 * Thin wrapper over `buildMelodyPart` kept for existing callers/tests.
 *
 * @param {{ title: string, request: object, result: object }} input
 * @returns {{ record: object, warnings: string[], info: { key: string, section: string, mood: string, seed: number } }}
 */
export function buildMelodySong({ title, request, result }) {
  const part = buildMelodyPart({ title, request, result })
  const docNotes = part.notes.map((note, index) => {
    const id = `n${index + 1}`
    return {
      id,
      start: Math.max(0, Math.round(note.start * DOC_TICKS_PER_BEAT)),
      length: Math.max(1, Math.round(note.dur * DOC_TICKS_PER_BEAT)),
      midi: note.midi,
      lyric: note.syllable,
      pinyin: note.pinyin ?? '',
      groupId: note.groupId,
    }
  })
  const { info, tempo, warnings } = part
  const meter = [4, 4]
  const identity = createHash('sha256')
    .update(JSON.stringify({
      title, bpm: tempo, meter, breaks: part.breaks,
      notes: docNotes.map((note) => [note.start, note.length, note.midi, note.lyric, note.groupId]),
    }))
    .digest('hex')
  const now = new Date().toISOString()
  const intentText = [
    `section ${info.section}`, `mood ${info.mood}`, `key ${info.key}`, `bpm ${tempo}`, `seed ${info.seed}`,
  ].join(' · ')
  const scoreDoc = studioDocFromNotes(docNotes, { name: title, tempo, ticksPerBeat: DOC_TICKS_PER_BEAT, language: 'zh' })
  const record = hydrateSong({
    id: `sq_${identity.slice(0, 10)}`,
    title,
    intro: `DCsynth 旋律创作（${intentText}）`,
    language: 'zh',
    source: { format: 'melody', name: 'dcsynth', bytes: 0, importer: 'dcsynth-melody' },
    candidate: { id: 'melody', label: `melody · ${info.section}` },
    score: scoreDoc,
    meter,
    durationSec: scoreDurationSeconds(scoreDoc),
    breaks: part.breaks,
    annotations: [],
    segmentation: { mode: 'composed', gapBeats: readConfig().phraseGapBeats, at: now },
    ingest: { pipelineVersion: PIPELINE_VERSION, phraseGapBeats: readConfig().phraseGapBeats, createdAt: now },
    createdAt: now,
    updatedAt: now,
    manual: { lines: true, lyrics: true },
    diagnostics: [],
    variants: [],
  })
  return { record, warnings, info }
}

/**
 * Convert complete canvas lines into the `prefix` payload for
 * `POST /v1/melody/continue` (Chinese lyric lines only, ppq 1000 integer ticks).
 *
 * The suffix rules are DCsynth's: `'-'` becomes `'*'`, and every line's last
 * note carries a trailing `'.'` so the service sees one complete sentence per
 * line (`'*.'` when the line ends on a melisma note). Returns `{ ok: false,
 * reason }` instead of throwing so the caller can fall back to `/generate`.
 *
 * @param {object[][]} lineSlices Notes per complete line (canvas beat notes).
 * @returns {{ ok: true, notes: { pitch: number, startTick: number, durationTicks: number, lyric: string }[], ppq: number, lineCount: number } | { ok: false, reason: string }}
 */
export function buildContinuePrefix(lineSlices) {
  if (!Array.isArray(lineSlices) || lineSlices.length === 0) return { ok: false, reason: '没有可用的完整前缀行' }
  let baseStart = null
  const prefixNotes = []
  for (const [lineIndex, slice] of lineSlices.entries()) {
    if (!Array.isArray(slice) || slice.length === 0) {
      return { ok: false, reason: `第 ${lineIndex + 1} 个前缀行没有音符` }
    }
    for (const [noteIndex, note] of slice.entries()) {
      const where = `第 ${lineIndex + 1} 个前缀行第 ${noteIndex + 1} 个音符`
      if (note === null || typeof note !== 'object') return { ok: false, reason: `${where}不合法` }
      const start = Number(note.start)
      const dur = Number(note.dur)
      const midi = Math.round(Number(note.midi))
      if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) {
        return { ok: false, reason: `${where}的拍位或时值不合法` }
      }
      if (!Number.isFinite(midi) || midi < CONTINUATION_LOW_MIDI || midi > CONTINUATION_HIGH_MIDI) {
        return { ok: false, reason: `${where}音高 MIDI ${Number.isFinite(midi) ? midi : note.midi} 超出续写支持范围 ${CONTINUATION_LOW_MIDI}–${CONTINUATION_HIGH_MIDI}` }
      }
      const syllable = typeof note.syllable === 'string' ? note.syllable.trim() : ''
      if (noteIndex === 0 && syllable === '-') {
        return { ok: false, reason: `${where}是拖音 "-"，行首不能是拖音` }
      }
      if (syllable !== '-' && !SINGLE_HANZI_RE.test(syllable)) {
        return { ok: false, reason: `${where}音节 ${JSON.stringify(note.syllable ?? '')} 不是单个汉字（续写接口只接受中文歌词前缀）` }
      }
      if (baseStart === null) baseStart = start
      const isLast = noteIndex === slice.length - 1
      const lyricBase = syllable === '-' ? '*' : syllable
      prefixNotes.push({
        pitch: midi,
        startTick: Math.max(0, Math.round((start - baseStart) * CONTINUATION_PPQ)),
        durationTicks: Math.max(1, Math.round(dur * CONTINUATION_PPQ)),
        lyric: isLast ? `${lyricBase}.` : lyricBase,
      })
    }
    if (!slice.some((note) => {
      const syllable = typeof note?.syllable === 'string' ? note.syllable.trim() : ''
      return SINGLE_HANZI_RE.test(syllable)
    })) {
      return { ok: false, reason: `第 ${lineIndex + 1} 个前缀行没有中文歌词（续写接口只接受中文歌词前缀）` }
    }
  }
  return { ok: true, notes: prefixNotes, ppq: CONTINUATION_PPQ, lineCount: lineSlices.length }
}

/** @param {object} request @param {object} result */
function melodyInfo(request, result) {
  return {
    key: typeof result.meta?.key === 'string' && result.meta.key !== '' ? result.meta.key : request.intent?.key ?? 'C',
    section: request.intent?.section
      ?? (typeof result.meta?.sections?.[0]?.type === 'string' ? result.meta.sections[0].type.toLowerCase() : 'verse'),
    mood: request.intent?.mood ?? result.meta?.mood ?? 'neutral',
    seed: Number.isInteger(result.seed) ? result.seed : (request.seed ?? 0),
  }
}

/** @param {object} request @param {object} score */
function melodyTempo(request, score) {
  // An explicit intent.tempo wins: the melody service always answers with its
  // own default tempo marker, so preferring score.tempo silently dropped the
  // caller's requested BPM.
  const requestedTempo = Number(request.intent?.tempo)
  const servedTempo = Number(score.tempo)
  const chosenTempo = requestedTempo > 0 ? requestedTempo : (servedTempo > 0 ? servedTempo : 90)
  return Math.min(300, Math.max(1, Math.round(chosenTempo)))
}

/** @param {number} value @returns {number} */
function round3(value) {
  return Math.round(value * 1000) / 1000
}

/** @param {unknown} warnings Raw `melody.warnings` entries from DCsynth. */
function formatMelodyWarnings(warnings) {
  if (!Array.isArray(warnings)) return []
  const out = []
  let punctuation = 0
  for (const item of warnings) {
    const code = typeof item?.code === 'string' ? item.code : ''
    if (code === 'punctuation_removed') punctuation += Number(item.count) || 0
    else if (code === 'oov_char_approximated') {
      out.push(`生僻字「${item.char ?? '?'}」已用同音字「${item.proxy ?? '?'}」(${item.pinyin ?? ''}) 近似作为模型输入，谱面歌词仍是原字。`)
    } else if (code === 'attributes_approximated' || code === '') {
      // Fixed informational notice from the service; does not change the score contract.
    } else {
      out.push(`旋律服务提示 ${code}${item.line !== undefined ? `（第 ${Number(item.line) + 1} 行）` : ''}。`)
    }
  }
  if (punctuation > 0) out.unshift(`歌词中的标点/空白已由服务端清洗（共 ${punctuation} 处）；行歌词与拼音请按清洗后的汉字对齐。`)
  return out
}
