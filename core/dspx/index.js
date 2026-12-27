/**
 * DSPX (DiffScope Project Exchange 1.0.0) ↔ omni-score StudioDoc adapter.
 *
 * Pure JS shared between Node and the browser piano-roll bundle (no `node:*`).
 * Scope of the first version: melody, lyrics, slurs, and per-note language for
 * visible singing clips, grouped into one candidate per vocal track at its real
 * timeline position. Curves (`params`), explicit phonemes/pronunciations,
 * vibrato, centShift, audio clips and embedded audio are reported as warnings
 * rather than silently emulated.
 *
 * Rests are represented as timeline gaps (never empty-lyric entity notes), so
 * DClilt's `withDefaultLyrics` never fills a rest with a placeholder syllable.
 *
 * @module svs/core/dspx
 */

import { defineScoreAdapter, defaultCurveStep, emptyCurves, findVocalTrack } from '@yungui/omni-score'
import { DSPX_TPQN, decodeDspxJson, encodeDspxJson, isZstdFrame, sniffDspx } from './codec.js'

export { DSPX_TPQN, isZstdFrame } from './codec.js'

const INT32_MAX = 2147483647
const VALID_DENOMINATORS = new Set([1, 2, 4, 8, 16, 32, 64, 128])
const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {number} midi */
function pitchNameOf(midi) {
  const m = Math.max(0, Math.min(127, Math.round(midi)))
  return `${PITCH_NAMES[m % 12]}${Math.floor(m / 12) - 1}`
}

function defaultLyricFor(language) {
  return !language || language === 'zh' ? '呐' : 'la'
}

/**
 * Normalize a DSPX language tag to DClilt's short code where common equivalents exist.
 * @param {unknown} value
 */
export function normalizeDspxLanguage(value) {
  const code = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (code === 'cmn' || code === 'zho' || code === 'zh') return 'zh'
  if (code === 'eng') return 'en'
  if (code === 'jpn') return 'ja'
  return code
}

/** Build a sorted, deduplicated tempo map that always starts at tick 0. */
function buildTempoMap(content) {
  const raw = isObject(content.timeline) && Array.isArray(content.timeline.tempos) ? content.timeline.tempos : []
  const byPos = new Map()
  for (const entry of raw) {
    if (!isObject(entry)) continue
    const pos = Math.round(Number(entry.pos))
    const value = Number(entry.value)
    if (Number.isFinite(pos) && pos >= 0 && Number.isFinite(value) && value > 0) byPos.set(pos, value)
  }
  const marks = [...byPos.entries()].map(([pos, value]) => ({ pos, value })).sort((a, b) => a.pos - b.pos)
  if (marks.length === 0) marks.push({ pos: 0, value: 120 })
  else if (marks[0].pos > 0) marks.unshift({ pos: 0, value: marks[0].value })

  const tempoAt = (tick) => {
    let bpm = marks[0].value
    for (const mark of marks) {
      if (mark.pos > tick) break
      bpm = mark.value
    }
    return bpm
  }

  const secondsAt = (target) => {
    let seconds = 0
    let cursor = 0
    let bpm = marks[0].value
    for (const mark of marks) {
      if (mark.pos >= target) break
      seconds += ((mark.pos - cursor) * 60) / (DSPX_TPQN * bpm)
      cursor = mark.pos
      bpm = mark.value
    }
    return seconds + ((target - cursor) * 60) / (DSPX_TPQN * bpm)
  }

  return { marks, tempoAt, secondsAt }
}

/** Build measure segments from 0-based measure `index` signatures without iterating measure-by-measure. */
function buildMeterSegments(content) {
  const raw = isObject(content.timeline) && Array.isArray(content.timeline.timeSignatures) ? content.timeline.timeSignatures : []
  const byIndex = new Map()
  for (const entry of raw) {
    if (!isObject(entry)) continue
    const index = Math.round(Number(entry.index))
    const numerator = Math.round(Number(entry.numerator))
    const denominator = Math.round(Number(entry.denominator))
    if (Number.isInteger(index) && index >= 0 && numerator >= 1 && VALID_DENOMINATORS.has(denominator)) {
      byIndex.set(index, { index, numerator, denominator })
    }
  }
  const sorted = [...byIndex.values()].sort((a, b) => a.index - b.index)
  if (sorted.length === 0) sorted.push({ index: 0, numerator: 4, denominator: 4 })
  if (sorted[0].index > 0) sorted.unshift({ index: 0, numerator: sorted[0].numerator, denominator: sorted[0].denominator })

  const segments = []
  let cursor = 0
  for (let k = 0; k < sorted.length; k += 1) {
    const current = sorted[k]
    const toIndex = k + 1 < sorted.length ? sorted[k + 1].index : Infinity
    const measureTicks = (current.numerator * 1920) / current.denominator
    const count = toIndex === Infinity ? Infinity : Math.max(0, toIndex - current.index)
    const startTick = cursor
    if (count !== Infinity) cursor += count * measureTicks
    segments.push({ startTick, endTick: cursor, numerator: current.numerator, denominator: current.denominator })
  }
  return segments
}

function meterAtTick(segments, tick) {
  let chosen = segments[0]
  for (const seg of segments) {
    if (seg.startTick <= tick) chosen = seg
    else break
  }
  return [chosen.numerator, chosen.denominator]
}

function singerLabelOf(clip) {
  const singers = isObject(clip.sources) && Array.isArray(clip.sources.singers) ? clip.sources.singers : []
  const first = singers.find(isObject)
  if (!first) return ''
  if (first.type === 'single') return typeof first.id === 'string' ? first.id : ''
  if (first.type === 'mixed') {
    const custom = isObject(first.workspace) && isObject(first.workspace.diffscope) ? first.workspace.diffscope.name : ''
    return typeof custom === 'string' && custom.trim() !== '' ? custom.trim() : '混合声库'
  }
  return ''
}

function hasCurveParams(clip) {
  return isObject(clip.params) && Object.keys(clip.params).length > 0
}

/**
 * Parse `.dspx` bytes into candidates and parallel StudioNote payloads.
 *
 * @param {Uint8Array} bytes
 * @returns {{
 *   name: string, tempo: number, ticksPerBeat: number, meter: [number, number],
 *   compressed: boolean, warnings: string[],
 *   candidates: Array<{ id: string, label: string, noteCount: number, lyricCount: number, language?: string, detail?: string }>,
 *   entries: Array<object>,
 * }}
 */
export function parseDspx(bytes) {
  const { root, compressed } = decodeDspxJson(bytes)
  const content = root.content
  const { marks, tempoAt, secondsAt } = buildTempoMap(content)
  const meterSegments = buildMeterSegments(content)
  const tempo = Math.round(tempoAt(0) * 100) / 100
  const meter = meterAtTick(meterSegments, 0)

  /** @type {string[]} */
  const warnings = []
  /** @type {string[]} */
  const globalWarnings = []

  const tempoChangeCount = marks.filter((m) => m.pos > 0).length
  if (tempoChangeCount > 0) {
    globalWarnings.push(`源工程存在 ${tempoChangeCount} 处变速，已按真实时值折算为单一主速度 ${tempo} BPM（小节网格可能不再对齐原曲）`)
  }
  if (tempo < 1 || tempo > 300) {
    globalWarnings.push(`主速度 ${tempo} BPM 超出曲库保存允许的 1–300，保存到曲库前请先调整速度`)
  }
  const globalCentShift = Number(content.global?.centShift)
  let sawCentShift = Number.isFinite(globalCentShift) && globalCentShift !== 0
  let sawParams = false
  let skippedAudioClips = 0
  let maxProjectEndTick = 0

  const candidates = []
  const entries = []

  content.tracks.forEach((track, trackIndex) => {
    if (!isObject(track) || !Array.isArray(track.clips)) return
    const trackName = typeof track.name === 'string' && track.name.trim() !== '' ? track.name.trim() : `轨道 ${trackIndex + 1}`
    /** Items from every singing clip on this track, in original project ticks. */
    const rawItems = []
    const singers = []
    let trackDefaultLanguage = ''
    let singingClipCount = 0

    track.clips.forEach((clip) => {
      if (!isObject(clip) || clip.type !== 'singing') {
        skippedAudioClips += 1
        return
      }
      if (hasCurveParams(clip)) sawParams = true
      const time = isObject(clip.time) ? clip.time : {}
      const pos = Number(time.pos)
      const clipStart = Number(time.clipStart)
      const clipLen = Number(time.clipLen)
      if (!Number.isFinite(pos) || !Number.isFinite(clipStart) || !Number.isFinite(clipLen) || clipLen < 1) return

      const clipDefaultLanguage = normalizeDspxLanguage(
        isObject(clip.workspace) && isObject(clip.workspace.diffscope) ? clip.workspace.diffscope.defaultLanguage : '',
      )
      if (trackDefaultLanguage === '' && clipDefaultLanguage !== '') trackDefaultLanguage = clipDefaultLanguage
      const singer = singerLabelOf(clip)
      if (singer !== '' && !singers.includes(singer)) singers.push(singer)
      singingClipCount += 1

      const visibleStart = Math.max(0, Math.round(pos))
      const visibleEnd = Math.min(INT32_MAX, Math.round(pos) + Math.round(clipLen))
      if (Array.isArray(clip.notes)) {
        for (const note of clip.notes) {
          if (!isObject(note)) continue
          const notePos = Number(note.pos)
          const noteLen = Number(note.length)
          const keyNum = Number(note.keyNum)
          if (!Number.isFinite(notePos) || notePos < 0 || !Number.isFinite(noteLen) || noteLen <= 0) continue
          if (!Number.isFinite(keyNum) || keyNum < 0 || keyNum > 127) continue
          if (note.centShift !== undefined && Number(note.centShift) !== 0) sawCentShift = true

          const noteStart = Math.round(pos) - Math.round(clipStart) + Math.round(notePos)
          const noteEnd = noteStart + Math.round(noteLen)
          const startTick = Math.max(noteStart, visibleStart)
          const endTick = Math.min(noteEnd, visibleEnd)
          if (endTick - startTick < 1) continue

          const lyric = typeof note.lyric === 'string' ? note.lyric.trim() : ''
          const pronunciation = typeof note.pronunciation?.edited === 'string' ? note.pronunciation.edited.trim() : ''
          const originalPron = typeof note.pronunciation?.original === 'string' ? note.pronunciation.original.trim() : ''
          const effectivePron = pronunciation || originalPron
          if (lyric === '' || effectivePron === 'SP' || effectivePron === 'AP') continue

          rawItems.push({
            startTick,
            endTick,
            keyNum: Math.round(keyNum),
            lyric,
            language: normalizeDspxLanguage(note.language) || clipDefaultLanguage,
          })
        }
      }
    })

    rawItems.sort((a, b) => a.startTick - b.startTick || (b.endTick - b.startTick) - (a.endTick - a.startTick))
    /** @type {typeof rawItems} */
    const kept = []
    let lastEnd = -1
    let droppedOverlap = 0
    for (const item of rawItems) {
      if (item.startTick < lastEnd) {
        droppedOverlap += 1
        continue
      }
      kept.push(item)
      lastEnd = item.endTick
    }
    if (kept.length === 0) return

    maxProjectEndTick = Math.max(maxProjectEndTick, lastEnd)
    const id = `t${trackIndex}`
    const singerLabel = singers[0] || ''
    const label = singerLabel !== '' && singerLabel !== trackName ? `${trackName} · ${singerLabel}` : trackName

    const localWarnings = []
    if (droppedOverlap > 0) localWarnings.push(`${label}：丢弃了 ${droppedOverlap} 个与其他音符重叠的音符`)

    const trackLanguage = trackDefaultLanguage || kept.find((item) => item.language !== '')?.language || ''
    const notes = []
    let groupSerial = 0
    let prevNormalLyric = ''
    let orphanSlurs = 0
    let plusCount = 0
    let minMidi = 127
    let maxMidi = 0

    for (const item of kept) {
      const sSec = secondsAt(item.startTick)
      const eSec = secondsAt(item.endTick)
      const start = Math.max(0, Math.round((sSec * tempo * DSPX_TPQN) / 60))
      const length = Math.max(1, Math.round(((eSec - sSec) * tempo * DSPX_TPQN) / 60))
      minMidi = Math.min(minMidi, item.keyNum)
      maxMidi = Math.max(maxMidi, item.keyNum)

      let lyric = item.lyric
      let groupId
      if (lyric === '-') {
        if (notes.length > 0) {
          groupId = notes[notes.length - 1].groupId
        } else {
          orphanSlurs += 1
          lyric = defaultLyricFor(trackLanguage || item.language)
          groupId = `g${++groupSerial}`
          prevNormalLyric = lyric
        }
      } else if (lyric === '+') {
        plusCount += 1
        lyric = prevNormalLyric || defaultLyricFor(trackLanguage || item.language)
        groupId = `g${++groupSerial}`
      } else {
        groupId = `g${++groupSerial}`
        prevNormalLyric = lyric
      }

      const note = {
        id: `n${notes.length + 1}`,
        start,
        length,
        midi: item.keyNum,
        lyric,
        pinyin: '',
        groupId,
      }
      if (lyric !== '-' && item.language !== '' && item.language !== trackLanguage) {
        note.language = item.language
      }
      notes.push(note)
    }

    if (orphanSlurs > 0) localWarnings.push(`${label}：${orphanSlurs} 个开头的 '-' 拖音无法绑定前音符，已替换为默认歌词`)
    if (plusCount > 0) localWarnings.push(`${label}：${plusCount} 个 '+' 多音节续唱符已近似替换为前一歌词`)

    const candidateMeter = meterAtTick(meterSegments, kept[0].startTick)
    const language = trackLanguage
    candidates.push({
      id,
      label,
      noteCount: notes.length,
      lyricCount: notes.filter((n) => n.lyric !== '-').length,
      ...(language ? { language } : {}),
      detail: `音域 ${pitchNameOf(minMidi)}–${pitchNameOf(maxMidi)} · ${candidateMeter[0]}/${candidateMeter[1]} · ${singingClipCount} 个片段`,
    })
    entries.push({
      id,
      trackIndex,
      clipCount: singingClipCount,
      label,
      trackName,
      singerLabel,
      language,
      meter: candidateMeter,
      notes,
      warnings: localWarnings,
    })
    warnings.push(...localWarnings)
  })

  if (skippedAudioClips > 0) {
    globalWarnings.push(`已忽略 ${skippedAudioClips} 个非 singing 片段（音频轨/音频片段不会导入人声旋律）`)
  }
  const embedded = isObject(content.workspace?.diffscope?.embeddedAudio) ? Object.keys(content.workspace.diffscope.embeddedAudio).length : 0
  if (embedded > 0) globalWarnings.push('工程包含内嵌音频，本次导入忽略音频内容')
  if (sawParams) globalWarnings.push('源工程包含参数曲线（params），当前版本导入已忽略')
  if (sawCentShift) globalWarnings.push('源工程包含非零音分偏移（centShift），已忽略（DClilt 音符为整数 MIDI 音高）')

  const projectName = typeof content.global?.name === 'string' && content.global.name.trim() !== '' ? content.global.name.trim() : 'DSPX 工程'
  if (candidates.length === 0) warnings.push('源工程中没有包含可见可唱音符的 singing 片段')

  return {
    name: projectName,
    tempo,
    ticksPerBeat: DSPX_TPQN,
    meter,
    durationSec: Math.round(secondsAt(maxProjectEndTick) * 10) / 10,
    compressed,
    warnings: [...globalWarnings, ...warnings],
    globalWarnings,
    candidates,
    entries,
  }
}

/**
 * Build a StudioDoc from parsed DSPX track candidates: one vocal track per
 * selected source track, keeping each note's position on the project timeline.
 *
 * @param {object} parsed Result of `parseDspx`.
 * @param {{ candidateIds?: readonly string[] }} [selection]
 */
export function dspxToDoc(parsed, selection = {}) {
  if (!parsed || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    throw new Error('没有可导入的人声轨')
  }
  const requested = Array.isArray(selection?.candidateIds) && selection.candidateIds.length > 0
    ? selection.candidateIds
    : [parsed.candidates[0].id]
  const byId = new Map(parsed.entries.map((entry) => [entry.id, entry]))
  const chosen = []
  for (const id of requested) {
    const entry = byId.get(id)
    if (entry === undefined) throw new Error(`DSPX 候选 ${JSON.stringify(id)} 不存在`)
    chosen.push(entry)
  }

  let noteSerial = 0
  let groupSerial = 0
  const tracks = chosen.map((entry, index) => {
    const localGroupIds = new Map()
    const notes = entry.notes.map((raw) => {
      const isTail = raw.lyric === '-' && localGroupIds.has(raw.groupId)
      if (!localGroupIds.has(raw.groupId)) localGroupIds.set(raw.groupId, `g${++groupSerial}`)
      noteSerial += 1
      const note = {
        ...raw,
        id: `n${noteSerial}`,
        start: raw.start,
        groupId: localGroupIds.get(raw.groupId),
      }
      if (isTail) {
        // omni-score canonical melisma member: shared groupId + empty lyric on non-carriers.
        note.lyric = ''
        delete note.language
      }
      return note
    })
    const language = entry.language || ''
    return {
      id: index === 0 ? 'vt_main' : `vt_${entry.id}`,
      kind: 'vocal',
      name: entry.trackName || entry.label || '主唱',
      ...(language ? { language } : {}),
      notes,
      curves: emptyCurves(defaultCurveStep(DSPX_TPQN)),
    }
  })

  const first = chosen[0]
  return {
    version: 2,
    name: parsed.name || first.trackName || 'DSPX 导入',
    tempo: Number(parsed.tempo) > 0 ? parsed.tempo : 120,
    ticksPerBeat: DSPX_TPQN,
    meter: [...first.meter],
    tracks,
  }
}

function cleanMeter(doc) {
  const raw = Array.isArray(doc?.meter) ? doc.meter : []
  const numerator = Math.round(Number(raw[0]))
  const denominator = Math.round(Number(raw[1]))
  if (numerator >= 1 && VALID_DENOMINATORS.has(denominator)) return [numerator, denominator]
  return [4, 4]
}

function buildDspxRoot(doc, options) {
  const track = findVocalTrack(doc, options.trackId)
  if (!track) throw new Error('未找到要导出的 vocal 人声轨')
  const ppq = Number(doc.ticksPerBeat) > 0 ? Number(doc.ticksPerBeat) : DSPX_TPQN
  const scale = DSPX_TPQN / ppq
  const trackLanguage = normalizeDspxLanguage(track.language) || normalizeDspxLanguage(doc.language) || 'zh'

  const allNotes = track.notes
    .filter((note) => note && typeof note.lyric === 'string' && Number.isFinite(note.start) && Number.isFinite(note.length) && note.length > 0)
    .slice()
    .sort((a, b) => a.start - b.start || a.midi - b.midi)

  // Group membership comes from `groupId` alone (omni-score truth); non-carrier
  // members have `lyric: ''` and must still be exported as `'-'` slur notes with
  // their own start/length. Only groups without any lyric or syllable are rests.
  const groups = new Map()
  for (const note of allNotes) {
    const groupId = typeof note.groupId === 'string' && note.groupId !== '' ? note.groupId : note.id
    if (!groups.has(groupId)) groups.set(groupId, [])
    groups.get(groupId).push(note)
  }

  const notes = []
  for (const members of groups.values()) {
    const isRestGroup = members.every((n) => n.lyric.trim() === '' && (n.syllable === undefined || n.syllable === null))
    if (isRestGroup) continue
    const lyricSource = members.find((n) => {
      const lyric = n.lyric.trim()
      return lyric !== '' && lyric !== '-'
    }) ?? members[0]
    const rawLyric = lyricSource.lyric.trim()
    const carrierLyric = rawLyric !== '' && rawLyric !== '-' ? rawLyric : defaultLyricFor(trackLanguage)
    const carrierLanguage = normalizeDspxLanguage(lyricSource.language)
    for (let index = 0; index < members.length; index++) {
      const note = members[index]
      const start = Math.max(0, Math.round(note.start * scale))
      const end = Math.max(start + 1, Math.round((note.start + note.length) * scale))
      if (end > INT32_MAX) throw new Error('音符时间超出 DSPX int32 tick 范围，无法导出')
      const lyric = index === 0 ? carrierLyric : '-'
      notes.push({
        centShift: 0,
        keyNum: Math.min(127, Math.max(0, Math.round(note.midi))),
        length: end - start,
        lyric,
        pos: start,
        language: lyric === '-' ? '' : carrierLanguage,
        phonemes: { edited: [], original: [] },
        pronunciation: { edited: '', original: '' },
        vibrato: { amp: 0, end: 0, freq: 0, offset: 0, phase: 0, points: { amp: [], freq: [] }, start: 0 },
        workspace: {},
      })
    }
  }
  notes.sort((a, b) => a.pos - b.pos || a.keyNum - b.keyNum)
  // Emit a strictly monophonic line: the editor allows overlapping durations, but
  // overlapping DSPX notes get dropped on import (losing slur tails). Clip each
  // earlier note at the next onset in the exported copy without touching the doc.
  const monophonic = []
  for (const note of notes) {
    const prev = monophonic[monophonic.length - 1]
    if (prev && note.pos < prev.pos + prev.length) {
      if (note.pos <= prev.pos) continue
      prev.length = note.pos - prev.pos
    }
    monophonic.push(note)
  }
  if (monophonic.length === 0) throw new Error('该人声轨没有可导出的有歌词音符')
  let maxEnd = 0
  for (const n of monophonic) maxEnd = Math.max(maxEnd, n.pos + n.length)

  const [numerator, denominator] = cleanMeter(doc)
  const bpm = Math.min(1000, Math.max(10, Number(doc.tempo) > 0 ? Number(doc.tempo) : 120))
  const sources = typeof options.singerId === 'string' && options.singerId.trim() !== ''
    ? {
        category: 'diffsinger',
        singers: [{ type: 'single', id: options.singerId.trim(), extra: {}, workspace: {} }],
        mix: [],
      }
    : null

  const singerClipId = track.name || '主唱'
  return {
    $schema: 'https://dspx.diffscope.org/schema/1.0.0/dspx.schema.json',
    version: '1.0.0',
    content: {
      global: {
        author: '',
        centShift: 0,
        editorId: 'org.diffscope.diffscope',
        editorName: 'DiffScope',
        name: typeof doc.name === 'string' && doc.name.trim() !== '' ? doc.name : 'Untitled',
      },
      master: { control: { gain: 0, mute: false, pan: 0 } },
      timeline: {
        tempos: [{ pos: 0, value: bpm }],
        timeSignatures: [{ index: 0, numerator, denominator }],
        labels: [],
      },
      tracks: [{
        name: track.name || 'Vocal',
        control: { gain: 0, mute: false, pan: 0, solo: false },
        clips: [{
          type: 'singing',
          name: singerClipId,
          control: { gain: 0, mute: false, pan: 0 },
          time: { pos: 0, clipStart: 0, clipLen: maxEnd, length: maxEnd },      
          notes: monophonic,
          params: {},
          sources,
          workspace: { diffscope: { defaultLanguage: trackLanguage } },
        }],
        workspace: {},
      }],
      workspace: {},
    },
  }
}

/**
 * Export a StudioDoc vocal track to `.dspx` bytes.
 *
 * Default output is uncompressed UTF-8 JSON (DiffScope reads it transparently and
 * works in any browser/Node environment). Pass `{ compress: true, zstdCompress }`
 * (e.g. `node:zlib` `zstdCompressSync`) to emit a zstd frame.
 *
 * @param {object} doc StudioDoc.
 * @param {{ trackId?: string, compress?: boolean, zstdCompress?: (bytes: Uint8Array) => Uint8Array, singerId?: string }} [options]
 * @returns {Uint8Array}
 */
export function writeDspx(doc, options = {}) {
  const root = buildDspxRoot(doc, options ?? {})
  return encodeDspxJson(root, { compress: options?.compress === true, zstdCompress: options?.zstdCompress })
}

/** Safe download file name for a song/project title. */
export function dspxFileName(title) {
  const base = String(title ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  return `${(base || 'song').slice(0, 80)}.dspx`
}

/** Conforming omni-score ScoreFormatAdapter (parse & fromDoc are synchronous). */
export const dspxAdapter = defineScoreAdapter({
  id: 'dspx',
  label: 'DSPX 工程',
  extensions: ['.dspx'],
  mimeType: 'application/octet-stream',
  sniff: (bytes) => sniffDspx(bytes),
  parse: (bytes) => parseDspx(bytes),
  toDoc: (parsed, selection) => dspxToDoc(parsed, selection),
  fromDoc: (doc, options) => writeDspx(doc, options),
})
