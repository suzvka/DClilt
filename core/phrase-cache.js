/**
 * Rendered phrases, kept just long enough to make a retry cheap.
 *
 * One phrase failing must not cost the phrases that already came back. When a
 * render is tried again, the phrases that succeeded last time are found here
 * and only the missing ones are sent.
 *
 * A phrase is identified by the request that produced it: provider (id plus
 * the provider's `cacheKey`, so a changed voicebank or endpoint is a different
 * identity), words, notes (each note's language included), tempo, voice and
 * language. Two phrases with the same
 * signature would be the same audio, so reusing it cannot change the song.
 *
 * @module svs/core/phrase-cache
 */

import { createHash } from 'node:crypto'

/**
 * @param {string} providerKey The provider id plus any resolved settings
 *   (`provider.cacheKey(request)`), never just the id when settings can change
 *   the audio.
 * @param {{ notes: object[], lyrics: string, bpm: number, meter?: number[], voice?: string, language?: string }} phrase
 * @returns {string} Stable identity of this phrase request.
 */
export function phraseSignature(providerKey, phrase) {
  const notes = phrase.notes.map((note) => [note.midi, note.start, note.dur, note.syllable, note.role ?? 'sing', note.language ?? null])
  return createHash('sha256')
    .update(JSON.stringify({
      providerKey,
      notes,
      lyrics: phrase.lyrics,
      bpm: phrase.bpm,
      meter: phrase.meter ?? null,
      voice: phrase.voice ?? null,
      language: phrase.language ?? null,
    }))
    .digest('hex')
}

/**
 * @param {{ ttlMs?: number, max?: number, now?: () => number }} [options]
 *   `ttlMs` is how long one phrase stays reusable; `max` caps how many are kept.
 */
export function createPhraseCache({ ttlMs = 10 * 60_000, max = 64, now = () => Date.now() } = {}) {
  /** @type {Map<string, { storedAt: number, result: any }>} */
  const entries = new Map()

  return {
    /**
     * @param {string} signature
     * @returns {any | undefined} The cached synth result, or undefined.
     */
    get(signature) {
      const entry = entries.get(signature)
      if (entry === undefined) return undefined
      if (now() - entry.storedAt >= ttlMs) {
        entries.delete(signature)
        return undefined
      }
      // Refresh the insertion order, so the oldest unused one is evicted first.
      entries.delete(signature)
      entries.set(signature, entry)
      return entry.result
    },
    /** @param {string} signature @param {any} result */
    set(signature, result) {
      entries.delete(signature)
      entries.set(signature, { storedAt: now(), result })
      while (entries.size > max) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
    },
    /** @returns {number} How many phrases are held. */
    size() {
      return entries.size
    },
  }
}
