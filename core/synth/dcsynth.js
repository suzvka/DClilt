/** DCsynth v1 minimal score synthesis provider (synth + account usage). */

import { assertSequential } from '../compile.js'
import { decodeWav, encodeWav } from '../wav.js'
import { activeConnection, connectionOf, DEFAULT_DCSYNTH_BASE_URL } from '../providers.js'
import { HANZI, isZhLanguage, normalizeLanguage } from '../languages.js'
import { ERROR_CODES, svsError } from '../errors.js'

/** Account console URL where a signed-in user subscribes free and issues an API Key. */
function consoleAccountUrl(connection) {
  const base = String(connection?.baseUrl || '').replace(/\/+$/, '') || 'https://dcsynth.coze.site'
  try { return new URL('/web/account', base).href } catch { return 'https://dcsynth.coze.site/web/account' }
}

/**
 * One preflight error listing every missing connection field at once, with
 * steps both a person and a model can act on. Never asks for Token in chat.
 */
function missingCredentialError(connection, missing) {
  const labels = { baseUrl: 'API 基础地址', token: 'API Token', singer: '演唱声库' }
  const accountUrl = consoleAccountUrl(connection)
  const lines = [
    `[MISSING_CREDENTIAL] 唱歌服务还缺少配置：${missing.map((key) => labels[key] || key).join('、')}。请勿重试合成，也切勿让用户把 Token 发到聊天里（不要在聊天里收集 Token）。`,
    '请引导用户本人按下面步骤完成：',
  ]
  if (missing.includes('token')) {
    lines.push(
      `- 打开 ${accountUrl} 登录/注册（登录后自动跳回该页）；若尚未订阅套餐，先点「订阅免费版」（免费额度每日 10,000 credits，每日 04:00 刷新）。`,
      '- 点击「创建 API Key」，立即复制 dcs_sk_ 开头的密钥（完整密钥只显示这一次，关闭后无法找回）。',
    )
  }
  lines.push('- 到本插件设置页的「合成服务设置」，把密钥粘贴进「API Token」保存。')
  if (missing.includes('singer')) {
    lines.push('- 在「合成服务设置」的声库列表里点选一个声库保存即可（不用手抄声库名）。')
  }
  if (missing.includes('baseUrl')) {
    lines.push('- 在「合成服务设置」填写 API 基础地址（官方地址：https://dcsynth.coze.site）。')
  }
  return svsError(ERROR_CODES.MISSING_CREDENTIAL, lines.join('\n'), { missing: missing.slice() })
}

function invalidCredentialError(connection, status, detail) {
  const suffix = detail ? `（返回：${String(detail).replace(/\s+/g, ' ').slice(0, 200)}）` : ''
  return svsError(
    ERROR_CODES.INVALID_CREDENTIAL,
    `[INVALID_CREDENTIAL] 声音服务 API Token 无效、已过期或已被吊销（HTTP ${status}）${suffix}。`
      + '请勿用原 Token 反复重试，也切勿让用户把新 Token 发到聊天里。'
      + `请引导管理员打开 ${consoleAccountUrl(connection)} 登录后点「重新生成」签发新密钥并立即复制（只显示一次），`
      + '再到本插件「合成服务设置」更新 API Token。',
    { status },
  )
}

export { encodeWav } from '../wav.js'

/** A usage query is a read, so it gets a short deadline of its own. */
const USAGE_TIMEOUT_MS = 15_000

/**
 * Mark a failure as worth another attempt, so the timeline renderer can retry
 * it without a caller having to classify messages.
 *
 * @template {Error} T
 * @param {T} error
 * @param {number} [retryAfterMs] What the service asked to wait, if it said.
 * @returns {T}
 */
function retryable(error, retryAfterMs) {
  error.retryable = true
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs
  return error
}

/**
 * Read a `Retry-After` header: seconds, or an HTTP date.
 * @param {string | null} value
 * @returns {number | undefined}
 */
function retryAfterMs(value) {
  if (value === null || value.trim() === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - Date.now())
}

/** @param {() => object} readConfig */
function prepareRequest(readConfig, request) {
  const config = readConfig()
  const connection = activeConnection(config)
  const singer = connection.singer || request.voice || ''
  // Request language may be empty (legacy: zh rules, field left out of the
  // payload); a note may override it for mixed-language songs.
  const language = normalizeLanguage(request.language)
  const requestNotes = Array.isArray(request.notes) ? request.notes : []
  if (request.phonemeState !== undefined && request.phonemeState !== null) {
    validatePhonemeState(request.phonemeState)
  } else {
    const zhRules = isZhLanguage(language)
    const missing = requestNotes.flatMap((note, index) => typeof note.syllable !== 'string' || note.syllable.trim() === '' ? [index + 1] : [])
    if (missing.length) {
      const list = `第 ${missing.slice(0, 12).join('、')}${missing.length > 12 ? '…' : ''} 个音符`
      throw new Error(zhRules
        ? `曲目尚有 ${missing.length} 个音符没有音节（${list}）；每个音符都要有一个拼音音节，休止写 SP、呼吸写 AP。`
        : `曲目尚有 ${missing.length} 个音符没有音节（${list}）；每个音符都要有一个发音音节，休止写 SP、呼吸写 AP。`)
    }
    const hanzi = requestNotes.findIndex((note) => (
      isZhLanguage(normalizeLanguage(note.language) || language) && HANZI.test(note.syllable)
    ))
    if (hanzi >= 0) throw new Error(`第 ${hanzi + 1} 个音符的音节是汉字 ${JSON.stringify(requestNotes[hanzi].syllable.trim())}；SVS API 只接收拼音音节，请改用无声调拼音（例如「行」写 hang）。`)
  }

  const base = String(connection.baseUrl || '').replace(/\/+$/, '')
  const token = connection.token || process.env[config.synthKeyEnv || 'DCSYNTH_API_TOKEN'] || ''
  // Report every missing credential at once instead of making the user fix
  // voicebank and token in separate failed attempts.
  const missing = []
  if (base === '') missing.push('baseUrl')
  if (!token) missing.push('token')
  if (!singer) missing.push('singer')
  if (missing.length) throw missingCredentialError(connection, missing)
  let root
  try { root = new URL(base) } catch { throw new Error(`${connection.name} API 地址不是有效 URL。`) }
  if (root.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(root.hostname)) throw new Error(`${connection.name} API 必须使用 HTTPS（本机回环地址除外）。`)
  const engine = connection.engine || 'diffsinger'
  // Text ops (duration / pitch / variance) live on the bare engine path and are
  // discriminated by `body.op`; only synthesis appends `/synth`.
  const taskEndpoint = new URL(`${base}/v1/${encodeURIComponent(engine)}`)
  const endpoint = new URL(`${taskEndpoint.href}/synth`)
  return { config, connection, singer, language, taskEndpoint, endpoint, token }
}

/**
 * Validate an explicit phoneme RenderState before sending it to the `state`
 * entry (mirrors DCsynth's schema + semantic checks).
 *
 * @param {any} state
 */
function validatePhonemeState(state) {
  if (state === null || typeof state !== 'object') throw new Error('音素状态不合法：state 必须是对象。')
  if (state.version !== 1) throw new Error('音素状态不合法：version 必须为 1。')
  if (!Array.isArray(state.phonemes) || state.phonemes.length === 0) throw new Error('音素状态不合法：phonemes 不能为空。')
  for (const [index, phoneme] of state.phonemes.entries()) {
    if (phoneme === null || typeof phoneme !== 'object'
      || typeof phoneme.token !== 'string' || phoneme.token.trim() === ''
      || typeof phoneme.language !== 'string') {
      throw new Error(`音素状态不合法：第 ${index + 1} 个音素缺少 token/language。`)
    }
    const slash = phoneme.token.indexOf('/')
    if (slash > 0 && phoneme.token.slice(0, slash) !== phoneme.language) {
      throw new Error(`音素状态不合法：音素 ${JSON.stringify(phoneme.token)} 的语言前缀与 language ${JSON.stringify(phoneme.language)} 不一致。`)
    }
  }
  if (!Array.isArray(state.notes) || state.notes.length === 0) throw new Error('音素状态不合法：notes 不能为空。')
  let totalDuration = 0
  for (const [index, note] of state.notes.entries()) {
    if (note === null || typeof note !== 'object'
      || typeof note.midi !== 'number' || !Number.isFinite(note.midi) || note.midi < 0 || note.midi > 127
      || typeof note.duration !== 'number' || !Number.isFinite(note.duration) || note.duration < 0
      || typeof note.rest !== 'boolean') {
      throw new Error(`音素状态不合法：第 ${index + 1} 个音符缺少有效的 midi/duration/rest。`)
    }
    totalDuration += note.duration
  }
  if (!(totalDuration > 0)) throw new Error('音素状态不合法：音符总时长必须大于 0。')
  if (!Array.isArray(state.groups) || state.groups.length === 0) throw new Error('音素状态不合法：groups 不能为空。')
  const coveredPhonemes = state.groups.reduce((sum, group) => sum + (group?.phonemes ?? 0), 0)
  const coveredNotes = state.groups.reduce((sum, group) => sum + (group?.notes ?? 0), 0)
  for (const [index, group] of state.groups.entries()) {
    if (group === null || typeof group !== 'object'
      || !Number.isInteger(group.phonemes) || group.phonemes < 1
      || !Number.isInteger(group.notes) || group.notes < 1) {
      throw new Error(`音素状态不合法：第 ${index + 1} 个分组的 phonemes/notes 必须是正整数。`)
    }
  }
  if (coveredPhonemes !== state.phonemes.length || coveredNotes !== state.notes.length) {
    throw new Error('音素状态不合法：groups 没有覆盖全部音符与音素。')
  }
  if (state.phonemeDurations !== undefined) {
    const durations = state.phonemeDurations
    if (!Array.isArray(durations) || durations.length !== state.phonemes.length) {
      throw new Error('音素状态不合法：phonemeDurations 长度必须与 phonemes 一致。')
    }
    let sum = 0
    for (const value of durations) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error('音素状态不合法：phonemeDurations 必须是非负有限数字。')
      }
      sum += value
    }
    if (Math.abs(sum - totalDuration) > 1e-6) {
      throw new Error('音素状态不合法：phonemeDurations 总和与音符总时长不一致。')
    }
  }
}

/** Keep only schema-allowed state fields when posting to the service. */
function wirePhonemeState(state) {
  return {
    version: 1,
    phonemes: state.phonemes.map((phoneme) => ({
      token: phoneme.token.trim(),
      language: normalizeLanguage(phoneme.language),
    })),
    notes: state.notes.map((note) => ({
      midi: note.midi,
      duration: note.duration,
      rest: note.rest === true,
    })),
    groups: state.groups.map((group) => ({ phonemes: group.phonemes, notes: group.notes })),
    ...(Array.isArray(state.phonemeDurations) ? { phonemeDurations: state.phonemeDurations.slice() } : {}),
  }
}

export function createDcsynthSynth(readConfig) {
  return {
    id: 'dcsynth',
    label: 'DCSVS',
    capabilities() {
      const connection = activeConnection(readConfig())
      return {
        acceptsLyrics: true,
        // The answers are mono PCM WAV, so a score may be rendered one phrase
        // at a time and joined (`timeline.js`).
        pcm: true,
        notes: `${safeHost(connection.baseUrl)} · ${connection.singer || 'choose a voicebank in settings'}`,
      }
    },
    validate(request) {
      prepareRequest(readConfig, request)
    },
    /**
     * Identity of the settings this provider resolves on its own: the endpoint,
     * engine, voicebank, speaker and any tuning field the connection carries.
     * They decide the audio just as much as the request does, so a cached
     * phrase or job keyed without them would serve another voice's audio.
     */
    cacheKey(request) {
      const connection = activeConnection(readConfig())
      // Spread first, so a tuning setting added to the connection later is
      // part of the identity without having to be listed here.
      const settings = {
        ...connection,
        baseUrl: String(connection.baseUrl || '').replace(/\/+$/, ''),
        singer: connection.singer || request?.voice || '',
      }
      // Token and display-only fields do not change the audio.
      delete settings.id
      delete settings.name
      delete settings.protocol
      delete settings.token
      return JSON.stringify(Object.keys(settings).sort().map((key) => [key, settings[key]]))
    },
    async synthesize(request, signal) {
      const { config, connection, singer, language, endpoint, token } = prepareRequest(readConfig, request)
      // This service renders durations one after another, so a gap or an
      // overlap between two notes would change the rhythm without a word.
      if (Array.isArray(request.notes) && request.notes.length > 0) {
        assertSequential(request.notes, 'the DCsynth request')
      }

      const payload = request.phonemeState !== undefined && request.phonemeState !== null
        ? {
            version: 1,
            singer,
            audioFormat: 'wav',
            ...(connection.speaker ? { speaker: connection.speaker } : {}),
            state: wirePhonemeState(request.phonemeState),
          }
        : {
            version: 1,
            singer,
            audioFormat: 'wav',
            ...(connection.speaker ? { speaker: connection.speaker } : {}),
            ...(language === '' ? {} : { language }),
            notes: (Array.isArray(request.notes) ? request.notes : []).map((note) => {
              const noteLanguage = normalizeLanguage(note.language)
              return {
                lyric: note.syllable.trim(),
                midi: note.midi,
                duration: round(note.dur * 60 / Math.max(1, request.bpm)),
                ...(noteLanguage === '' ? {} : { language: noteLanguage }),
              }
            }),
          }
      const timeout = AbortSignal.timeout(config.timeoutMs ?? 120_000)
      let response
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/x-ndjson, application/json',
          },
          body: JSON.stringify(payload),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
      } catch (error) {
        if (signal?.aborted) throw error
        if (timeout.aborted) throw retryable(new Error('DCsynth 合成超时；请稍后重试。'))
        throw retryable(new Error(`DCsynth 请求失败：${error instanceof Error ? error.message : String(error)}`))
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 600)
        if (response.status === 401 || response.status === 403) throw invalidCredentialError(connection, response.status, detail)
        const error = new Error(`DCsynth 返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`)
        // A rate limit or a bad gateway passes; a rejected request does not.
        if (response.status === 429 || response.status >= 500) {
          throw retryable(error, retryAfterMs(response.headers.get('retry-after')))
        }
        throw error
      }
      const result = await readResult(response)
      if (result?.type === 'error') {
        const problem = result.problem ?? result
        // Streaming answers keep HTTP 200 and put the failure in the terminal
        // NDJSON event: honour problem.status as if it were the HTTP status.
        const status = Number(problem.status)
        if (status === 401 || status === 403) throw invalidCredentialError(connection, status, problem.message ?? problem.detail)
        const error = new Error(`DCsynth 合成失败${problem.code ? ` (${problem.code})` : ''}：${problem.message ?? problem.detail ?? '未知错误'}`)
        if (Number.isFinite(status) && status >= 500) throw retryable(error)
        throw error
      }
      const audio = result?.audio
      if (!audio || !Number.isInteger(audio.sampleRate) || audio.sampleRate <= 0) {
        throw new Error('DCsynth 响应缺少有效的 result.audio 音频载荷。')
      }
      if (audio.channels !== 1) throw new Error(`DCsynth 返回 ${audio.channels} 声道；当前 provider 只支持单声道 PCM。`)
      if (audio.format === 'wav') {
        if (typeof audio.data !== 'string' || audio.data.length === 0) {
          throw new Error('DCsynth 返回了空的 WAV 音频数据。')
        }
        const raw = Buffer.from(audio.data, 'base64')
        const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        let decoded
        try {
          decoded = decodeWav(bytes)
        } catch (error) {
          throw new Error(`DCsynth 返回了无效的 WAV 音频数据：${error instanceof Error ? error.message : String(error)}`)
        }
        if (decoded.samples.length === 0) throw new Error('DCsynth 返回了空的 WAV 波形。')
        return { bytes, format: 'wav', seconds: round(decoded.samples.length / decoded.sampleRate * 10) / 10 }
      }
      if (!Array.isArray(audio.samples) || audio.samples.length === 0) {
        throw new Error('DCsynth 响应缺少有效的 result.audio PCM 样本。')
      }
      const samples = audio.samples
      for (let i = 0; i < samples.length; i++) {
        if (typeof samples[i] !== 'number' || !Number.isFinite(samples[i])) throw new Error(`DCsynth 返回了无效 PCM 样本（索引 ${i}）。`)
      }
      const bytes = encodeWav(samples, audio.sampleRate)
      return { bytes, format: 'wav', seconds: round(samples.length / audio.sampleRate * 10) / 10 }
    },
    /**
     * Predict per-phoneme durations (seconds) through DCsynth's duration op
     * (`POST /v1/{engine}`, `op: "duration"`). Only score facts travel: curves,
     * sampling and any existing `phonemeDurations` are dropped because the
     * duration schema is strict and does not consume them.
     *
     * @param {import('../contracts.js').SynthesisRequest} request
     * @param {AbortSignal} [signal]
     * @returns {Promise<number[]>} One duration per `request.phonemeState.phonemes` token.
     */
    async predictDurations(request, signal) {
      const { config, connection, singer, taskEndpoint, token } = prepareRequest(readConfig, request)
      const state = request.phonemeState
      if (!state || !Array.isArray(state.phonemes) || state.phonemes.length === 0) {
        throw new Error('DCsynth 时长预测缺少音素状态（phonemeState）。')
      }
      const wire = wirePhonemeState(state)
      delete wire.phonemeDurations
      const payload = {
        version: 1,
        op: 'duration',
        singer,
        ...(connection.speaker ? { speaker: connection.speaker } : {}),
        state: wire,
      }
      const timeout = AbortSignal.timeout(config.timeoutMs ?? 120_000)
      let response
      try {
        response = await fetch(taskEndpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/x-ndjson, application/json',
          },
          body: JSON.stringify(payload),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        })
      } catch (error) {
        if (signal?.aborted) throw error
        if (timeout.aborted) throw retryable(new Error('DCsynth 时长预测超时；请稍后重试。'))
        throw retryable(new Error(`DCsynth 时长预测请求失败：${error instanceof Error ? error.message : String(error)}`))
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 600)
        const error = new Error(`DCsynth 时长预测返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`)
        if (response.status === 429 || response.status >= 500) {
          throw retryable(error, retryAfterMs(response.headers.get('retry-after')))
        }
        throw error
      }
      const result = await readResult(response)
      if (result?.type === 'error') {
        const problem = result.problem ?? result
        const error = new Error(`DCsynth 时长预测失败${problem.code ? ` (${problem.code})` : ''}：${problem.message ?? problem.detail ?? '未知错误'}`)
        const status = Number(problem.status)
        if (Number.isFinite(status) && status >= 500) throw retryable(error)
        throw error
      }
      const durations = result?.task?.state?.phonemeDurations
      if (!Array.isArray(durations) || durations.length !== state.phonemes.length) {
        throw new Error('DCsynth 时长预测响应缺少有效的 result.task.state.phonemeDurations。')
      }
      for (const value of durations) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          throw new Error('DCsynth 时长预测返回了无效的音素时长。')
        }
      }
      return durations.slice()
    },
    /**
     * Compose one continuous section's melody through DCsynth's platform melody
     * service (`POST /v1/melody/generate`, same bearer token as singing).
     *
     * Melody generation is a platform service and needs no voicebank, so unlike
     * `synthesize` it does not require a selected singer.
     *
     * @param {{ lines: string[], intent?: object, seed?: number }} request
     * @param {AbortSignal} [signal]
     * @returns {Promise<object>} `result.melody` (`score`, `seed`, `meta`, `warnings`, `midiBase64`).
     */
    async generateMelody(request, signal) {
      const payload = {
        version: 1,
        lyrics: { lines: request.lines },
        ...(request.intent === undefined ? {} : { intent: request.intent }),
        ...(request.seed === undefined ? {} : { seed: request.seed }),
      }
      return postMelodyRequest(readConfig, '/v1/melody/generate', payload, signal, '旋律生成')
    },
    /**
     * Report the account's quota and usage (`GET /v1/usage`, same bearer token).
     *
     * The service answers the payload the web console shows: the active plan's
     * quota window, credits already spent and the counters of that window. It
     * only counts, so asking never spends anything.
     *
     * `options.providerId` asks about one stored connection instead of the
     * active one, so the settings panel can show every provider's quota.
     *
     * Failures carry a marker the caller can classify without parsing text:
     * `usageUnsupported` (the server does not implement the optional endpoint),
     * `usageEndpoint` (the endpoint exists but the query failed) and
     * `usageUnconfigured` (no base URL or token to ask with).
     *
     * @param {AbortSignal} [signal]
     * @param {{ providerId?: string }} [options]
     * @returns {Promise<object>} `{ plan, subscription, period, quota, usage }`.
     */
    async usage(signal, options = {}) {
      const config = readConfig()
      const connection = options.providerId === undefined || options.providerId === ''
        ? activeConnection(config)
        : connectionOf(config, options.providerId)
      const unconfigured = (message) => {
        const error = new Error(message)
        error.usageUnconfigured = true
        return error
      }
      const unsupported = (message) => {
        const error = new Error(message)
        error.usageUnsupported = true
        return error
      }
      const endpoint = (message) => {
        const error = new Error(message)
        error.usageEndpoint = true
        return error
      }
      const base = String(connection.baseUrl || '').replace(/\/+$/, '')
      if (base === '') throw unconfigured(`请先在「合成服务设置」填写服务商「${connection.name}」的 API 基础地址。`)
      let root
      try { root = new URL(base) } catch { throw unconfigured(`${connection.name} API 地址不是有效 URL。`) }
      if (root.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(root.hostname)) throw unconfigured(`${connection.name} API 必须使用 HTTPS（本机回环地址除外）。`)
      const token = connection.token || process.env[config.synthKeyEnv || 'DCSYNTH_API_TOKEN'] || ''
      if (!token) throw unconfigured(`请先在「合成服务设置」填写服务商「${connection.name}」的 API Token。`)
      const timeout = AbortSignal.timeout(USAGE_TIMEOUT_MS)
      let response
      try {
        response = await fetch(`${base}/v1/usage`, {
          headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
        })
      } catch (error) {
        if (signal?.aborted) throw error
        // The endpoint may well exist; only the query failed (timeout or unreachable).
        if (timeout.aborted) throw endpoint('DCsynth 配额查询超时；请稍后重试。')
        throw endpoint(`DCsynth 配额查询失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 300)
        const hint = response.status === 401 || response.status === 403 ? '（Token 无效或已过期）' : ''
        const error = new Error(`DCsynth 配额查询返回 HTTP ${response.status}${hint}${detail ? `：${detail}` : ''}`)
        error.status = response.status
        if (response.status === 404 || response.status === 405 || response.status === 501) {
          error.usageUnsupported = true
        } else {
          // Any other status means the route answered; only the query failed.
          error.usageEndpoint = true
        }
        throw error
      }
      let body
      try {
        body = await response.json()
      } catch {
        throw unsupported('DCsynth 配额查询返回的不是 JSON。')
      }
      if (body === null || typeof body !== 'object' || body.quota === undefined || body.usage === undefined) {
        throw unsupported('DCsynth 配额查询的响应缺少 quota/usage 字段。')
      }
      return body
    },
  }
}

/** POST one melody request and return its `result.melody` payload. */
async function postMelodyRequest(readConfig, endpointPath, payload, signal, errorLabel) {
  const config = readConfig()
  const connection = activeConnection(config)
  const base = String(connection.baseUrl || '').replace(/\/+$/, '')
  if (base === '') throw new Error(`请先在「合成服务设置」填写服务商「${connection.name}」的 API 基础地址。`)
  let root
  try { root = new URL(base) } catch { throw new Error(`${connection.name} API 地址不是有效 URL。`) }
  if (root.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(root.hostname)) throw new Error(`${connection.name} API 必须使用 HTTPS（本机回环地址除外）。`)
  const token = connection.token || process.env[config.synthKeyEnv || 'DCSYNTH_API_TOKEN'] || ''
  if (!token) throw missingCredentialError(connection, ['token'])

  const endpoint = `${base}${endpointPath}`
  const timeout = AbortSignal.timeout(config.timeoutMs ?? 120_000)
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/x-ndjson, application/json',
      },
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    if (timeout.aborted) throw retryable(new Error(`DCsynth ${errorLabel}超时；请稍后重试。`))
    throw retryable(new Error(`DCsynth ${errorLabel}请求失败：${error instanceof Error ? error.message : String(error)}`))
  }
  if (!response.ok) {
    const raw = (await response.text().catch(() => '')).slice(0, 600)
    let detail = raw
    try {
      const body = JSON.parse(raw)
      detail = [body.code, body.detail ?? body.title ?? body.message].filter(Boolean).join(' ') || raw
    } catch { /* non-JSON body: keep the raw excerpt */ }
    if (response.status === 401 || response.status === 403) throw invalidCredentialError(connection, response.status, detail)
    const error = new Error(`DCsynth ${errorLabel}返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`)
    if (response.status === 429 || response.status >= 500) {
      throw retryable(error, retryAfterMs(response.headers.get('retry-after')))
    }
    throw error
  }
  const result = await readResult(response)
  if (result?.type === 'error') {
    const problem = result.problem ?? result
    const status = Number(problem.status)
    if (status === 401 || status === 403) throw invalidCredentialError(connection, status, problem.message ?? problem.detail)
    const error = new Error(`DCsynth ${errorLabel}失败${problem.code ? ` (${problem.code})` : ''}：${problem.message ?? problem.detail ?? '未知错误'}${oovAdvice(problem)}`)
    if (Number.isFinite(status) && status >= 500) throw retryable(error)
    throw error
  }
  const melody = result?.melody
  if (!melody || !Array.isArray(melody.score?.notes) || melody.score.notes.length === 0) {
    throw new Error('DCsynth 响应缺少有效的 result.melody.score 旋律谱面。')
  }
  return melody
}

/** Read one JSON result or NDJSON events, retaining only the terminal result. */
async function readResult(response) {
  const text = await response.text()
  if (!text.trim()) throw new Error('DCsynth 返回了空响应。')
  try {
    const parsed = JSON.parse(text)
    return parsed.type ? parsed : parsed.result ? { type: 'result', ...parsed.result } : { type: 'result', ...parsed }
  } catch {
    let terminal
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.trim()) continue
      let event
      try { event = JSON.parse(line) } catch { throw new Error(`DCsynth NDJSON 第 ${index + 1} 行格式错误。`) }
      if (event.type === 'result' || event.type === 'error') terminal = event
    }
    if (!terminal) throw new Error('DCsynth NDJSON 响应没有 result/error 终态事件。')
    return terminal
  }
}

function safeHost(value) { try { return new URL(value || DEFAULT_DCSYNTH_BASE_URL).host } catch { return 'invalid URL' } }
function round(value) { return Math.round(value * 1e6) / 1e6 }

/**
 * DCsynth melody lyrics keep only hanzi (punctuation is cleaned); other
 * characters fail with E_OOV_CHAR. Add what to do about it to the error.
 * @param {{ code?: unknown, message?: unknown, detail?: unknown }} problem
 * @returns {string}
 */
function oovAdvice(problem) {
  const text = [problem?.code, problem?.message ?? problem?.detail].filter(Boolean).join(' ')
  const match = /E_OOV_CHAR:\s*unsupported character '(.+?)'(?:\s*in line (\d+))?/i.exec(text)
  if (match === null) return ''
  const where = match[2] === undefined ? '' : `第 ${Number(match[2]) + 1} 行`
  return `。${where}含旋律服务不支持的字符 ${JSON.stringify(match[1])}：歌词行只收汉字，标点/空白自动清洗；请改同音汉字，或改用 syllableCounts + syllables 生成后用 svs_canvas_edit 改展示歌词。`
}
