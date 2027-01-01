/**
 * Pure pronunciation and phoneme lookup helpers shared by the Node voicebank
 * lexicon (`core/lexicon.js`) and the browser piano-workbench resolver
 * (`web/editor-src/lexicon.js`).
 *
 * Lives in `core/` (not `web/`) so hosts that vendor only `core/` — such as the
 * AstrBot plugin's `vendor/core/` — never import from `../web/`.
 *
 * Pure functions only: no DOM / network / Node imports.
 */

export const HANZI = /[\u3400-\u9fff\uf900-\ufaff]/

/**
 * Toneless pinyin normalization: lowercase, ü → v, strip tone marks and
 * tone digits. Precomposed `ü` must be replaced before NFD splits it, or
 * `lü` would degrade into `lu`.
 */
export function normalizePinyin(raw) {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/ü/g, 'v')
    .normalize('NFD')
    .replace(/u\u0308/g, 'v')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .replace(/[0-9]/g, '')
}

/** SP / AP (rest / breath) lyrics, case-insensitive. */
export function restTokenOf(lyric) {
  const upper = String(lyric ?? '').trim().toUpperCase()
  return upper === 'SP' || upper === 'AP' ? upper : null
}

const BARE_PHONEME_RE = /^[A-Za-z0-9_]+$/
const LANG_PHONEME_RE = /^[A-Za-z][A-Za-z0-9_-]*\/[^/\s]+$/

/** Bare phoneme name without a `lang/` prefix (some voicebanks' lexicons, e.g. `ch`, `uang`). */
export function isBarePhonemeToken(token) {
  return typeof token === 'string' && BARE_PHONEME_RE.test(token)
}

/** RenderState phoneme token: `SP`/`AP`, `lang/name`, or a bare phoneme name. */
export function isStatePhonemeToken(token) {
  return token === 'SP' || token === 'AP'
    || (typeof token === 'string' && (LANG_PHONEME_RE.test(token) || isBarePhonemeToken(token)))
}

/**
 * Whether one singing unit's tokens are real phoneme tokens rather than a
 * legacy syllable token echoed as its own phoneme (`['hang']` with pinyin
 * `'hang'` from the degraded resolver). A single bare token equal to the
 * syllable stays on the notes wire (a one-phoneme syllable also has no interior
 * boundary to edit); multi-token bare sequences (`['ch', 'uang']`) qualify.
 */
export function hasStatePhonemeTokens(tokens, pinyin = '') {
  if (!Array.isArray(tokens) || tokens.length === 0) return false
  const clean = tokens.map((token) => String(token ?? '').trim())
  if (!clean.every(isStatePhonemeToken)) return false
  if (clean.some((token) => token.includes('/')) || clean.length > 1) return true
  const only = clean[0]
  return only !== 'SP' && only !== 'AP' && only !== String(pinyin ?? '').trim()
}

/**
 * Pronunciation → phoneme tokens via the lexicon table (with zh greedy
 * longest-match for concatenated pinyin like `nihao`). Returns null on miss.
 */
export function phonemesOf(pronunciation, language, table) {
  const text = String(pronunciation ?? '').trim().toLowerCase()
  if (!table || !text) return null
  const direct = table[text]
  if (Array.isArray(direct) && direct.length > 0) return direct
  const parts = text.split(/\s+/).filter(Boolean)
  if (parts.length > 1) {
    const out = []
    for (const part of parts) {
      const tokens = table[part]
      if (!Array.isArray(tokens) || tokens.length === 0) return null
      out.push(...tokens)
    }
    return out
  }
  if (language !== 'zh') return null
  const out = []
  let rest = text
  while (rest.length > 0) {
    let matched = false
    for (let len = Math.min(6, rest.length); len >= 1; len -= 1) {
      const tokens = table[rest.slice(0, len)]
      if (Array.isArray(tokens) && tokens.length > 0) {
        out.push(...tokens)
        rest = rest.slice(len)
        matched = true
        break
      }
    }
    if (!matched) return null
  }
  return out.length > 0 ? out : null
}
