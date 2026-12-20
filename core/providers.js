/**
 * Service provider connections — the DCSVS protocol endpoints a deployment
 * can sing through.
 *
 * A *provider* is one connection: a base URL, a protocol (currently only the
 * DCSVS protocol), a stored bearer token and the voicebank selection. The
 * built-in DCsynth entry is always present and its base URL is the official
 * address; custom providers are appended alongside it.
 *
 * @module svs/core/providers
 */

import { randomBytes } from 'node:crypto'

export const DCSVS_PROTOCOL = 'dcsvs'
export const DCSVS_PROTOCOL_LABEL = 'DCSVS协议'
export const BUILTIN_PROVIDER_ID = 'dcsynth'
export const BUILTIN_PROVIDER_NAME = 'DCsynth'
export const DEFAULT_DCSYNTH_BASE_URL = 'https://dcsynth.coze.site'
export const DEFAULT_ENGINE = 'diffsinger'

const ID_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/

/** Generate a fresh id for a custom provider entry. */
export function newProviderId() {
  return `pv_${randomBytes(4).toString('hex')}`
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Build the built-in DCsynth provider entry, optionally overriding fields
 * (for migration from a legacy single-provider config). The identity fields
 * (id, builtin, name, protocol) are always forced.
 */
export function builtinProvider(overrides = {}) {
  const base = {
    id: BUILTIN_PROVIDER_ID, builtin: true, name: BUILTIN_PROVIDER_NAME,
    protocol: DCSVS_PROTOCOL, baseUrl: DEFAULT_DCSYNTH_BASE_URL,
    token: '', singer: '', engine: DEFAULT_ENGINE, speaker: '',
  }
  const merged = { ...base, ...overrides }
  merged.id = BUILTIN_PROVIDER_ID
  merged.builtin = true
  merged.name = BUILTIN_PROVIDER_NAME
  merged.protocol = DCSVS_PROTOCOL
  return merged
}

/**
 * Sanitize one stored provider entry. Returns `null` when the id is invalid.
 */
function sanitizeProvider(item) {
  if (item === null || typeof item !== 'object') return null
  const rawId = typeof item.id === 'string' ? item.id.trim() : ''
  const builtin = rawId === BUILTIN_PROVIDER_ID
  if (!builtin && !ID_PATTERN.test(rawId)) return null
  const baseUrl = text(item.baseUrl)
  return {
    id: builtin ? BUILTIN_PROVIDER_ID : rawId,
    builtin,
    name: builtin ? BUILTIN_PROVIDER_NAME : (text(item.name) || '自定义服务商'),
    protocol: DCSVS_PROTOCOL,
    baseUrl: builtin ? (baseUrl || DEFAULT_DCSYNTH_BASE_URL) : baseUrl,
    token: typeof item.token === 'string' ? item.token : '',
    singer: text(item.singer),
    engine: text(item.engine) || DEFAULT_ENGINE,
    speaker: text(item.speaker),
  }
}

/**
 * Bring a raw config object into the canonical shape: a `providers` list with
 * the built-in entry always first, an `activeProvider` that points at one of
 * them, and the legacy single-provider keys dropped.
 *
 * @param {object} raw
 * @returns {object}
 */
export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const legacy = {
    baseUrl: text(source.dcsynthBaseUrl),
    token: typeof source.dcsynthToken === 'string' ? source.dcsynthToken : '',
    singer: text(source.dcsynthSinger),
    engine: text(source.dcsynthEngine),
    speaker: text(source.dcsynthSpeaker),
  }

  let providers
  if (Array.isArray(source.providers)) {
    providers = []
    const seen = new Set()
    for (const item of source.providers) {
      const entry = sanitizeProvider(item)
      if (entry === null || seen.has(entry.id)) continue
      seen.add(entry.id)
      providers.push(entry)
    }
    if (!seen.has(BUILTIN_PROVIDER_ID)) {
      providers.unshift(builtinProvider({
        baseUrl: legacy.baseUrl || DEFAULT_DCSYNTH_BASE_URL,
        token: legacy.token, singer: legacy.singer,
        engine: legacy.engine || DEFAULT_ENGINE, speaker: legacy.speaker,
      }))
    }
  } else {
    providers = [builtinProvider({
      baseUrl: legacy.baseUrl || DEFAULT_DCSYNTH_BASE_URL,
      token: legacy.token, singer: legacy.singer,
      engine: legacy.engine || DEFAULT_ENGINE, speaker: legacy.speaker,
    })]
  }
  providers.sort((a, b) => Number(b.id === BUILTIN_PROVIDER_ID) - Number(a.id === BUILTIN_PROVIDER_ID))

  const ids = new Set(providers.map((p) => p.id))
  const activeProvider = typeof source.activeProvider === 'string' && ids.has(source.activeProvider)
    ? source.activeProvider
    : BUILTIN_PROVIDER_ID

  const next = { ...source }
  delete next.dcsynthBaseUrl
  delete next.dcsynthToken
  delete next.dcsynthSinger
  delete next.dcsynthEngine
  delete next.dcsynthSpeaker
  next.providers = providers
  next.activeProvider = activeProvider
  return next
}

function toConnection(entry) {
  return {
    id: entry.id,
    name: entry.name || BUILTIN_PROVIDER_NAME,
    protocol: entry.protocol || DCSVS_PROTOCOL,
    baseUrl: text(entry.baseUrl),
    token: typeof entry.token === 'string' ? entry.token : '',
    singer: text(entry.singer),
    engine: text(entry.engine) || DEFAULT_ENGINE,
    speaker: text(entry.speaker),
  }
}

/**
 * Resolve the active provider connection. When no `providers` array is present
 * (old tests and direct callers), fall back to the legacy top-level keys.
 *
 * @param {object} config
 * @returns {{ id: string, name: string, protocol: string, baseUrl: string, token: string, singer: string, engine: string, speaker: string }}
 */
export function activeConnection(config) {
  const providers = Array.isArray(config?.providers) ? config.providers : null
  if (providers !== null && providers.length > 0) {
    const entry = providers.find((p) => p.id === config.activeProvider)
      ?? providers.find((p) => p.id === BUILTIN_PROVIDER_ID)
      ?? providers[0]
    return toConnection(entry)
  }
  return {
    id: BUILTIN_PROVIDER_ID, name: BUILTIN_PROVIDER_NAME, protocol: DCSVS_PROTOCOL,
    baseUrl: text(config?.dcsynthBaseUrl) || DEFAULT_DCSYNTH_BASE_URL,
    token: typeof config?.dcsynthToken === 'string' ? config.dcsynthToken : '',
    singer: text(config?.dcsynthSinger),
    engine: text(config?.dcsynthEngine) || DEFAULT_ENGINE,
    speaker: text(config?.dcsynthSpeaker),
  }
}

/**
 * Resolve a connection by id (for voicebank refreshes on a non-active
 * provider), falling back to the active one.
 */
export function connectionOf(config, providerId) {
  const providers = Array.isArray(config?.providers) ? config.providers : null
  if (providers !== null && providers.length > 0) {
    const id = typeof providerId === 'string' && providerId !== '' ? providerId : config.activeProvider
    const entry = providers.find((p) => p.id === id)
      ?? providers.find((p) => p.id === BUILTIN_PROVIDER_ID)
      ?? providers[0]
    return toConnection(entry)
  }
  return activeConnection(config)
}
