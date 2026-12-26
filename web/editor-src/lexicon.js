/**
 * Browser-side pronunciation resolution for the DClilt piano workbench.
 *
 * Mirrors DCsynth Studio's G2P (`src/lib/studio/g2p.ts`): pinyin-pro turns
 * Hanzi into toneless pinyin, and the voicebank lexicon table maps grapheme
 * keys to real phoneme tokens (e.g. `hang` → `['zh/h', 'zh/ang']`).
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

/** 查表候选：v 形与 ü 形都试一次，避免不同词典写法造成假未命中。 */
function lookup(pronunciation, table) {
  if (!table) return null
  const variants = [pronunciation, pronunciation.replace(/v/g, 'ü')]
  for (const variant of new Set(variants)) {
    const tokens = phonemesOf(variant, 'zh', table)
    if (tokens) return tokens
  }
  return null
}

/**
 * Build a `resolveSyllable(lyric, pinyin)` function from a lexicon table.
 * zh: explicit pinyin override wins; Hanzi lyrics go through `toPinyin`;
 * plain pinyin lyrics are used as-is. en: lyric/override is the dictionary
 * key in lowercase. SP/AP return their own token.
 */
export function createLexiconResolver(table, toPinyin, language = 'zh') {
  const lang = String(language ?? '').trim().toLowerCase() || 'zh'
  const convert = typeof toPinyin === 'function' ? toPinyin : (text) => text
  return (lyric, pinyin) => {
    const lyr = String(lyric ?? '').trim()
    const py = String(pinyin ?? '').trim()
    const rest = restTokenOf(lyr)
    if (rest !== null) return { pinyin: rest, tokens: [rest], unknown: false }
    if (lang === 'zh') {
      const raw = py !== '' ? py : HANZI.test(lyr) ? convert(lyr) : lyr
      const key = normalizePinyin(raw)
      const tokens = key ? lookup(key, table) : null
      return { pinyin: key, tokens: tokens ?? [], unknown: tokens === null }
    }
    const raw = py !== '' ? py : lyr
    const key = raw.trim().toLowerCase()
    const tokens = key && table ? phonemesOf(key, lang, table) : null
    return { pinyin: key, tokens: tokens ?? [], unknown: tokens === null }
  }
}

function toList(value) {
  if (Array.isArray(value)) return value.flatMap((item) => toList(item))
  return typeof value === 'string' && value ? [value] : []
}

/** pinyin-pro converter: per-character array (phrase mode disambiguates 多音字). */
export function createPinyinConverter(mod) {
  return (lyric) => toList(mod.pinyin(lyric, { toneType: 'none', type: 'array', mode: 'subject' })).join(' ')
}

/** pinyin-pro candidates: every reading of one character, tone-less. */
export function createPinyinCandidates(mod) {
  return (lyric) => [...new Set(
    toList(mod.pinyin(lyric, { toneType: 'none', type: 'array', multiple: true })).map(normalizePinyin),
  )].filter(Boolean)
}

const PHONEME_NAME_RE = /^[A-Za-z0-9]+$/

/**
 * Parse a whitespace/comma separated phoneme draft into normalized tokens.
 * - SP/AP are uppercased;
 * - `lang/name` tokens keep their (lowercased) prefix;
 * - bare names are completed with `${language}/` when the lexicon vocab (or
 *   the shape fallback) says so.
 * Throws an Error with a Chinese user-facing message on bad input.
 *
 * @param {string} text
 * @param {string} language
 * @param {readonly string[] | null} [vocab] Lexicon token vocabulary, or null when unavailable.
 * @returns {string[]}
 */
export function parsePhonemeTokens(text, language = 'zh', vocab = null) {
  const lang = String(language ?? '').trim().toLowerCase() || 'zh'
  const raw = String(text ?? '').trim()
  if (raw === '') throw new Error('音素序列不能为空')
  const parts = raw.split(/[\s,，、]+/).filter(Boolean)
  const known = Array.isArray(vocab) && vocab.length > 0 ? new Set(vocab) : null
  const out = []
  for (const part of parts) {
    const rest = restTokenOf(part)
    if (rest !== null) {
      out.push(rest)
      continue
    }
    const slash = part.indexOf('/')
    if (slash >= 0) {
      const prefix = part.slice(0, slash).trim().toLowerCase()
      const name = part.slice(slash + 1).trim()
      if (prefix === '' || name === '' || /\s/.test(name)) {
        throw new Error(`音素 token "${part}" 不合法；应形如 zh/h 或 en/ae`)
      }
      out.push(`${prefix}/${name}`)
      continue
    }
    if (!PHONEME_NAME_RE.test(part)) {
      throw new Error(`音素 token "${part}" 不合法；应形如 zh/h 或 en/ae`)
    }
    const qualified = `${lang}/${part}`
    if (known === null) {
      out.push(qualified)
      continue
    }
    if (known.has(part)) {
      out.push(part)
    } else if (known.has(qualified)) {
      out.push(qualified)
    } else {
      throw new Error(`音素 "${part}" 不在当前 ${lang} 词典中；可用示例：${[...known].slice(0, 8).join(' ')}…`)
    }
  }
  if (out.length === 0) throw new Error('音素序列不能为空')
  return out
}
