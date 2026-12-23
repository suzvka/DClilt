/**
 * Section melody creation through DCsynth (`POST /v1/melody/generate`).
 *
 * The model writes one continuous 4/4 section from Chinese lyric lines plus a
 * section intent (`section`, `mood`, `key`, `tempo`, `vocalRange`, `creativity`),
 * then `seed` picks among candidate realizations. The returned canonical score
 * is stored as an ordinary library song — one DClilt line per lyric sentence
 * that produced notes, implicit silence for gaps, and `groupId` + `'-'` for
 * melisma continuation notes — so `song brief`, `lyrics update`, `svs edit` and
 * `svs_sing` all work on it unchanged.
 *
 * @module svs/core/melody
 */

import { createHash } from 'node:crypto'
import { DOC_TICKS_PER_BEAT, hydrateSong, scoreDurationSeconds } from './document.js'
import { MAX_TITLE, readConfig } from './library.js'
import { PIPELINE_VERSION } from './score.js'

export const MELODY_SECTIONS = ['verse', 'chorus', 'insertion', 'bridge', 'outro']
export const MELODY_MOODS = ['neutral', 'negative', 'positive']

const INTENT_FIELDS = new Set(['key', 'tempo', 'mood', 'section', 'vocalRange', 'creativity'])
const MAX_LINES = 64
const MAX_RAW_LINE_CHARS = 1024
const MAX_SEED = 0xffffffff
const MIN_RANGE_MIDI = 35
const MAX_RANGE_MIDI = 94

/**
 * Validate and normalize one `svs_melody` call into a DCsynth request shape.
 *
 * Only the fields `/v1/melody/generate` accepts are allowed through (its intent
 * schema is strict and rejects extras with 422). Chinese lyric punctuation is
 * left for the server to clean so its `punctuation_removed` warnings stay true.
 *
 * @param {unknown} args Tool arguments (`title`, `lines`, `intent?`, `seed?`, `melody?`).
 * @returns {{ title: string, request: { lines: string[], intent?: object, seed?: number, melody?: string } }}
 */
export function prepareMelodyInput(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('svs_melody 需要参数对象 { title, lines, intent?, seed? }。')
  }
  const input = /** @type {Record<string, any>} */ (args)
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (title === '') throw new Error('svs_melody 需要非空 title（曲目或乐段标题）。')
  if (title.length > MAX_TITLE) throw new Error(`title 最长 ${MAX_TITLE} 字（当前 ${title.length} 字）。`)

  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw new Error('svs_melody 需要非空 lines：中文歌词数组，一行一句（1–64 行）。')
  }
  if (input.lines.length > MAX_LINES) throw new Error(`lines 最多 ${MAX_LINES} 行（当前 ${input.lines.length} 行）；请分乐段调用。`)
  const lines = input.lines.map((line, index) => {
    if (typeof line !== 'string' || line.trim() === '') {
      throw new Error(`lines 第 ${index + 1} 行必须是非空歌词字符串。`)
    }
    const trimmed = line.trim()
    if (Array.from(trimmed).length > MAX_RAW_LINE_CHARS) {
      throw new Error(`lines 第 ${index + 1} 行过长（上限 ${MAX_RAW_LINE_CHARS} 字，清洗后每行不超过 127 字）。`)
    }
    return trimmed
  })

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
  }

  let melodyId
  if (input.melody !== undefined && input.melody !== null && input.melody !== '') {
    if (typeof input.melody !== 'string' || input.melody.trim() === '') throw new Error('melody 必须是非空的旋律服务 ID 字符串。')
    melodyId = input.melody.trim()
  }

  return {
    title,
    request: {
      lines,
      ...(intent !== undefined ? { intent } : {}),
      ...(seed !== undefined ? { seed } : {}),
      ...(melodyId !== undefined ? { melody: melodyId } : {}),
    },
  }
}

/**
 * Convert a DCsynth melody result into an unstored song record plus warnings.
 *
 * Mapping follows the canonical score's own indices:
 * - notes are ordered by `startTick`; each contiguous `sentenceIndex` run is one
 *   DClilt line (`breaks` keep this partition across variant edits);
 * - silence (`startTick` gaps) stays implicit in beat positions, so the singer
 *   compiler inserts `SP` rests and breath slots without adding fake notes;
 * - notes sharing a `(sentenceIndex, syllableIndex)` group are one syllable
 *   (一字多音): the group shares a `groupId`, its first note carries the hanzi
 *   character and each continuation note carries `'-'` — DCsynth `/synth`'s
 *   native melisma token, accepted verbatim by `svs_sing`.
 *
 * @param {{ title: string, request: object, result: object }} input
 * @returns {{ record: object, warnings: string[], info: { key: string, section: string, mood: string, seed: number } }}
 */
export function buildMelodySong({ title, request, result }) {
  const score = result?.score
  if (score === null || typeof score !== 'object' || !Array.isArray(score.notes)) {
    throw new Error('DCsynth 旋律结果缺少 score.notes。')
  }
  const ppq = Number(score.ppq) > 0 ? Number(score.ppq) : 480
  const tempo = Math.min(300, Math.max(1, Math.round(Number(score.tempo) > 0 ? Number(score.tempo) : request.intent?.tempo ?? 90)))
  const sentenceChars = (Array.isArray(score.sentences) ? score.sentences : []).map((line) => Array.from(String(line ?? '')))

  const ordered = score.notes
    .map((note, index) => ({ note, index }))
    .filter(({ note }) => note !== null && typeof note === 'object'
      && Number.isFinite(note.pitch) && Number.isFinite(note.startTick)
      && Number.isFinite(note.durationTicks) && note.durationTicks > 0)
    .sort((a, b) => a.note.startTick - b.note.startTick || a.index - b.index)
  if (ordered.length === 0) throw new Error('DCsynth 返回的旋律谱面没有有效音符。')

  /** @type {object[]} */
  const docNotes = []
  /** @type {number[]} */
  const breaks = []
  let lastSentence = -1
  let prevGroupKey = ''
  let groupRun = 0
  let groupId = ''

  for (const { note } of ordered) {
    const sentenceIndex = Math.max(0, Math.trunc(Number(note.sentenceIndex) || 0))
    const syllableIndex = Math.max(0, Math.trunc(Number(note.syllableIndex) || 0))
    if (docNotes.length > 0 && sentenceIndex !== lastSentence) breaks.push(docNotes.length)
    lastSentence = sentenceIndex

    const groupKey = `${sentenceIndex}:${syllableIndex}`
    const continuation = groupKey === prevGroupKey
    if (!continuation) {
      groupRun += 1
      groupId = `g${groupRun}`
      prevGroupKey = groupKey
    }
    const char = sentenceChars[sentenceIndex]?.[syllableIndex]
    const lyric = continuation ? '-' : (char || '呐')
    const start = Math.max(0, Math.round(note.startTick / ppq * DOC_TICKS_PER_BEAT))
    const length = Math.max(1, Math.round(note.durationTicks / ppq * DOC_TICKS_PER_BEAT))
    const id = `n${docNotes.length + 1}`
    docNotes.push({ id, start, length, midi: Math.min(127, Math.max(0, Math.round(note.pitch))), lyric, pinyin: '', groupId })
  }

  const info = {
    key: typeof result.meta?.key === 'string' && result.meta.key !== '' ? result.meta.key : request.intent?.key ?? 'C',
    section: request.intent?.section
      ?? (typeof result.meta?.sections?.[0]?.type === 'string' ? result.meta.sections[0].type.toLowerCase() : 'verse'),
    mood: request.intent?.mood ?? result.meta?.mood ?? 'neutral',
    seed: Number.isInteger(result.seed) ? result.seed : (request.seed ?? 0),
  }

  const warnings = formatMelodyWarnings(result.warnings)
  const meter = [4, 4]
  const identity = createHash('sha256')
    .update(JSON.stringify({
      title, bpm: tempo, meter, breaks,
      notes: docNotes.map((note) => [note.start, note.length, note.midi, note.lyric, note.groupId]),
    }))
    .digest('hex')
  const now = new Date().toISOString()
  const intentText = [
    `section ${info.section}`, `mood ${info.mood}`, `key ${info.key}`, `bpm ${tempo}`, `seed ${info.seed}`,
  ].join(' · ')
  const scoreDoc = { version: 1, name: title, tempo, ticksPerBeat: DOC_TICKS_PER_BEAT, notes: docNotes }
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
    breaks,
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
 * The tool-shaped summary of a stored (or already present) melody song.
 *
 * @param {{ record: object, warnings: string[], info: { key: string, section: string, mood: string, seed: number } }} built
 * @param {boolean} created
 */
export function melodySummary(built, created) {
  const { record, warnings, info } = built
  const lines = record.lines.map((line) => line.last - line.first + 1)
  const sung = record.lines.map((line, index) => `${index + 1}:${lines[index]}音符/${line.lyric.replace(/-/g, '')}`).join('，')
  return {
    songId: record.id,
    title: record.title,
    key: info.key,
    bpm: record.score.tempo,
    meter: `${record.meter[0]}/${record.meter[1]}`,
    section: info.section,
    mood: info.mood,
    lines: record.lines.length,
    notes: record.score.notes.length,
    durationSec: record.durationSec,
    seed: info.seed,
    created,
    lineNotes: lines,
    ...(warnings.length === 0 ? {} : { warning: warnings.join(' ') }),
    hint: `已写入曲库。各行明细：${sung}。演唱前先 "svs song brief ${record.id}"；拖音续音符（歌词为 -）在 svs_sing 的 syllables 对应位置写 "-"；个别音微调可用 "svs notes show ${record.id} --full" 查看后，用 "svs edit ${record.id}"（setNotes/transpose 等 ops）生成变体，再带 variantId 演唱。`,
  }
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
