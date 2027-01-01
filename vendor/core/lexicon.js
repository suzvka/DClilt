/**
 * Voicebank pronunciation lexicon for the piano workbench.
 *
 * Fetches `GET /v1/voicebanks/{singer}/lexicon/{lang}` from the active DCsynth
 * connection, compacts the grapheme → phoneme table to what the editor needs
 * (single-syllable entries) plus the full unique token vocabulary, and caches
 * the result on disk below `<svsHome>/lexicon/` so every editor open does not
 * re-download megabytes from the service.
 *
 * The browser consumes it through the `lexicon` op (svs-api / HTTP / AstrBot).
 *
 * @module svs/core/lexicon
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ERROR_CODES, svsError } from './errors.js'
import { normalizeLanguage } from './languages.js'
import { readConfig, svsHome } from './library.js'
import { activeConnection } from './providers.js'
import { writeTextAtomic } from './score-files.js'
import { isBarePhonemeToken, normalizePinyin, restTokenOf } from './phonemes.js'

/** Directory below `svsHome()` holding cached voicebank lexicons. */
export const LEXICON_DIR = 'lexicon'

/** Download deadline for one lexicon (the en table is ~16 MB). */
const LEXICON_TIMEOUT_MS = 90_000

/** ARPAbet vowel phoneme names (after the `lang/` prefix), for en compaction. */
const EN_VOWELS = new Set([
  'aa', 'ae', 'ah', 'ao', 'aw', 'ay', 'eh', 'er', 'ey', 'ih', 'iy', 'ow', 'oy', 'uh', 'uw',
])

const ZH_KEY_RE = /^[a-z]+$/
const EN_KEY_RE = /^[a-z']+$/

function invalid(message) {
  return svsError(ERROR_CODES.INVALID, message)
}

function upstream(message) {
  return svsError(ERROR_CODES.UPSTREAM, message)
}

function normalizeBaseUrl(value) {
  return String(value ?? '').trim().replace(/\/+$/, '')
}

/** Unique phoneme token vocabulary of a raw lexicon table (sorted). */
export function lexiconTokens(rawTable) {
  const tokens = new Set()
  for (const value of Object.values(rawTable)) {
    if (!Array.isArray(value)) continue
    for (const token of value) {
      if (typeof token === 'string' && token.trim() !== '') tokens.add(token)
    }
  }
  return [...tokens].sort()
}

/**
 * Keep only what a per-note editor lookup needs. Voicebank lexicons may store
 * either `lang/`-prefixed tokens or bare phoneme tokens (e.g. qixuan returns
 * `['ch', 'uang']` without a `zh/` prefix); both are kept verbatim:
 * - zh: bare pinyin syllable keys (`^[a-z]+$`) with zh or bare phoneme tokens;
 * - en: single-vowel word keys (`^[a-z']+$`) whose phonemes are en or bare
 *   (multi-syllable words cannot live on one note anyway);
 * - other languages: entries whose phonemes carry `${lang}/` or are bare.
 */
export function compactLexicon(rawTable, language) {
  const lang = normalizeLanguage(language) || 'zh'
  const prefix = `${lang}/`
  const acceptable = (token) => token.startsWith(prefix) || isBarePhonemeToken(token)
  const table = {}
  for (const [rawKey, value] of Object.entries(rawTable)) {
    if (typeof rawKey !== 'string' || !Array.isArray(value) || value.length === 0) continue
    if (!value.every((token) => typeof token === 'string' && token.trim() !== '')) continue
    const key = rawKey.trim().toLowerCase()
    if (key === '') continue
    if (lang === 'zh') {
      if (!ZH_KEY_RE.test(key) || key.length > 7) continue
      if (!value.every(acceptable)) continue
      table[key] = value
    } else if (lang === 'en') {
      if (!EN_KEY_RE.test(key) || key.length > 24) continue
      if (!value.every(acceptable)) continue
      const vowels = value.filter((token) => EN_VOWELS.has(token.slice(token.indexOf('/') + 1).toLowerCase().replace(/[0-9]+$/, ''))).length
      if (vowels !== 1) continue
      table[key] = value
    } else {
      if (/\s/.test(key) || key.length > 32) continue
      if (!value.every(acceptable)) continue
      table[key] = value
    }
  }
  return table
}

/** Disk path of one cached lexicon (keyed by base URL + singer + language). */
export function lexiconCachePath(baseUrl, singer, language) {
  const hash = createHash('sha256')
    .update(`${normalizeBaseUrl(baseUrl)}|${singer}|${language}`)
    .digest('hex')
    .slice(0, 32)
  return join(svsHome(), LEXICON_DIR, `${hash}.json`)
}

function cachedLexicon(path, base, singer, language) {
  if (!existsSync(path)) return null
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    if (stored === null || typeof stored !== 'object' || stored.version !== 1) return null
    if (stored.baseUrl !== base || stored.singer !== singer || stored.language !== language) return null
    if (stored.table === null || typeof stored.table !== 'object' || Array.isArray(stored.table)) return null
    if (!Array.isArray(stored.tokens)) return null
    return {
      singer,
      language,
      entries: Object.keys(stored.table).length,
      table: stored.table,
      tokens: stored.tokens,
    }
  } catch {
    return null
  }
}

/**
 * Load the compact editor lexicon for `language` from the active connection.
 * Served from the disk cache when present unless `force` is true.
 *
 * @param {{ language?: string, force?: boolean }} [options]
 * @returns {Promise<{ singer: string, language: string, entries: number, table: Record<string, string[]>, tokens: string[] }>}
 */
export async function editorLexicon({ language, force = false } = {}) {
  const lang = normalizeLanguage(language) || 'zh'
  const config = readConfig()
  const connection = activeConnection(config)
  const base = normalizeBaseUrl(connection.baseUrl)
  if (base === '') throw invalid(`请先在「合成服务设置」填写服务商「${connection.name}」的 API 基础地址。`)
  let root
  try { root = new URL(base) } catch { throw invalid(`${connection.name} API 地址不是有效 URL。`) }
  if (root.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(root.hostname)) {
    throw invalid(`${connection.name} API 必须使用 HTTPS（本机回环地址除外）。`)
  }
  const singer = connection.singer
  if (singer === '') throw invalid('请先在「合成服务设置」选择声库后再加载词典。')
  const token = connection.token || process.env[config.synthKeyEnv || 'DCSYNTH_API_TOKEN'] || ''
  if (token === '') throw invalid(`请先在「合成服务设置」填写服务商「${connection.name}」的 API Token。`)

  const path = lexiconCachePath(base, singer, lang)
  if (!force) {
    const hit = cachedLexicon(path, base, singer, lang)
    if (hit !== null) return hit
  }

  const endpoint = `${base}/v1/voicebanks/${encodeURIComponent(singer)}/lexicon/${encodeURIComponent(lang)}`
  let response
  try {
    response = await fetch(endpoint, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(config.timeoutMs && config.timeoutMs > 0 ? Math.min(LEXICON_TIMEOUT_MS, Math.max(30_000, config.timeoutMs)) : LEXICON_TIMEOUT_MS),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') {
      throw upstream(`DCsynth 词典下载超时（${lang}）；请稍后重试。`)
    }
    throw upstream(`DCsynth 词典请求失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw upstream(`DCsynth 词典请求被拒绝（HTTP ${response.status}）：Token 无效或已过期。`)
    }
    if (response.status === 404) {
      throw upstream(`该声库没有 ${lang} 词典（HTTP 404）。`)
    }
    throw upstream(`DCsynth 词典返回 HTTP ${response.status}`)
  }
  let body
  try {
    body = await response.json()
  } catch {
    throw upstream('DCsynth 词典响应不是有效 JSON。')
  }
  const rawTable = body !== null && typeof body === 'object' ? body.table : null
  if (rawTable === null || typeof rawTable !== 'object' || Array.isArray(rawTable)) {
    throw upstream('DCsynth 词典响应缺少 table 字段。')
  }
  const table = compactLexicon(rawTable, lang)
  const tokens = lexiconTokens(rawTable)
  const entries = Object.keys(table).length
  if (entries === 0) throw upstream(`该声库的 ${lang} 词典没有可用于逐音符编辑的条目。`)
  const payload = {
    version: 1,
    baseUrl: base,
    singer,
    language: lang,
    fetchedAt: new Date().toISOString(),
    entries,
    table,
    tokens,
  }
  try {
    writeTextAtomic(path, JSON.stringify(payload))
  } catch {
    // Cache I/O failure must not fail loading the lexicon.
  }
  return { singer, language: lang, entries, table, tokens }
}

/**
 * Map one explicit singing syllable (pinyin for zh, syllable string for other
 * languages, or SP/AP) to voicebank `lang/…` phoneme tokens using the compact
 * lexicon table. Returns `null` on miss so callers can fall back to pinyin.
 *
 * @param {Record<string, string[]>} table compact lexicon table
 * @param {string} syllable
 * @param {string} [language]
 * @returns {string[] | null}
 */
export function syllablePhonemeTokens(table, syllable, language = 'zh') {
  if (table === null || typeof table !== 'object') return null
  const raw = String(syllable ?? '').trim()
  if (raw === '' || raw === '-') return null
  const rest = restTokenOf(raw)
  if (rest !== null) return [rest]
  const lang = normalizeLanguage(language) || 'zh'
  if (lang === 'zh') {
    const key = normalizePinyin(raw)
    if (!key) return null
    for (const variant of new Set([key, key.replace(/v/g, 'ü')])) {
      const tokens = table[variant]
      if (Array.isArray(tokens) && tokens.length > 0) return [...tokens]
    }
    return null
  }
  const tokens = table[raw.toLowerCase()]
  return Array.isArray(tokens) && tokens.length > 0 ? [...tokens] : null
}
