/**
 * Rendered phrases, kept just long enough to make a retry cheap.
 *
 * One phrase failing must not cost the phrases that already came back. When a
 * render is tried again, the phrases that succeeded last time are found here
 * and only the missing ones are sent.
 *
 * A phrase is identified by the request that produced it: provider (id plus
 * the provider's `cacheKey`, so a changed voicebank or endpoint is a different
 * identity), words, notes (each note's language included), tempo, voice,
 * language and any explicit phoneme state (tokens, groups, durations). Two
 * phrases with the same signature would be the same audio, so reusing it
 * cannot change the song.
 *
 * With `dir`, entries also persist on disk (best effort, atomic writes) so a
 * retry in a fresh host process — e.g. AstrBot's per-job `svs` subprocess —
 * still reuses the phrases an earlier failed job already paid for.
 *
 * @module svs/core/phrase-cache
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @param {string} providerKey The provider id plus any resolved settings
 *   (`provider.cacheKey(request)`), never just the id when settings can change
 *   the audio.
 * @param {{ notes: object[], lyrics: string, bpm: number, meter?: number[], voice?: string, language?: string, phonemeState?: object | null }} phrase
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
      phonemeState: phrase.phonemeState ?? null,
    }))
    .digest('hex')
}

/** @param {any} result */
function cloneResult(result) {
  const copy = { ...result }
  if (result?.bytes instanceof Uint8Array) copy.bytes = new Uint8Array(result.bytes)
  return copy
}

/**
 * @param {{ ttlMs?: number, max?: number, now?: () => number, dir?: string }} [options]
 *   `ttlMs` is how long one phrase stays reusable; `max` caps how many are kept;
 *   `dir` optionally persists entries across processes. Cache I/O errors are
 *   swallowed: a cache must never fail a render.
 */
export function createPhraseCache({ ttlMs = 10 * 60_000, max = 64, now = () => Date.now(), dir } = {}) {
  /** @type {Map<string, { storedAt: number, result: any }>} */
  const entries = new Map()
  const fileOf = (signature) => {
    const name = createHash('sha256').update(String(signature)).digest('hex').slice(0, 32)
    return join(dir, `${name}.json`)
  }
  const remember = (signature, storedAt, result) => {
    entries.delete(signature)
    entries.set(signature, { storedAt, result })
    while (entries.size > max) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }
  const pruneDisk = () => {
    if (!dir) return
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
    const kept = []
    for (const name of files) {
      const path = join(dir, name)
      try {
        const stat = statSync(path)
        if (now() - stat.mtimeMs >= ttlMs) unlinkSync(path)
        else kept.push({ path, mtimeMs: stat.mtimeMs })
      } catch { /* another process already removed it */ }
    }
    kept.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const extra of kept.slice(Math.max(0, max))) {
      try { unlinkSync(extra.path) } catch { /* best effort */ }
    }
  }

  return {
    /**
     * @param {string} signature
     * @returns {any | undefined} The cached synth result, or undefined.
     */
    get(signature) {
      const entry = entries.get(signature)
      if (entry !== undefined) {
        if (now() - entry.storedAt >= ttlMs) {
          entries.delete(signature)
        } else {
          // Refresh the insertion order, so the oldest unused one is evicted first.
          entries.delete(signature)
          entries.set(signature, entry)
          return cloneResult(entry.result)
        }
      }
      if (!dir) return undefined
      try {
        const path = fileOf(signature)
        if (!existsSync(path)) return undefined
        const stored = JSON.parse(readFileSync(path, 'utf8'))
        if (stored === null || typeof stored !== 'object' || !Number.isFinite(stored.storedAt)
          || now() - stored.storedAt >= ttlMs || typeof stored.bytes !== 'string' || stored.bytes === '') {
          unlinkSync(path)
          return undefined
        }
        const raw = Buffer.from(stored.bytes, 'base64')
        const result = {
          ...(stored.meta !== null && typeof stored.meta === 'object' ? stored.meta : {}),
          bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
        }
        remember(signature, stored.storedAt, result)
        return cloneResult(result)
      } catch {
        return undefined
      }
    },
    /** @param {string} signature @param {any} result */
    set(signature, result) {
      remember(signature, now(), cloneResult(result))
      if (!dir || !(result?.bytes instanceof Uint8Array)) return
      try {
        mkdirSync(dir, { recursive: true })
        const { bytes, ...meta } = result
        const payload = JSON.stringify({ storedAt: now(), meta, bytes: Buffer.from(bytes).toString('base64') })
        const path = fileOf(signature)
        const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
        writeFileSync(tmp, payload, 'utf8')
        renameSync(tmp, path)
        pruneDisk()
      } catch { /* best effort */ }
    },
    /** @returns {number} How many phrases are held. */
    size() {
      return entries.size
    },
  }
}
