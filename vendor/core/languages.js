/**
 * Language rules shared by songs, lyrics, tools, the panel and synth providers.
 *
 * A song carries one default language (`language`, e.g. "zh", "en") and any
 * note may override it (`note.language`) — the shape DiffScope uses for a
 * clip's default language and per-note overrides. Pronunciation stays an input:
 * the caller writes one syllable per note in the language's written form, and
 * only the zh rules differ (hanzi refusal, per-character syllable splitting,
 * the placeholder lyric). A language code travels untouched to the service,
 * which owns the per-language dictionary and G2P.
 *
 * @module svs/core/languages
 */

/** Language a song or note uses when none is named. */
export const DEFAULT_LANGUAGE = 'zh'

/** Hanzi range: one character is one syllable and must not reach the service as a zh syllable. */
export const HANZI = /[\u3400-\u9fff\uf900-\ufaff]/

/** Placeholder lyric written on a note created without one, per language. */
const DEFAULT_LYRICS = { zh: '呐', en: 'la' }

/** Placeholder used for languages without a dedicated entry (Latin "la" is accepted by en-style adapters). */
const FALLBACK_LYRIC = 'la'

/** Short language code: a letter followed by letters/digits, with optional `-`/`_` subtags. */
const LANGUAGE_CODE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/

/**
 * Normalize a language code to trimmed lower case (`""` when absent).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeLanguage(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}

/**
 * Whether a language uses the zh rules. An omitted language keeps the legacy
 * zh behaviour (hanzi refusal, pinyin wording).
 * @param {unknown} language
 * @returns {boolean}
 */
export function isZhLanguage(language) {
  const code = normalizeLanguage(language)
  return code === '' || code === 'zh'
}

/**
 * Validate a language code a caller named, returning its normalized form.
 * Empty input is allowed only when `optional`.
 *
 * @param {unknown} value
 * @param {{ where?: string, optional?: boolean }} [options]
 * @returns {string} Normalized code, or `""` when optional and empty.
 * @throws {Error} On a missing required code or a value that is not a language code.
 */
export function parseLanguageCode(value, { where = 'language', optional = false } = {}) {
  const code = normalizeLanguage(value)
  if (code === '') {
    if (optional) return ''
    throw new Error(`${where} must be a language code such as "zh" or "en"`)
  }
  if (code.length > 24 || !LANGUAGE_CODE.test(code)) {
    throw new Error(`${where} ${JSON.stringify(value)} is not a language code such as "zh" or "en"`)
  }
  return code
}

/**
 * The placeholder lyric for a note created without one in `language`.
 * @param {unknown} language
 * @returns {string}
 */
export function defaultLyricFor(language) {
  const code = isZhLanguage(language) ? 'zh' : normalizeLanguage(language)
  return Object.hasOwn(DEFAULT_LYRICS, code) ? DEFAULT_LYRICS[code] : FALLBACK_LYRIC
}

/**
 * Split lyric text into one syllable per note.
 *
 * zh (and an omitted language) treats every hanzi as one syllable and keeps
 * space-separated tokens as written; other languages split on whitespace only,
 * so a word or syllable token is never broken by script.
 *
 * @param {unknown} text
 * @param {unknown} [language]
 * @returns {string[]} Syllables.
 */
export function splitSyllables(text, language = DEFAULT_LANGUAGE) {
  if (!isZhLanguage(language)) {
    return String(text ?? '').trim().split(/\s+/).filter(Boolean)
  }
  /** @type {string[]} */
  const out = []
  for (const token of String(text ?? '').split(/\s+/)) {
    if (token.length === 0) continue
    if (HANZI.test(token)) {
      for (const char of token) out.push(char)
    } else {
      out.push(token)
    }
  }
  return out
}
