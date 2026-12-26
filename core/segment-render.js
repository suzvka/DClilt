/**
 * Server-side `EditorBackend.renderSegment` adapter.
 *
 * Maps an omni-score piano-roll segment back to DClilt's gap-free wire request
 * for `provider.synthesize`:
 * - group carrier -> its confirmed syllable (or, when the payload carries real
 *   phoneme tokens such as `zh/h`, a DCsynth RenderState `state` entry built
 *   from those tokens, DS word groups and omni-score's phoneme durations);
 * - later members of the same melisma group -> `'-'` with their own pitch and
 *   duration; rests (including synthetic gap rests) -> `SP` (or explicit `AP`);
 * - per-note language overrides via `config.noteLanguages`.
 *
 * Phrase edge SP context (omni-score `headPadSeconds`/`tailPadSeconds`) is part
 * of the `state` phoneme timeline. The head pad holds the first syllable's
 * pre-beat consonants (e.g. `x` before `in`), so state renders KEEP the head
 * pad and crop only the tail SP pad: samples span `[startSec - headPad, endSec)`
 * and `offsetSec = -headPadSeconds` tells omni-score where to schedule them.
 * Non-state (notes) renders stay body-only `[startSec, endSec)` with `offsetSec`
 * 0. Adjacent segment windows never overlap because `splitSegments` only breaks
 * at gaps >= headPad + tailPad. Fitted WAVs are cached on disk in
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
import { buildPhrasePhonemeLayout, cropEdgeSamples, trimEdgePhonemes } from '@yungui/omni-score'

const MAX_SEGMENT_SECONDS = 60
const MAX_SEGMENT_NOTES = 500
const DEFAULT_SAMPLE_RATE = 44_100

/**
 * Real phoneme tokens carry a `lang/name` prefix (e.g. `zh/h`, `en/ae`);
 * bare `SP`/`AP` are the only prefix-less tokens a RenderState may carry.
 */
function isStatePhonemeToken(token) {
  if (token === 'SP' || token === 'AP') return true
  return /^[A-Za-z][A-Za-z0-9_-]*\/[^/\s]+$/.test(token)
}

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

function normalizeStateToken(token) {
  const trimmed = String(token ?? '').trim()
  if (/^(sp|ap)$/i.test(trimmed)) return trimmed.toUpperCase()
  const slash = trimmed.indexOf('/')
  if (slash > 0) {
    const prefix = trimmed.slice(0, slash).trim().toLowerCase()
    const name = trimmed.slice(slash + 1).trim()
    if (prefix !== '' && name !== '') return `${prefix}/${name}`
  }
  return trimmed
}

/**
 * Build the validated, gap-free synthesis request for one segment.
 * Exported for tests and diagnostics.
 *
 * Besides the syllable-level `notes` wire (kept for every provider), a payload
 * whose phoneme tokens are real RenderState tokens (`zh/h`, `en/ae`, `SP`, `AP`)
 * also yields `phonemeState` for DCsynth's `state` entry: DS word groups are
 * rebuilt from the token stream and omni-score's `payload.effective` becomes
 * `phonemeDurations` when its total matches the note timeline.
 *
 * @param {object} segment omni-score `Segment` (note startSec relative to segment, ticks absolute).
 * @param {object} payload omni-score `SegmentPayload`.
 * @param {object} [config] Host render config `{ bpm, ticksPerBeat, language, noteLanguages, meter, voice }`.
 */
function buildSegmentRenderPlan(segment, payload, config = {}) {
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
  const syllableIssues = []
  let stateEligible = true
  let sawPhonemeToken = false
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
    const midiRounded = Math.round(midi)
    const isRest = note.rest === true
    if (isRest) {
      const restToken = String(note.lyric ?? '').trim() === BREATH ? BREATH : REST
      wireNotes.push({
        midi,
        pitch: pitchName(midiRounded),
        start,
        dur,
        syllable: restToken,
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
        pitch: pitchName(midiRounded),
        start,
        dur,
        syllable: '-',
        role: 'sing',
        ...(carrierLanguage === '' ? {} : { language: carrierLanguage }),
      })
      continue
    }

    // Explicit phoneme tokens (omni-score buildUnits: note.syllable.phonemes
    // or the backend resolver's tokens) feed the DCsynth state entry.
    const rawTokens = Array.isArray(unit.phonemes)
      ? unit.phonemes.map((token) => normalizeStateToken(token))
      : []
    if (rawTokens.length > 0 && rawTokens.every((token) => token !== '' && isStatePhonemeToken(token))) {
      if (rawTokens.some((token) => token.includes('/'))) sawPhonemeToken = true
    } else {
      stateEligible = false
    }

    const candidates = [note.pinyin, unit.pinyin, note.lyric, unit.lyric]
      .map((value) => String(value ?? '').trim())
      .filter((value) => value !== '')
    const usable = candidates.find((value) => value !== '-'
      && !/[\s\r\n]/.test(value)
      && !(isZhLanguage(carrierLanguage) && HANZI.test(value)))
    const syllable = usable ?? candidates[0] ?? ''
    if (usable === undefined) syllableIssues.push({ index, syllable, carrierLanguage })
    wireNotes.push({
      midi,
      pitch: pitchName(midiRounded),
      start,
      dur,
      syllable,
      role: 'sing',
      ...(carrierLanguage === '' ? {} : { language: carrierLanguage }),
    })
  }

  let phonemeState = null
  let headPadSeconds = 0
  let tailPadSeconds = 0
  const stateReady = stateEligible && sawPhonemeToken && notes.length > 0
  if (stateReady) {
    let layout
    try {
      layout = buildPhrasePhonemeLayout(notes, payload, {
        language: language || undefined,
        headPadSeconds: segment.headPadSeconds ?? payload.headPadSeconds,
        tailPadSeconds: segment.tailPadSeconds ?? payload.tailPadSeconds,
      })
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : String(error))
    }
    headPadSeconds = layout.headPadSeconds
    tailPadSeconds = layout.tailPadSeconds
    phonemeState = {
      version: 1,
      phonemes: layout.phonemes,
      notes: layout.notes,
      groups: layout.groups,
      phonemeDurations: layout.phonemeDurations,
    }
  } else if (syllableIssues.length > 0) {
    const issue = syllableIssues[0]
    if (issue.syllable === '' || issue.syllable === '-') {
      throw invalid(`第 ${issue.index + 1} 个音符缺少演唱音节（当前 "${issue.syllable}"）；请在歌词或发音覆写中填写无声调拼音/音节，或填写显式音素序列`)
    }
    throw invalid(`第 ${issue.index + 1} 个音符缺少可唱音节：歌词「${issue.syllable}」是汉字；请在发音覆写中填写无声调拼音（例如 hang），填写显式音素（如 zh/h zh/ang），休止写 SP、呼吸写 AP`)
  }

  if (wireNotes.length === 0) {
    return {
      request: { notes: [], lyrics: '', bpm, meter, ...(language === '' ? {} : { language }) },
      headPadSeconds: 0,
      tailPadSeconds: 0,
    }
  }
  assertSequential(wireNotes, 'the editor segment')
  return {
    request: {
      notes: wireNotes,
      lyrics: wireNotes.map((note) => note.syllable).join(' '),
      bpm,
      meter,
      ...(language === '' ? {} : { language }),
      ...(phonemeState === null ? {} : { phonemeState }),
    },
    headPadSeconds,
    tailPadSeconds,
  }
}

/** 供测试与调用方使用的合成请求；首尾 SP 边距只挂在 phonemeState 内。 */
export function buildSegmentSynthRequest(segment, payload, config = {}) {
  return buildSegmentRenderPlan(segment, payload, config).request
}

/**
 * Resolve the registered synth provider and apply the shared voice selection
 * (request voice → DCsynth connection singer → default voice).
 *
 * @param {object} service `SvsService` instance.
 * @param {object} request `buildSegmentSynthRequest` output (mutated with `voice`).
 * @param {object} config Host render config.
 */
function resolveEditorProvider(service, request, config) {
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
  return { provider, globalConfig }
}

/** Run the provider's request validation, surfacing failures as `invalid`. */
function validateEditorRequest(provider, request) {
  if (typeof provider.validate !== 'function') return
  try {
    provider.validate(request)
  } catch (error) {
    if (error?.code !== undefined) throw error
    throw invalid(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Render one omni-score segment to WAV bytes via a registered synth provider.
 * State renders keep the head SP pad (containing pre-beat consonants) and crop the tail
 * pad, returning `offsetSec = -headPadSeconds`; non-state renders are body-only (`offsetSec` 0).
 *
 * @param {object} service `SvsService` instance (for provider resolution).
 * @param {{ segment: object, payload: object, config?: object }} input
 * @param {{ signal?: AbortSignal, cache?: { get(sig: string): any, set(sig: string, val: any): void }, retries?: number }} [options]
 */
export async function renderEditorSegment(service, input, options = {}) {
  const { segment, payload, config = {} } = input ?? {}
  const { request, headPadSeconds, tailPadSeconds } = buildSegmentRenderPlan(segment, payload, config)
  const expectedSeconds = Number(segment.endSec) - Number(segment.startSec)
  const offsetSec = headPadSeconds > 0 ? -headPadSeconds : 0

  if (request.notes.length === 0) return { ...silenceWavResult(expectedSeconds), offsetSec }

  const { provider, globalConfig } = resolveEditorProvider(service, request, config)
  // Per-note carrier language overrides are part of the audio identity too;
  // `phraseSignature` already includes each note's `language` via request.notes.
  validateEditorRequest(provider, request)

  const providerKey = `${provider.id}|${typeof provider.cacheKey === 'function' ? provider.cacheKey(request) : ''}`
  const signature = phraseSignature(providerKey, {
    // Bump when the returned audio window changes so cached body-only WAVs are never mislabelled.
    renderWindow: 'body-plus-head-pad-v1',
    notes: request.notes,
    lyrics: request.lyrics,
    bpm: request.bpm,
    meter: request.meter,
    voice: request.voice,
    language: request.language,
    phonemeState: request.phonemeState ?? null,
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
    const targetLength = Math.max(1, Math.round((expectedSeconds + headPadSeconds) * decoded.sampleRate))
    // 保留头边距（首音节声母 x 在拍点前的头 SP 词预算内发声），只裁掉尾部补出的 SP；韵母仍对齐段起点。
    const windowSamples = tailPadSeconds > 0
      ? cropEdgeSamples(decoded.samples, decoded.sampleRate, 0, tailPadSeconds)
      : decoded.samples
    const fitted = fitSamples(windowSamples, targetLength)
    const wav = encodeWav(fitted, decoded.sampleRate)
    return { wav, sampleRate: decoded.sampleRate, seconds: targetLength / decoded.sampleRate, offsetSec, ...(source ? { log: source } : {}) }
  }

  const cached = cache.get(signature)
  if (cached?.bytes instanceof Uint8Array) {
    try {
      // 缓存里存的已是最终成品波形：直接解码校验并原样返回，不能二次裁剪/拉伸。
      const decoded = decodeWav(cached.bytes)
      return { wav: cached.bytes, sampleRate: decoded.sampleRate, seconds: decoded.samples.length / decoded.sampleRate, offsetSec }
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

/**
 * Predict per-phoneme durations for one omni-score segment via the active
 * provider's `predictDurations` (DCsynth `op: "duration"`).
 *
 * The request is the same gap-free RenderState the renderer builds, minus
 * `phonemeDurations`: prediction starts from score facts only, so omni-score's
 * three duration layers stay the single source of truth — the raw layer is
 * derived from note seconds, the returned prediction feeds the edit layer
 * (`syllable.automation`), and user boundary offsets are applied on top by
 * omni-score's planner when rendering.
 *
 * @param {object} service `SvsService` instance (for provider resolution).
 * @param {{ segment: object, payload: object, config?: object }} input
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ durations: number[] }>} Seconds per `phonemeState.phonemes` token.
 */
export async function predictEditorSegmentDurations(service, input, options = {}) {
  const { segment, payload, config = {} } = input ?? {}
  const { request, headPadSeconds, tailPadSeconds } = buildSegmentRenderPlan(segment, payload, config)
  const state = request.phonemeState
  if (request.notes.length === 0 || !state || !Array.isArray(state.phonemes) || state.phonemes.length === 0) {
    throw invalid('该段没有可预测的音素序列：需要声库词典就绪或显式音素')
  }
  delete state.phonemeDurations
  const { provider } = resolveEditorProvider(service, request, config)
  if (typeof provider.predictDurations !== 'function') {
    throw svsError(ERROR_CODES.INVALID, `当前合成服务（${provider.id}）不支持音素时长预测`)
  }
  validateEditorRequest(provider, request)
  const signal = options.signal
  let durations
  try {
    durations = await provider.predictDurations(request, signal)
  } catch (error) {
    if (signal?.aborted) throw error
    if (error?.code !== undefined) throw error
    throw svsError(ERROR_CODES.UPSTREAM, error instanceof Error ? error.message : String(error))
  }
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  if (!Array.isArray(durations) || durations.length !== state.phonemes.length
    || durations.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    throw svsError(ERROR_CODES.UPSTREAM, '合成服务返回的音素时长预测结果长度或数值非法')
  }
  // 去掉边距 SP 两个预测值，剩余与未垫 payload.syllables 的扁平音素一一对应
  const bodyDurations = trimEdgePhonemes(durations, headPadSeconds > 0 ? 1 : 0, tailPadSeconds > 0 ? 1 : 0)
  return { durations: bodyDurations ?? [] }
}
