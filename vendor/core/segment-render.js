/**
 * Server-side `EditorBackend.renderSegment` adapter.
 *
 * Maps an omni-score piano-roll segment back to DClilt's gap-free syllable wire
 * request for `provider.synthesize` (DCsynth minimal `/v1/{engine}/synth`):
 * - group carrier -> its confirmed syllable; later members of the same melisma
 *   group -> `'-'` with their own pitch and duration;
 * - rests (including synthetic gap rests) -> `SP` (or explicit `AP`);
 * - per-note language overrides via `config.noteLanguages` (never auto-G2P).
 *
 * The returned waveform is strictly fitted to `[startSec, endSec)` in samples
 * so omni-score's player can schedule every segment at `segment.startSec`
 * without overlaps or drift. Fitted WAVs are cached on disk in
 * `<svsHome>/segment-cache` so stateless subprocess hosts (AstrBot) reuse them.
 *
 * @module svs/core/segment-render
 */

import { join } from 'node:path'
import { BREATH, REST, assertSequential } from './compile.js'
import { ERROR_CODES, isRetryableError, svsError } from './errors.js'
import { HANZI, isZhLanguage, normalizeLanguage } from './languages.js'
import { svsHome, readConfig } from './library.js'
import { activeConnection } from './providers.js'
import { createPhraseCache, phraseSignature } from './phrase-cache.js'
import { decodeWav, encodeWav } from './wav.js'
import { pitchName } from './midi.js'

const MAX_SEGMENT_SECONDS = 60
const MAX_SEGMENT_NOTES = 500
const DEFAULT_SAMPLE_RATE = 44_100

/** @type {Map<string, ReturnType<typeof createPhraseCache>>} */
const cachesByDir = new Map()

function defaultSegmentCache() {
  const dir = join(svsHome(), 'segment-cache')
  let cache = cachesByDir.get(dir)
  if (cache === undefined) {
    cache = createPhraseCache({ dir, max: 128, ttlMs: 30 * 60_000 })
    cachesByDir.set(dir, cache)
  }
  return cache
}

function invalid(message) {
  return svsError(ERROR_CODES.INVALID, message)
}

/** @param {number} ms @param {AbortSignal} [signal] */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function synthesizeWithRetry(provider, request, signal, retries) {
  for (let tries = 0; ; tries++) {
    try {
      return await provider.synthesize(request, signal)
    } catch (error) {
      if (signal?.aborted || tries >= retries || !isRetryableError(error)) throw error
      const hint = Number(error?.retryAfterMs)
      const delayMs = Number.isFinite(hint) && hint >= 0
        ? Math.min(hint, 30_000)
        : Math.min(2_000 * 2 ** tries, 8_000)
      await sleep(delayMs, signal)
    }
  }
}

function fitSamples(samples, targetLength) {
  const out = new Float32Array(targetLength)
  out.set(samples.subarray(0, Math.min(samples.length, targetLength)))
  return out
}

function silenceWavResult(seconds) {
  const sampleRate = DEFAULT_SAMPLE_RATE
  const targetLength = Math.max(1, Math.round(seconds * sampleRate))
  const bytes = encodeWav(new Float32Array(targetLength), sampleRate)
  return { wav: bytes, sampleRate, seconds: targetLength / sampleRate }
}

/**
 * Build the validated, gap-free synthesis request for one segment.
 * Exported for tests and diagnostics.
 *
 * @param {object} segment omni-score `Segment` (note startSec relative to segment, ticks absolute).
 * @param {object} payload omni-score `SegmentPayload`.
 * @param {object} [config] Host render config `{ bpm, ticksPerBeat, language, noteLanguages, meter, voice }`.
 */
export function buildSegmentSynthRequest(segment, payload, config = {}) {
  if (segment === null || typeof segment !== 'object') throw invalid('segment is required')
  const startSec = Number(segment.startSec)
  const endSec = Number(segment.endSec)
  const startTick = Number(segment.startTick)
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || startSec < 0 || !(endSec > startSec)) {
    throw invalid('segment.startSec / endSec 不合法')
  }
  if (endSec - startSec > MAX_SEGMENT_SECONDS) {
    throw invalid(`单段时长不能超过 ${MAX_SEGMENT_SECONDS} 秒`)
  }
  if (!Number.isFinite(startTick)) throw invalid('segment.startTick 必须是有限数字')

  const ppq = Number(config.ticksPerBeat)
  if (!Number.isFinite(ppq) || ppq <= 0) throw invalid('config.ticksPerBeat 必须是正数')
  const bpm = config.bpm === undefined ? 120 : Number(config.bpm)
  if (!Number.isFinite(bpm) || bpm < 1 || bpm > 300) throw invalid('BPM 必须在 1..300 之间')
  const language = normalizeLanguage(config.language)
  const noteLanguages = config.noteLanguages !== null && typeof config.noteLanguages === 'object' && config.noteLanguages !== undefined
    ? config.noteLanguages
    : {}
  const meter = Array.isArray(config.meter) && config.meter.length === 2
    && Number.isFinite(Number(config.meter[0])) && Number.isFinite(Number(config.meter[1]))
    ? [Number(config.meter[0]), Number(config.meter[1])]
    : [4, 4]

  const notes = Array.isArray(segment.notes) ? segment.notes : []
  if (notes.length > MAX_SEGMENT_NOTES) throw invalid(`单段音符数不能超过 ${MAX_SEGMENT_NOTES}`)
  if (!payload || !Array.isArray(payload.members) || !Array.isArray(payload.syllables)
    || payload.members.length !== payload.syllables.length) {
    throw invalid('segment payload.members / syllables 结构不合法')
  }

  const memberInfo = new Map()
  payload.members.forEach((ids, unitIndex) => {
    if (!Array.isArray(ids) || ids.length === 0) throw invalid(`payload.members[${unitIndex}] 为空`)
    ids.forEach((id, memberIndex) => {
      if (typeof id !== 'string' || id === '') throw invalid('payload.members 含非法音符 id')
      if (memberInfo.has(id)) throw invalid(`音符 ${id} 在 payload.members 中重复`)
      memberInfo.set(id, { unitIndex, memberIndex, carrierId: ids[0] })
    })
  })

  const wireNotes = []
  let cursorTick = startTick
  for (let index = 0; index < notes.length; index++) {
    const note = notes[index]
    if (note === null || typeof note !== 'object') throw invalid(`第 ${index + 1} 个段内音符不是对象`)
    const noteStart = Number(note.startTick)
    const noteEnd = Number(note.endTick)
    const midi = Number(note.midi)
    if (!Number.isFinite(noteStart) || !Number.isFinite(noteEnd) || noteEnd <= noteStart) {
      throw invalid(`第 ${index + 1} 个段内音符的起止 tick 不合法`)
    }
    if (Math.abs(noteStart - cursorTick) > 1e-6) {
      throw invalid(`第 ${index + 1} 个段内音符与前一音符不连续（必须先解析出显式休止）`)
    }
    cursorTick = noteEnd
    if (!Number.isFinite(midi) || midi < 0 || midi > 127) throw invalid(`第 ${index + 1} 个音符 MIDI 超出 0..127`)

    const start = (noteStart - startTick) / ppq
    const dur = (noteEnd - noteStart) / ppq
    if (note.rest === true) {
      wireNotes.push({
        midi,
        pitch: pitchName(Math.round(midi)),
        start,
        dur,
        syllable: String(note.lyric ?? '').trim() === BREATH ? BREATH : REST,
        role: 'rest',
      })
      continue
    }

    const info = memberInfo.get(note.id)
    if (info === undefined) throw invalid(`音符 ${note.id} 缺少对应的 payload 分组信息`)
    const unit = payload.syllables[info.unitIndex] ?? {}
    const carrierLanguage = normalizeLanguage(noteLanguages[info.carrierId])
      || normalizeLanguage(unit.language)
      || language
    if (info.memberIndex > 0) {
      wireNotes.push({
        midi,
        pitch: pitchName(Math.round(midi)),
        start,
        dur,
        syllable: '-',
        role: 'sing',
        ...(carrierLanguage === '' ? {} : { language: carrierLanguage }),
      })
      continue
    }

    const syllable = String(note.lyric || note.pinyin || unit.lyric || unit.pinyin || '').trim()
    if (syllable === '' || syllable === '-') {
      throw invalid(`第 ${index + 1} 个音符缺少演唱音节（当前 "${syllable}"）；请在歌词或发音覆写中填写无声调拼音/音节，系统不会自动猜读音`)
    }
    if (isZhLanguage(carrierLanguage) && HANZI.test(syllable)) {
      throw invalid(`音符的音节是汉字「${syllable}」；zh 须写无声调拼音（例如 hang），休止写 SP、呼吸写 AP`)
    }
    wireNotes.push({
      midi,
      pitch: pitchName(Math.round(midi)),
      start,
      dur,
      syllable,
      role: 'sing',
      ...(carrierLanguage === '' ? {} : { language: carrierLanguage }),
    })
  }

  if (wireNotes.length === 0) return { notes: [], lyrics: '', bpm, meter, ...(language === '' ? {} : { language }) }
  assertSequential(wireNotes, 'the editor segment')
  return {
    notes: wireNotes,
    lyrics: wireNotes.map((note) => note.syllable).join(' '),
    bpm,
    meter,
    ...(language === '' ? {} : { language }),
  }
}

/**
 * Render one omni-score segment to exact-length WAV bytes via a registered synth provider.
 *
 * @param {object} service `SvsService` instance (for provider resolution).
 * @param {{ segment: object, payload: object, config?: object }} input
 * @param {{ signal?: AbortSignal, cache?: { get(sig: string): any, set(sig: string, val: any): void }, retries?: number }} [options]
 */
export async function renderEditorSegment(service, input, options = {}) {
  const { segment, payload, config = {} } = input ?? {}
  const request = buildSegmentSynthRequest(segment, payload, config)
  const expectedSeconds = Number(segment.endSec) - Number(segment.startSec)

  if (request.notes.length === 0) return silenceWavResult(expectedSeconds)

  const globalConfig = readConfig()
  const provider = service.resolveSynth(globalConfig.synthProvider)
  const connection = activeConnection(globalConfig)
  const voice = typeof config.voice === 'string' && config.voice.trim() !== ''
    ? config.voice.trim()
    : provider.id === 'dcsynth' && connection.singer
      ? connection.singer
      : globalConfig.defaultVoice !== ''
        ? globalConfig.defaultVoice
        : undefined
  if (voice !== undefined) request.voice = voice

  // Per-note carrier language overrides are part of the audio identity too;
  // `phraseSignature` already includes each note's `language` via request.notes.
  if (typeof provider.validate === 'function') {
    try {
      provider.validate(request)
    } catch (error) {
      if (error?.code !== undefined) throw error
      throw invalid(error instanceof Error ? error.message : String(error))
    }
  }

  const providerKey = `${provider.id}|${typeof provider.cacheKey === 'function' ? provider.cacheKey(request) : ''}`
  const signature = phraseSignature(providerKey, {
    notes: request.notes,
    lyrics: request.lyrics,
    bpm: request.bpm,
    meter: request.meter,
    voice: request.voice,
    language: request.language,
  })
  const cache = options.cache ?? defaultSegmentCache()
  const signal = options.signal

  const fromBytes = (bytes, source) => {
    let decoded
    try {
      decoded = decodeWav(bytes)
    } catch (error) {
      throw svsError(ERROR_CODES.UPSTREAM, `合成服务返回了无法解码的 WAV：${error instanceof Error ? error.message : String(error)}`)
    }
    const targetLength = Math.max(1, Math.round(expectedSeconds * decoded.sampleRate))
    const fitted = fitSamples(decoded.samples, targetLength)
    const wav = encodeWav(fitted, decoded.sampleRate)
    return { wav, sampleRate: decoded.sampleRate, seconds: targetLength / decoded.sampleRate, ...(source ? { log: source } : {}) }
  }

  const cached = cache.get(signature)
  if (cached?.bytes instanceof Uint8Array) {
    try {
      return fromBytes(cached.bytes)
    } catch {
      // Corrupt/stale cache entry: re-render below rather than failing playback.
    }
  }

  const retries = options.retries ?? globalConfig.synthRetries ?? 2
  const result = await synthesizeWithRetry(provider, request, signal, retries)
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  if (!(result?.bytes instanceof Uint8Array) || result.bytes.length === 0 || (result.format && result.format !== 'wav')) {
    throw svsError(ERROR_CODES.UPSTREAM, `当前合成服务（${provider.id}）未返回单声道 WAV PCM，不支持逐段走带试听`)
  }

  const rendered = fromBytes(result.bytes, `段渲染 ${Math.round(expectedSeconds * 100) / 100}s`)
  try {
    cache.set(signature, { bytes: rendered.wav, format: 'wav', sampleRate: rendered.sampleRate, seconds: rendered.seconds })
  } catch {
    // Cache I/O failure must never fail a successful render.
  }
  return rendered
}
