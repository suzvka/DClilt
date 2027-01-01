/**
 * The synth account's quota and usage, projected for a model and a human.
 *
 * `svs usage` and (through the CLI) the `svs` tool read this. Keeping the
 * projection here means the CLI text view and its `--json` view can never
 * disagree on a field.
 *
 * @module svs/core/usage
 */

import { connectionOf } from './providers.js'

/**
 * Ask the active provider for its usage and project the answer.
 * @param {import('./service.js').SvsService} service
 * @param {() => object} readConfig
 * @param {AbortSignal} [signal]
 * @returns {Promise<object>}
 */
export async function readUsage(service, readConfig, signal) {
  const provider = service.resolveSynth(readConfig().synthProvider)
  if (typeof provider.usage !== 'function') {
    throw new Error(`合成服务 ${provider.id} 不提供配额查询；只有实现了 usage 的 provider（目前是 DCsynth）能回答剩余额度`)
  }
  return projectUsage(provider.id, await provider.usage(signal))
}

/**
 * Probe one stored DCSVS connection for the standard quota endpoint
 * (`GET /v1/usage`), projecting the answer the panel meter shows.
 *
 * The endpoint is optional in the protocol, so "does this server have it" is
 * answered by asking it:
 *
 * - `{ supported: false }` — the server answered 404/405/501, gave a
 *   non-standard payload, or there was nothing to ask with (unknown connection,
 *   no token/base URL); the panel hides the meter in this case.
 * - `{ supported: true, error }` — the endpoint exists but refused or failed
 *   (bad token, 4xx/5xx, timeout, unreachable); the panel shows the meter with
 *   that failure.
 * - `{ supported: true, usage }` — the projected quota and usage.
 *
 * @param {import('./service.js').SvsService} service
 * @param {() => object} readConfig
 * @param {string} [providerId] Stored connection id; omitted asks the active one.
 * @returns {Promise<{ supported: boolean, usage?: object, error?: string }>}
 */
export async function probeConnectionUsage(service, readConfig, providerId) {
  const config = readConfig()
  const providers = Array.isArray(config.providers) ? config.providers : []
  if (typeof providerId === 'string' && providerId !== '' && !providers.some((entry) => entry.id === providerId)) {
    return { supported: false }
  }
  let provider
  try {
    // Stored connections all speak DCSVS, whose synth is 'dcsynth'. Probing must
    // not follow config.synthProvider: that may name another synth used for
    // singing while the settings page still lists the DCSVS connections.
    provider = service.resolveSynth('dcsynth')
  } catch {
    return { supported: false }
  }
  if (typeof provider.usage !== 'function') return { supported: false }
  const connection = connectionOf(config, providerId)
  if (connection.protocol !== 'dcsvs') return { supported: false }
  try {
    const payload = await provider.usage(undefined, { providerId: connection.id })
    return { supported: true, usage: projectUsage(connection.id, payload) }
  } catch (error) {
    if (error?.usageEndpoint === true) {
      return { supported: true, error: error instanceof Error ? error.message : String(error) }
    }
    // Unsupported, unconfigured or unknown connection: nothing proves the endpoint exists.
    return { supported: false }
  }
}

/**
 * Keep the facts a caller acts on; drop account ids and service internals.
 * @param {string} providerId
 * @param {any} payload What the provider's `usage()` returned.
 * @returns {object}
 */
export function projectUsage(providerId, payload) {
  const quota = payload?.quota ?? {}
  const stats = payload?.usage ?? {}
  const period = payload?.period ?? {}
  const result = {
    provider: providerId,
    unit: typeof quota.unit === 'string' && quota.unit !== '' ? quota.unit : 'credit',
    unlimited: quota.unlimited === true,
    usedCredits: count(quota.usedCredits),
    calls: Math.round(count(stats.calls)),
    ok: Math.round(count(stats.ok)),
    failed: Math.round(count(stats.failed)),
    audioSeconds: secondsOf(stats.audioMs),
    gpuSeconds: secondsOf(stats.gpuMs),
  }
  if (typeof payload?.plan?.name === 'string' && payload.plan.name !== '') result.plan = payload.plan.name
  if (!result.unlimited) {
    if (typeof quota.window === 'string') result.window = quota.window
    if (Number.isFinite(quota.credits)) result.credits = quota.credits
    if (Number.isFinite(quota.remainingCredits)) result.remainingCredits = quota.remainingCredits
    if (Number.isInteger(quota.resetHour)) result.resetHour = quota.resetHour
    if (Number.isInteger(quota.resetUtcOffsetMinutes)) result.resetUtcOffsetMinutes = quota.resetUtcOffsetMinutes
  }
  // 兑换码授予的额外额度（独立余额，与套餐窗口额度叠加）
  if (Number.isFinite(quota.grantCredits)) result.grantCredits = quota.grantCredits
  if (typeof quota.grantExpiresAt === 'string' && quota.grantExpiresAt !== '') result.grantExpiresAt = quota.grantExpiresAt
  if (typeof period.start === 'string') result.periodStart = period.start
  if (typeof period.end === 'string') result.periodEnd = period.end
  return result
}

/**
 * One screen a person and a model can both read.
 * @param {any} value
 * @returns {string}
 */
export function renderUsage(value) {
  const heading = [value.provider, value.plan].filter(Boolean).join(' · ')
  const limit = value.unlimited
    ? 'quota: unlimited'
    : `quota: ${value.window ?? 'period'} ${amount(value.credits)} ${value.unit}`
      + (value.resetHour === undefined ? '' : `, resets ${clock(value.resetHour, value.resetUtcOffsetMinutes)}`)
  const remaining = value.unlimited ? 'remaining: unlimited' : `remaining: ${amount(value.remainingCredits)} ${value.unit}`
  const grant = typeof value.grantCredits === 'number' && value.grantCredits > 0
    ? ` · grant: ${amount(value.grantCredits)} ${value.unit} (${value.grantExpiresAt === undefined ? 'never expires' : `expires ${value.grantExpiresAt}`})`
    : ''
  const window = value.periodStart === undefined ? [] : [`window: ${value.periodStart}${value.periodEnd === undefined ? '' : ` → ${value.periodEnd}`}`]
  return [
    heading,
    limit,
    `used: ${amount(value.usedCredits)} ${value.unit} · ${remaining}${grant}`,
    ...window,
    `this window: ${value.calls} call${value.calls === 1 ? '' : 's'} (${value.ok} ok, ${value.failed} failed) · ${minutes(value.audioSeconds)} audio · ${minutes(value.gpuSeconds)} gpu`,
  ].join('\n')
}

/** @param {unknown} value @returns {number} */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** @param {unknown} ms @returns {number} Seconds, to one decimal. */
function secondsOf(ms) {
  return Math.round(count(ms) / 100) / 10
}

/** @param {unknown} value @returns {string} A quantity with at most two decimals. */
function amount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0'
  return String(Math.round(value * 100) / 100).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** @param {any} seconds @returns {string} */
function minutes(seconds) {
  const value = count(seconds)
  return value >= 60 ? `${Math.round(value / 6) / 10} min` : `${value}s`
}

/**
 * A daily reset hour in its own zone, e.g. "04:00 UTC+08:00".
 * @param {number} hour
 * @param {number | undefined} offsetMinutes
 * @returns {string}
 */
function clock(hour, offsetMinutes) {
  const offset = Number.isInteger(offsetMinutes) ? offsetMinutes : 0
  const sign = offset < 0 ? '-' : '+'
  const abs = Math.abs(offset)
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
  return `${String(hour).padStart(2, '0')}:00 UTC${zone}`
}
