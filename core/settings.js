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

const STRING_KEYS = [
  'synthProvider', 'synthUrl', 'synthKeyEnv', 'defaultVoice',
  'dcsynthBaseUrl', 'dcsynthSinger', 'dcsynthEngine', 'dcsynthSpeaker',
]
const NUMBER_KEYS = ['phraseGapBeats', 'maxMidiBytes', 'timeoutMs', 'singWaitMs']
/** Whole numbers with a range; 0 is meaningful for the retry count. */
const COUNT_KEYS = {
  synthConcurrency: { min: 1, max: 16 },
  synthRetries: { min: 0, max: 5 },
}
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** Never send the stored credential back to a browser client. */
export function publicConfig(config = readConfig()) {
  const { dcsynthToken, ...safe } = config
  return { ...safe, dcsynthTokenConfigured: typeof dcsynthToken === 'string' && dcsynthToken !== '' }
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
  if (typeof body.dcsynthToken === 'string' && body.dcsynthToken.trim() !== '') patch.dcsynthToken = body.dcsynthToken.trim()
  if (body.clearDcsynthToken === true) patch.dcsynthToken = ''
  if (typeof body.enableMockSynth === 'boolean') patch.enableMockSynth = body.enableMockSynth

  if (patch.synthUrl !== undefined && patch.synthUrl !== '') assertEndpoint('synthUrl', patch.synthUrl)
  if (patch.dcsynthBaseUrl !== undefined && patch.dcsynthBaseUrl !== '') assertEndpoint('dcsynthBaseUrl', patch.dcsynthBaseUrl)

  return publicConfig(writeConfig(patch))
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
