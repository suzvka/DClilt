/**
 * Render a compiled score one phrase at a time and lay the answers on the score's timeline.
 *
 * The compiler says where a score may be cut (`request.segments`). Each
 * segment is one phrase, short enough for a singing service to render well,
 * and it is sent on its own. The answer is written into one buffer at the beat
 * where the segment's first note begins. Whatever the score puts between two
 * segments, an interlude of any length, is simply left empty: it never has to
 * be sung.
 *
 * Every phrase is asked for with a short rest in front of it. For all but the
 * first that rest is taken out of the silence before the phrase, and the audio
 * is laid down that much earlier. That is what a singer does after a silence:
 * the note begins to sound just before its beat. Asked without that lead, the
 * service strikes the first note of a request at its very start. The first
 * phrase has no silence to take the lead from, so the joined audio begins with
 * it. The last phrase likewise ends with a short rest, so the service has room
 * to release its last note instead of cutting it at the last sample.
 *
 * Phrases are sent a few at a time (`concurrency`) and a phrase whose failure
 * looks transient is tried again (`retries`); a phrase that will never succeed
 * stops the ones still in flight, so a doomed render is not paid for. Joining
 * happens in score order, no matter which answer arrives first.
 *
 * Joining takes raw samples, so it only happens with a provider that returns
 * mono PCM (`pcm` among its capabilities). With any other provider the whole
 * request goes out as one, exactly as before, with the same retries.
 *
 * @module svs/core/timeline
 */

import { MIN_REST_BEATS, PHRASE_LEAD_SECONDS, REST } from './compile.js'
import { isRetryableError } from './errors.js'
import { phraseSignature } from './phrase-cache.js'
import { decodeWav, encodeWav } from './wav.js'

export { PHRASE_LEAD_SECONDS } from './compile.js'

/**
 * Silence placed after the last phrase, in seconds, so its last note has room
 * for the release the service would otherwise cut at the end of the request.
 */
export const PHRASE_TAIL_SECONDS = 0.3

/** Sample rate of a render that turned out to be nothing but silence. */
const SILENT_SAMPLE_RATE = 44_100

/** First wait before retrying a phrase, in milliseconds (5xx/GPU sidecar recovery takes seconds, not 500 ms). */
const RETRY_BASE_MS = 2000

/** No retry waits longer than this, unless the service says so itself. */
const RETRY_CAP_MS = 8_000

/** @typedef {{ audio: { sampleRate: number, samples: Float32Array }, offset: number } | null} PhrasePart */

/**
 * @param {import('./contracts.js').SynthProvider} provider
 * @param {import('./contracts.js').SynthesisRequest} request
 * @param {AbortSignal} [signal]
 * @param {{ concurrency?: number, retries?: number, cache?: { get(signature: string): any, set(signature: string, result: any): void } }} [options]
 *   The caller's config: how many phrases may be in flight, how many extra
 *   attempts one phrase gets when its failure is marked `retryable`, and a
 *   cache that lets a retry reuse the phrases that already came back.
 * @returns {Promise<import('./contracts.js').SynthesisResult>}
 * @throws {Error} Naming the phrase that failed, unless the caller aborted.
 */
export async function renderTimeline(provider, request, signal, options = {}) {
  signal?.throwIfAborted()
  const concurrency = Math.max(1, Math.floor(Number(options.concurrency) || 1))
  const retries = Math.max(0, Math.floor(Number(options.retries) || 0))
  const cache = options.cache
  // The provider id alone is not enough: its own resolved settings (voicebank,
  // speaker, engine, endpoint, tuning) change the audio too. Call `cacheKey`
  // once per request with the full request, as the contract specifies.
  const providerKey = `${provider.id ?? 'unknown'}|${typeof provider.cacheKey === 'function' ? provider.cacheKey(request) : ''}`
  const segments = request.segments
  const pcm = provider.capabilities?.().pcm === true
  if (segments === undefined || segments.length < 2 || !pcm) {
    // A lone phrase needs the same head and tail as a phrase in a longer song:
    // the first note otherwise gets its onset only from the first sample, and
    // the last note gets no room to release. Only a provider that returns raw
    // samples can be asked for them, because the answer is then used as is.
    const padded = segments !== undefined && segments.length === 1 && pcm
    const phrase = padded ? withBoundaryRests(request, segments[0], request.bpm) : request
    const result = await attempt(() => provider.synthesize(phrase, signal), retries, signal)
    if (!padded || typeof result.seconds !== 'number') return result
    const body = request.notes.slice(segments[0].first, segments[0].last + 1)
    const pad = boundaryRests(body, request.bpm)
    const scoreSeconds = Math.max(0, round(result.seconds - ((pad.lead + pad.tail) * 60) / Math.max(1, request.bpm)))
    return { ...result, scoreSeconds }
  }
  const secondsPerBeat = 60 / Math.max(1, request.bpm)
  const last = request.notes[request.notes.length - 1]
  const leadBeats = round(PHRASE_LEAD_SECONDS / secondsPerBeat)
  const tailBeats = round(PHRASE_TAIL_SECONDS / secondsPerBeat)
  // A phrase's lead and tail are part of the answer, not of the score. The
  // first phrase has no rest to borrow a lead from, so the whole file gains
  // one: the score's beat 0 is one lead into the audio. The last phrase
  // likewise extends the file by its tail. Without that, the service has to
  // fit the first note's onset and the last note's release inside those notes
  // themselves, which shortens the first and cuts the last.
  const firstBody = request.notes.slice(segments[0].first, segments[0].last + 1)
  const lastBody = request.notes.slice(segments[segments.length - 1].first, segments[segments.length - 1].last + 1)
  const headBeats = firstBody.length > 0 && firstBody[0].syllable !== REST ? leadBeats : 0
  const tailBeatsEnd = lastBody.length > 0 && lastBody[lastBody.length - 1].syllable !== REST ? tailBeats : 0
  const startBeat = -headBeats
  const seconds = (last.start + last.dur + tailBeatsEnd - startBeat) * secondsPerBeat

  // One phrase that will never succeed ends the render: stopping the ones in
  // flight keeps a failed render from costing the rest of the song.
  const inner = new AbortController()
  const stop = () => { if (!inner.signal.aborted) inner.abort(signal?.reason) }
  if (signal?.aborted) stop()
  signal?.addEventListener('abort', stop, { once: true })

  /** @type {PhrasePart[]} */
  const parts = new Array(segments.length).fill(null)
  const bounds = { leadBeats, tailBeats, startBeat, lastIndex: segments.length - 1 }
  let next = 0
  const worker = async () => {
    for (let index = next++; index < segments.length; index = next++) {
      if (inner.signal.aborted) return
      try {
        parts[index] = await renderPhrase(provider, request, segments, index, secondsPerBeat, inner.signal, retries, cache, bounds, providerKey)
      } catch (error) {
        stop()
        throw error
      }
    }
  }

  try {
    const pool = Math.min(concurrency, segments.length)
    await Promise.all(Array.from({ length: pool }, worker))
  } finally {
    if (signal !== undefined) signal.removeEventListener('abort', stop)
  }
  signal?.throwIfAborted()

  /** @type {Float32Array | undefined} */
  let timeline
  let sampleRate = 0
  for (const part of parts) {
    if (part === null) continue
    if (timeline === undefined) {
      sampleRate = part.audio.sampleRate
      timeline = new Float32Array(Math.round(seconds * sampleRate))
    } else if (part.audio.sampleRate !== sampleRate) {
      throw new Error(`one phrase came back at ${part.audio.sampleRate} Hz and another at ${sampleRate} Hz, so they cannot be joined`)
    }
    const length = Math.min(part.audio.samples.length, timeline.length - part.offset)
    timeline.set(part.audio.samples.subarray(0, Math.max(0, length)), part.offset)
  }

  if (timeline === undefined) {
    return { bytes: encodeWav(new Float32Array(Math.round(seconds * SILENT_SAMPLE_RATE)), SILENT_SAMPLE_RATE), format: 'wav', seconds: round(seconds), scoreSeconds: round(seconds) }
  }
  return {
    bytes: encodeWav(timeline, sampleRate),
    format: 'wav',
    seconds: Math.round((timeline.length / sampleRate) * 10) / 10,
    // The score itself, without the lead and tail rests the joined file adds.
    scoreSeconds: Math.round((last.start + last.dur) * secondsPerBeat * 10) / 10,
  }
}

/**
 * Send one phrase, decode it and say where it belongs on the timeline.
 *
 * @param {import('./contracts.js').SynthProvider} provider
 * @param {import('./contracts.js').SynthesisRequest} request
 * @param {{ first: number, last: number }[]} segments
 * @param {number} index Zero-based position of the phrase.
 * @param {number} secondsPerBeat
 * @param {AbortSignal} signal
 * @param {number} retries
 * @param {{ get(signature: string): any, set(signature: string, result: any): void }} [cache]
 * @param {{ leadBeats: number, tailBeats: number, startBeat: number, lastIndex: number }} bounds
 *   The call's boundary rests and where the joined timeline starts.
 * @param {string} [providerKey] The provider's resolved settings, part of the phrase identity.
 * @returns {Promise<PhrasePart>} Null for a phrase that is nothing but silence.
 * @throws {Error} Naming the phrase, unless the caller aborted.
 */
async function renderPhrase(provider, request, segments, index, secondsPerBeat, signal, retries, cache, bounds, providerKey) {
  const segment = segments[index]
  const body = request.notes.slice(segment.first, segment.last + 1)
  // A phrase with nothing but rests is already silence.
  if (body.every((note) => note.syllable === REST)) return null

  // The rest before this phrase is the one the compiler left between the
  // segments; the lead is taken out of it, so nothing else sounds there. A
  // phrase that already starts with a rest was given its lead by the
  // compiler and needs none here. The first phrase has no rest to borrow
  // from, so it gets the whole lead and the joined audio starts that much
  // earlier (see `startBeat`).
  const before = index === 0 ? undefined : request.notes[segment.first - 1]
  const restBefore = before !== undefined && before.role === 'rest' ? before.dur : 0
  const lead = body[0].syllable === REST
    ? 0
    : index === 0 ? bounds.leadBeats : Math.min(restBefore, bounds.leadBeats)
  // Only the song's last phrase gets a tail: an intermediate phrase would
  // reach into the rest that the next phrase's lead also uses. Its last note
  // still releases inside its own duration, as before.
  const tail = body[body.length - 1].syllable === REST || index !== bounds.lastIndex ? 0 : bounds.tailBeats
  const origin = request.notes[segment.first].start
  const bodyNotes = body.map((note) => ({ ...note, start: round(note.start - origin + lead) }))
  const lastNote = bodyNotes[bodyNotes.length - 1]
  const notes = [
    ...(lead < MIN_REST_BEATS ? [] : [{ midi: body[0].midi, pitch: body[0].pitch, start: 0, dur: lead, syllable: REST, role: 'rest' }]),
    ...bodyNotes,
    ...(tail < MIN_REST_BEATS ? [] : [{ midi: lastNote.midi, pitch: lastNote.pitch, start: round(lastNote.start + lastNote.dur), dur: tail, syllable: REST, role: 'rest' }]),
  ]
  const phrase = {
    notes,
    lyrics: notes.map((note) => note.syllable).join(' '),
    bpm: request.bpm,
    meter: request.meter,
    ...(request.voice === undefined ? {} : { voice: request.voice }),
    ...(request.language === undefined ? {} : { language: request.language }),
  }

  try {
    // A phrase rendered by an earlier attempt is reused: a retry pays only for
    // what is still missing. The provider's own settings are part of the
    // identity, so a changed voicebank does not reuse another one's audio.
    const signature = cache === undefined ? undefined : phraseSignature(providerKey, phrase)
    const cached = signature === undefined ? undefined : cache.get(signature)
    const result = cached ?? await attempt(() => provider.synthesize(phrase, signal), retries, signal)
    if (result.bytes === undefined) throw new Error('the service returned no audio to join')
    if (signature !== undefined && cached === undefined) cache.set(signature, result)
    const audio = decodeWav(result.bytes)
    return { audio, offset: Math.max(0, Math.round((origin - lead - bounds.startBeat) * secondsPerBeat * audio.sampleRate)) }
  } catch (error) {
    if (signal.aborted) throw error
    throw phraseFailure(index, segments.length, body, error, retries)
  }
}

/**
 * Put a lead and a tail on a request that is sent as one phrase.
 *
 * The service renders a request's first note from its very first sample and
 * its last note up to its last sample, so without the rests the first note is
 * squeezed at the front and the last one loses its release. The answer is
 * returned as it is, lead and tail included, just like a joined timeline.
 *
 * @param {import('./contracts.js').SynthesisRequest} request
 * @param {{ first: number, last: number }} segment
 * @param {number} bpm
 * @returns {import('./contracts.js').SynthesisRequest}
 */
function withBoundaryRests(request, segment, bpm) {
  const body = request.notes.slice(segment.first, segment.last + 1)
  if (body.length === 0) return request
  const { lead, tail } = boundaryRests(body, bpm)
  if (lead < MIN_REST_BEATS && tail < MIN_REST_BEATS) return request
  const notes = request.notes.map((note) => ({ ...note, start: round(note.start + lead) }))
  const first = notes[0]
  const last = notes[notes.length - 1]
  const out = [
    ...(lead < MIN_REST_BEATS ? [] : [{ midi: first.midi, pitch: first.pitch, start: 0, dur: lead, syllable: REST, role: 'rest' }]),
    ...notes,
    ...(tail < MIN_REST_BEATS ? [] : [{ midi: last.midi, pitch: last.pitch, start: round(last.start + last.dur), dur: tail, syllable: REST, role: 'rest' }]),
  ]
  return { ...request, notes: out, lyrics: out.map((note) => note.syllable).join(' ') }
}

/**
 * How long the head and tail rests of one phrase are, in beats.
 *
 * A phrase that already begins or ends with a rest needs no rest there.
 *
 * @param {import('./compile.js').CompiledNote[]} body
 * @param {number} bpm
 * @returns {{ lead: number, tail: number }}
 */
function boundaryRests(body, bpm) {
  const secondsPerBeat = 60 / Math.max(1, bpm)
  return {
    lead: body.length > 0 && body[0].syllable !== REST ? round(PHRASE_LEAD_SECONDS / secondsPerBeat) : 0,
    tail: body.length > 0 && body[body.length - 1].syllable !== REST ? round(PHRASE_TAIL_SECONDS / secondsPerBeat) : 0,
  }
}

/**
 * Run one request, trying again while the failure says it is worth it.
 *
 * A provider marks a transient failure `retryable`; anything else is final, so
 * a bad request is not sent three times.
 *
 * @param {() => Promise<any>} send
 * @param {number} retries Extra attempts allowed after the first one.
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
async function attempt(send, retries, signal) {
  for (let tries = 0; ; tries++) {
    try {
      return await send()
    } catch (error) {
      if (signal?.aborted || tries >= retries || error?.retryable !== true) {
        // Remember how many attempts it really took, for the report.
        if (error instanceof Error) error.attempts = tries + 1
        throw error
      }
      await sleep(retryDelay(error, tries), signal)
    }
  }
}

/**
 * @param {unknown} error A failure a provider marked `retryable`.
 * @param {number} tries Attempts made so far.
 * @returns {number} Milliseconds to wait: the service's own hint, or a doubling backoff.
 */
function retryDelay(error, tries) {
  const hint = Number(/** @type {{ retryAfterMs?: unknown }} */ (error)?.retryAfterMs)
  if (Number.isFinite(hint) && hint >= 0) return Math.min(hint, 30_000)
  const backoff = Math.min(RETRY_BASE_MS * 2 ** tries, RETRY_CAP_MS)
  return Math.round(backoff * (1 + Math.random() * 0.25))
}

/**
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * @param {number} index Zero-based position of the phrase.
 * @param {number} count
 * @param {object[]} body The phrase's notes.
 * @param {unknown} cause
 * @param {number} retries
 * @returns {Error}
 */
function phraseFailure(index, count, body, cause, retries) {
  const reason = cause instanceof Error ? cause.message : String(cause)
  const tries = Number(/** @type {{ attempts?: unknown }} */ (cause)?.attempts) || retries + 1
  const after = tries === 1 ? '' : `, after ${tries} attempts`
  const wrapped = new Error(`phrase ${index + 1} of ${count} (notes ${body[0].note}-${body[body.length - 1].note}) could not be rendered${after}: ${reason}`, { cause })
  if (isRetryableError(cause)) wrapped.retryable = true
  return wrapped
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 1000) / 1000
}
