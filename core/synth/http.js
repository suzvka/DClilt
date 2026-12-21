/**
 * Reference HTTP synth provider.
 *
 * This is a **placeholder for the real SVS protocol**: it implements the
 * provider contract over an ordinary JSON POST so the whole pipeline can be
 * exercised before the service protocol is decided. When the real protocol is
 * known, write another provider (or replace this file) and register it under its
 * own id — nothing else in the plugin needs to change.
 *
 * Wire shape (documented, not mandated):
 *
 * ```
 * POST <synthUrl>
 * Authorization: Bearer <value of synthKeyEnv>
 * { notes: [{ pitch, midi, start, dur, syllable }], lyrics, bpm, meter, voice? }
 * 200 { url } | { audioBase64, format? } | <audio bytes>
 * ```
 *
 * `notes[].syllable` is one syllable supplied by the caller (toneless pinyin
 * for the default zh; other languages follow the voicebank) and `lyrics` is
 * the same sequence, space-separated: this provider must not assume the
 * service will convert characters to phonemes.
 *
 * @module svs/core/synth/http
 */

/**
 * @typedef {import('../contracts.js').SynthProvider} SynthProvider
 */

/**
 * Build the reference provider over a config reader.
 *
 * @param {() => { synthUrl: string, synthKeyEnv: string, timeoutMs?: number }} readConfig Read on every call, so settings changes apply without a restart.
 * @returns {SynthProvider}
 */
function endpointOf(config) {
  if (config.synthUrl === '') throw new Error('the HTTP synth provider has no endpoint yet; paste one in the SVS settings page')
  let url
  try {
    url = new URL(config.synthUrl)
  } catch {
    throw new Error(`the configured synth URL ${JSON.stringify(config.synthUrl)} is not a valid URL`)
  }
  if (url.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname)) {
    throw new Error('the synth URL must use https (plain http is allowed only for loopback)')
  }
  return url
}

export function createHttpSynth(readConfig) {
  return {
    id: 'http',
    label: 'HTTP endpoint (reference shape)',

    capabilities() {
      const config = readConfig()
      return {
        acceptsLyrics: true,
        notes: config.synthUrl === '' ? 'not configured yet' : `POST ${safeHost(config.synthUrl)}`,
      }
    },

    validate() {
      endpointOf(readConfig())
    },

    async synthesize(request, signal) {
      const config = readConfig()
      const url = endpointOf(config)

      const token = process.env[config.synthKeyEnv] ?? ''
      const timeout = AbortSignal.timeout(config.timeoutMs ?? 120_000)
      let response
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token === '' ? {} : { authorization: `Bearer ${token}` }),
          },
          body: JSON.stringify(request),
          signal: AbortSignal.any([signal, timeout]),
        })
      } catch (error) {
        if (signal.aborted) throw error
        if (timeout.aborted) throw new Error('the synth service did not answer before the configured timeout')
        throw new Error(`the synth request failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 400)
        const hint = response.status === 401 || response.status === 403 ? ` Check that ${config.synthKeyEnv} holds a valid key.` : ''
        throw new Error(`the synth service answered ${response.status}.${hint}${detail === '' ? '' : ` ${detail}`}`)
      }

      const type = response.headers.get('content-type') ?? ''
      if (type.includes('application/json')) {
        const body = await response.json()
        if (typeof body?.url === 'string' && body.url !== '') {
          return { url: body.url, ...(typeof body.seconds === 'number' ? { seconds: body.seconds } : {}) }
        }
        if (typeof body?.audioBase64 === 'string' && body.audioBase64 !== '') {
          const bytes = Buffer.from(body.audioBase64, 'base64')
          if (bytes.byteLength === 0) throw new Error('the synth service returned empty audio')
          return {
            bytes: new Uint8Array(bytes),
            format: typeof body.format === 'string' ? body.format : 'mp3',
            ...(typeof body.seconds === 'number' ? { seconds: body.seconds } : {}),
          }
        }
        throw new Error('the synth service answered JSON with neither "url" nor "audioBase64"')
      }

      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.byteLength === 0) throw new Error('the synth service returned an empty body')
      return { bytes, format: formatOf(type) }
    },
  }
}

/**
 * @param {string} value
 * @returns {string} Host name for display, never the full secret URL.
 */
function safeHost(value) {
  try {
    return new URL(value).host
  } catch {
    return 'invalid URL'
  }
}

/**
 * @param {string} contentType
 * @returns {string} File extension.
 */
function formatOf(contentType) {
  if (contentType.includes('wav')) return 'wav'
  if (contentType.includes('ogg')) return 'ogg'
  if (contentType.includes('flac')) return 'flac'
  return 'mp3'
}