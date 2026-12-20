/**
 * Settings and credentials — stored by the core, rendered by a base.
 *
 * This module only reads, validates and writes the config file. It never
 * writes a response: a bad value throws a coded error, and the HTTP route, the
 * CLI or a settings panel decides how to present it. `publicConfig` is the one
 * shape callers may hand to a browser or a chat: it reports whether a
 * credential exists, never the credential itself.
 *
 * @module svs/core/settings
 */

import { readConfig, writeConfig } from './library.js'
import { ERROR_CODES, svsError } from './errors.js'
import {
  BUILTIN_PROVIDER_ID, BUILTIN_PROVIDER_NAME, DCSVS_PROTOCOL, DEFAULT_DCSYNTH_BASE_URL,
  DEFAULT_ENGINE, builtinProvider, newProviderId,
} from './providers.js'

const STRING_KEYS = [
  'synthProvider', 'synthUrl', 'synthKeyEnv', 'defaultVoice',
]
const NUMBER_KEYS = ['phraseGapBeats', 'maxMidiBytes', 'timeoutMs', 'singWaitMs', 'mediaCacheLimitMB']
/** Whole numbers with a range; 0 is meaningful for the retry count. */
const COUNT_KEYS = {
  synthConcurrency: { min: 1, max: 16 },
  synthRetries: { min: 0, max: 5 },
}
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Never send the stored credential back to a browser client. */
export function publicConfig(config = readConfig()) {
  const providers = Array.isArray(config.providers)
    ? config.providers.map(({ token, ...safe }) => ({
      ...safe,
      tokenConfigured: typeof token === 'string' && token !== '',
    }))
    : []
  const builtin = providers.find((p) => p.id === BUILTIN_PROVIDER_ID)
  const { dcsynthToken, dcsynthBaseUrl, dcsynthSinger, dcsynthEngine, dcsynthSpeaker, ...safe } = config
  return {
    ...safe,
    providers,
    dcsynthTokenConfigured: builtin?.tokenConfigured === true,
  }
}

/**
 * Validate one settings patch and store it.
 *
 * @param {object} body A partial config; unknown fields are ignored.
 * @returns {object} The public config after the write.
 * @throws {Error & { code: string }} `invalid` with an actionable message.
 */
export function saveSettings(body) {
  if (body === null || typeof body !== 'object') {
    throw svsError(ERROR_CODES.INVALID, 'settings must be a JSON object')
  }
  const current = readConfig()
  const patch = {}

  for (const key of STRING_KEYS) {
    if (typeof body[key] === 'string') patch[key] = body[key].trim()
  }
  for (const key of NUMBER_KEYS) {
    if (body[key] !== undefined) {
      const value = Number(body[key])
      if (!Number.isFinite(value) || value <= 0) {
        throw svsError(ERROR_CODES.INVALID, `${key} must be a positive number`)
      }
      patch[key] = value
    }
  }
  for (const [key, range] of Object.entries(COUNT_KEYS)) {
    if (body[key] !== undefined) {
      const value = Number(body[key])
      if (!Number.isInteger(value) || value < range.min || value > range.max) {
        throw svsError(ERROR_CODES.INVALID, `${key} must be a whole number between ${range.min} and ${range.max}`)
      }
      patch[key] = value
    }
  }
  if (typeof body.enableMockSynth === 'boolean') patch.enableMockSynth = body.enableMockSynth

  if (patch.synthUrl !== undefined && patch.synthUrl !== '') assertEndpoint('synthUrl', patch.synthUrl)

  // --- Provider list -------------------------------------------------------
  const currentById = new Map(current.providers.map((p) => [p.id, p]))
  let nextProviders = current.providers.map((p) => ({ ...p }))
  let nextActiveProvider = current.activeProvider

  if (body.providers !== undefined) {
    if (!Array.isArray(body.providers)) {
      throw svsError(ERROR_CODES.INVALID, 'providers must be an array')
    }
    const seen = new Set()
    const built = []
    for (const raw of body.providers) {
      if (raw === null || typeof raw !== 'object') {
        throw svsError(ERROR_CODES.INVALID, 'each provider must be an object')
      }
      const isBuiltin = raw.id === BUILTIN_PROVIDER_ID
      let id
      if (isBuiltin) {
        id = BUILTIN_PROVIDER_ID
      } else if (typeof raw.id === 'string' && PROVIDER_ID_PATTERN.test(raw.id)) {
        id = raw.id
      } else if (raw.id === undefined || raw.id === '' || raw.id === null) {
        id = newProviderId()
      } else {
        throw svsError(ERROR_CODES.INVALID, `provider id ${JSON.stringify(raw.id)} is not valid`)
      }
      if (seen.has(id)) {
        throw svsError(ERROR_CODES.INVALID, `provider id ${JSON.stringify(id)} appears more than once`)
      }
      seen.add(id)
      const existing = currentById.get(id) ?? (isBuiltin ? builtinProvider() : null)

      let baseUrl
      let name
      if (isBuiltin) {
        baseUrl = existing?.baseUrl || DEFAULT_DCSYNTH_BASE_URL
        name = BUILTIN_PROVIDER_NAME
      } else {
        baseUrl = typeof raw.baseUrl === 'string' ? raw.baseUrl.trim() : (existing?.baseUrl ?? '')
        if (baseUrl !== '') assertEndpoint('baseUrl', baseUrl)
        name = typeof raw.name === 'string' && raw.name.trim() !== ''
          ? raw.name.trim()
          : (existing?.name || deriveProviderName(baseUrl))
      }
      const protocol = raw.protocol === undefined || raw.protocol === DCSVS_PROTOCOL
        ? DCSVS_PROTOCOL
        : (() => { throw svsError(ERROR_CODES.INVALID, `protocol ${JSON.stringify(raw.protocol)} is not supported; only "${DCSVS_PROTOCOL}" is available`) })()

      let token = existing?.token ?? ''
      if (typeof raw.token === 'string' && raw.token.trim() !== '') token = raw.token.trim()
      if (raw.clearToken === true) token = ''

      const singer = typeof raw.singer === 'string' ? raw.singer.trim() : (existing?.singer ?? '')
      const engine = typeof raw.engine === 'string' && raw.engine.trim() !== '' ? raw.engine.trim() : (existing?.engine ?? DEFAULT_ENGINE)
      const speaker = typeof raw.speaker === 'string' ? raw.speaker.trim() : (existing?.speaker ?? '')

      built.push({ id, builtin: isBuiltin, name, protocol, baseUrl, token, singer, engine, speaker })
    }
    if (!seen.has(BUILTIN_PROVIDER_ID)) {
      const fallback = currentById.get(BUILTIN_PROVIDER_ID) ?? builtinProvider()
      built.unshift({ ...fallback })
    }
    built.sort((a, b) => Number(b.id === BUILTIN_PROVIDER_ID) - Number(a.id === BUILTIN_PROVIDER_ID))
    nextProviders = built
  }

  // --- Legacy top-level aliases (CLI + AstrBot backward compat) -----------
  const builtinIndex = nextProviders.findIndex((p) => p.id === BUILTIN_PROVIDER_ID)
  if (builtinIndex >= 0) {
    const builtin = nextProviders[builtinIndex]
    if (typeof body.dcsynthToken === 'string' && body.dcsynthToken.trim() !== '') {
      builtin.token = body.dcsynthToken.trim()
    }
    if (body.clearDcsynthToken === true) builtin.token = ''
    if (typeof body.dcsynthSinger === 'string') builtin.singer = body.dcsynthSinger.trim()
    if (typeof body.dcsynthEngine === 'string' && body.dcsynthEngine.trim() !== '') builtin.engine = body.dcsynthEngine.trim()
    if (typeof body.dcsynthSpeaker === 'string') builtin.speaker = body.dcsynthSpeaker.trim()
  }

  if (typeof body.activeProvider === 'string') {
    const ids = new Set(nextProviders.map((p) => p.id))
    if (!ids.has(body.activeProvider)) {
      throw svsError(ERROR_CODES.INVALID, `activeProvider ${JSON.stringify(body.activeProvider)} is not in the provider list`)
    }
    nextActiveProvider = body.activeProvider
  }

  patch.providers = nextProviders
  patch.activeProvider = nextActiveProvider

  return publicConfig(writeConfig(patch))
}

function deriveProviderName(baseUrl) {
  if (!baseUrl) return '自定义服务商'
  try {
    return new URL(baseUrl).host || '自定义服务商'
  } catch {
    return '自定义服务商'
  }
}

/**
 * An endpoint must be https, or http only when it stays on this machine.
 * @param {string} key
 * @param {string} value
 * @throws {Error & { code: string }}
 */
function assertEndpoint(key, value) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw svsError(ERROR_CODES.INVALID, `${key} must be an http(s) URL`)
  }
  if (url.protocol === 'https:') return
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return
  throw svsError(ERROR_CODES.INVALID, `${key} must use https:// (http:// is allowed only for loopback)`)
}
