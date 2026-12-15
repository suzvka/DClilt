/**
 * Hanzi → toneless pinyin: the one place a character is ever converted.
 *
 * The singing services receive their tokens verbatim and never resolve a
 * character through a dictionary, so the conversion happens here, before the
 * request is built. One rule decides everything: a token that is a single han
 * character is converted, and every other token — pinyin as written, `SP`,
 * `AP` — passes through untouched.
 *
 * Consecutive han tokens are converted together so word context can pick the
 * reading ("银行" is yin hang, not yin xing). A character with more than one
 * reading is reported once as a warning, never guessed at silently: the fix is
 * to write that note's syllable as pinyin.
 *
 * @module svs/core/g2p
 */

import { pinyin } from 'pinyin-pro'

/** A token that is one han character. */
const ONE_HANZI = /^[\u3400-\u9fff\uf900-\ufaff]$/

/** A token that contains any han character. */
const ANY_HANZI = /[\u3400-\u9fff\uf900-\ufaff]/

/**
 * @param {string} token
 * @returns {boolean} Whether the token is exactly one han character.
 */
export function isSingleHanzi(token) {
  return ONE_HANZI.test(token)
}

/**
 * @param {string} token
 * @returns {boolean} Whether the token contains any han character.
 */
export function hasHanzi(token) {
  return ANY_HANZI.test(token)
}

/**
 * Convert every han token in a syllable sequence to toneless pinyin.
 *
 * @param {string[]} tokens One token per note.
 * @returns {{ tokens: string[], warnings: string[] }} The converted sequence
 *   and one warning listing the polyphonic characters and the reading each was
 *   given; `warnings` is empty when there was nothing to say.
 * @throws {Error} When a token holds a han character but is not exactly one
 *   character, naming the token's position in the sequence.
 */
export function toPinyinTokens(tokens) {
  const out = tokens.map((token) => String(token ?? ''))
  /** @type {string[]} */
  const warnings = []
  /** @type {{ char: string, chosen: string }[]} */
  const polyphones = []
  let index = 0
  while (index < out.length) {
    if (!hasHanzi(out[index])) {
      index += 1
      continue
    }
    // One run of consecutive han tokens becomes one word for the converter,
    // so the context that picks a reading survives the per-note split.
    const run = []
    while (index < out.length && hasHanzi(out[index])) {
      const token = out[index]
      if (!isSingleHanzi(token)) {
        throw new Error(`syllable ${index + 1} is ${JSON.stringify(token)}: one note takes one syllable; give one character per note or write it as pinyin`)
      }
      run.push(index)
      index += 1
    }
    const converted = pinyin(run.map((at) => out[at]).join(''), { toneType: 'none', type: 'all', v: true })
    for (const [position, at] of run.entries()) {
      const entry = converted[position]
      out[at] = entry.result
      if (readingsOf(entry.polyphonic).size > 1) polyphones.push({ char: entry.origin, chosen: entry.result })
    }
  }
  if (polyphones.length > 0) {
    const listed = polyphones.map(({ char, chosen }) => `${char}→${chosen}`).join(', ')
    warnings.push(`polyphonic character(s) read from their context: ${listed}; write a note's syllable as pinyin to choose another reading`)
  }
  return { tokens: out, warnings }
}

/**
 * The distinct readings of one character, tone marks aside: two candidates
 * that differ only in tone are the same choice for a toneless request.
 * @param {string[] | undefined} candidates
 * @returns {Set<string>}
 */
function readingsOf(candidates) {
  const out = new Set()
  for (const candidate of candidates ?? []) {
    out.add(String(candidate).replace(/ü/g, 'v').normalize('NFD').replace(/[\u0300-\u036f]/g, ''))
  }
  return out
}
