/**
 * Compile a timeline into a sequential score.
 *
 * A song keeps its notes at beat positions, and the silence between them is
 * implicit: it is simply where no note is. A singing service receives the
 * opposite shape, one note after another, where only durations say when
 * anything happens. This module is the one place that translates between the
 * two. Silence between two notes becomes an explicit `SP` rest, so the audio
 * lasts as long as the score, and a silence the caller asked to breathe in also
 * gets an `AP` breath at its end.
 *
 * The compiled score also says where it may be cut into segments: at the rest
 * before a new line, and at any rest too long for a singing service to render
 * well. A segment is sent on its own (see `timeline.js`), and the rest between
 * two segments is silence the caller writes itself instead of asking the
 * service to sing it.
 *
 * The compiled score exists only in a synthesis request. The stored song, its
 * lyrics and its line breaks never gain a rest or a breath, so writing lyrics
 * remains one syllable per note of the source.
 *
 * @module svs/core/compile
 */

/** Lyric token the singing services use for silence. */
export const REST = 'SP'

/** Lyric token the singing services use for a breath. */
export const BREATH = 'AP'

/**
 * Silence narrower than this, in beats, is joined to the note before it.
 * A rest shorter than a sixteenth is not something a singer articulates, and
 * it would ask the service for a rest of a few milliseconds.
 */
export const MIN_REST_BEATS = 1 / 16

/**
 * A note that the next note overlaps by at least this many beats is reported.
 * A few ticks of overlap are ordinary legato; a longer one means the line is
 * polyphonic and the owner should know a note was cut short.
 */
export const OVERLAP_WARN_BEATS = 1 / 4

/**
 * A rest at least this long, in seconds, ends the segment it is in, wherever it
 * falls. Measured against the DCsynth diffsinger engine on 2026-12-13: rests of
 * 7 s rendered cleanly, 8 s put a stray sound inside the rest and 10 s lost the
 * note that followed it. The margin is deliberate.
 */
export const MAX_RENDERED_REST_SECONDS = 5

/**
 * Default length of one breath, in seconds. A live check on 2026-12-13 found a
 * 0.6 s breath clearly above the silence of the voicebank (by 6 to 20 dB) while
 * a 0.3 s one sat in its noise floor, so the default is a little under the
 * length that was measured.
 */
export const DEFAULT_BREATH_SECONDS = 0.5

/** The shortest silence, in seconds, that can hold a breath. */
export const MIN_BREATH_SECONDS = 0.15

/**
 * Silence placed before a phrase, in seconds, so its onset sounds sung instead
 * of struck. It is also the lead a phrase keeps when a breath was taken at the
 * cut before it.
 */
export const PHRASE_LEAD_SECONDS = 0.3

/** Beat positions are stored to three decimals; anything nearer is the same instant. */
const SAME_INSTANT = 1e-6

/**
 * @typedef {object} CompiledNote
 * @property {number} midi
 * @property {string} pitch
 * @property {number} start Start in beats from the first note. Each note starts
 *   where the previous one ends.
 * @property {number} dur Duration in beats.
 * @property {string} syllable One token: the caller's syllable, `SP` for a rest
 *   or `AP` for a breath.
 * @property {'sing' | 'rest' | 'breath'} role `sing` for a note of the score,
 *   `rest` for silence and `breath` for a breath the compiler inserted.
 * @property {string} [language] Per-note language override carried through
 *   from the score; absent means the request-level language.
 * @property {number} [note] Position of a `sing` note among the notes it was
 *   compiled from, counted from `first`.
 */

/**
 * @typedef {object} Segment
 * @property {number} first Index of the segment's first note in the compiled notes.
 * @property {number} last Index of its last note, inclusive. The rest that
 *   separates it from the next segment is not part of either of them.
 */

/**
 * The silence a breath can use after one note, in seconds.
 *
 * A short rest is not automatically a breath: at a phrase boundary the next
 * phrase needs its lead first (see `PHRASE_LEAD_SECONDS`), and only the
 * remainder can be a breath. What is left below `MIN_BREATH_SECONDS` sits in the
 * voicebank's noise floor, so it is no room at all.
 *
 * This is the one place that decides "may a breath go here", so the hint
 * `song brief` prints and the request `compileScore` builds cannot disagree.
 *
 * @param {number} gapBeats Silence after the note, in beats.
 * @param {{ atCut?: boolean, bpm?: number }} [options]
 * @returns {number} Seconds available for a breath; 0 when none.
 */
export function breathRoom(gapBeats, { atCut = false, bpm = 120 } = {}) {
  const secondsPerBeat = 60 / Math.max(1, bpm)
  const gap = gapBeats * secondsPerBeat
  const lead = atCut ? Math.min(PHRASE_LEAD_SECONDS, gap) : 0
  const left = gap - lead
  return left >= MIN_BREATH_SECONDS ? left : 0
}

/**
 * The notes after which a breath fits, in the caller's numbering.
 *
 * @param {{ start: number, dur: number, midi?: number }[]} notes
 * @param {object} [options]
 * @param {number} [options.first] Number of the first note in the caller's numbering.
 * @param {Iterable<number>} [options.cuts] Notes, in that numbering, that end a segment.
 * @param {number} [options.maxRestBeats] A rest at least this long ends a segment wherever it falls.
 * @param {number} [options.bpm]
 * @returns {number[]} Ascending.
 */
export function breathSlots(notes, { first = 1, cuts = [], maxRestBeats = Number.POSITIVE_INFINITY, bpm = 120 } = {}) {
  const sorted = [...notes].sort((a, b) => a.start - b.start || a.midi - b.midi)
  const cutSet = new Set(cuts)
  /** @type {number[]} */
  const out = []
  for (const [index, note] of sorted.entries()) {
    const next = sorted[index + 1]
    if (next === undefined) break
    const gap = round(next.start - Math.min(note.start + note.dur, next.start))
    if (gap < MIN_REST_BEATS) continue
    const number = first + index
    const atCut = cutSet.has(number) || gap >= maxRestBeats
    if (breathRoom(gap, { atCut, bpm }) === 0) continue
    out.push(number)
  }
  return out
}

/**
 * Compile notes at beat positions into a gap-free sequence.
 *
 * Three things happen to a note, in this order. Two notes that start at the
 * same beat are refused, because a singing line takes one note at a time and
 * choosing one would also choose which lyric survives. A note that the next
 * note overlaps ends at that next onset. Silence after a note becomes an `SP`
 * rest, unless it is too short to be one, in which case the note runs to the
 * next onset instead.
 *
 * A rest then ends its segment when the caller names the note before it in
 * `splitAfter` (the last note of a line) or when it is at least `maxRestBeats`
 * long. A named position with no rest is not a cut: lines whose notes run on
 * are sung as one phrase. A breath asked for at a cut belongs to the next
 * segment: it follows that segment's lead rest and sits right before its
 * first note, so it is sung with the phrase it leads into.
 *
 * @param {import('./contracts.js').SongNote[]} notes Notes that already carry their syllables, in any order.
 * @param {object} [options]
 * @param {number} [options.first] Number of the first note in the caller's numbering; used in messages and in `note`.
 * @param {Iterable<number>} [options.splitAfter] Notes, in that numbering, after which a rest ends a segment.
 * @param {number} [options.maxRestBeats] A rest at least this long ends a segment wherever it falls.
 * @param {Iterable<number>} [options.breatheAfter] Notes, in that numbering, after which the singer breathes.
 * @param {number} [options.breathSeconds] Length of one breath, in seconds.
 * @param {number} [options.bpm] Tempo, for the seconds-to-beats conversions.
 * @returns {{ notes: CompiledNote[], segments: Segment[], timing: { rests: number, breaths: number, shortened: number }, warnings: string[] }}
 * @throws {Error} When two notes start at the same beat, or a breath has no silence to go in.
 */
export function compileScore(notes, {
  first = 1,
  splitAfter = [],
  maxRestBeats = Number.POSITIVE_INFINITY,
  breatheAfter = [],
  breathSeconds = DEFAULT_BREATH_SECONDS,
  bpm = 120,
} = {}) {
  const sorted = [...notes].sort((a, b) => a.start - b.start || a.midi - b.midi)
  const cuts = new Set(splitAfter)
  const breaths = breathSet(breatheAfter, first, sorted.length)
  const secondsPerBeat = 60 / Math.max(1, bpm)
  const minBreathBeats = MIN_BREATH_SECONDS / secondsPerBeat
  const breathBeatsOf = breathSeconds / secondsPerBeat
  const leadBeatsOf = PHRASE_LEAD_SECONDS / secondsPerBeat
  // A breath the compiler would have to give up is refused here, before any
  // request leaves: the caller pays nothing for an answer it cannot hear, and
  // the message names the notes that would work instead.
  const breathable = breaths.size === 0 ? [] : breathSlots(sorted, { first, cuts, maxRestBeats, bpm })
  const canBreathe = new Set(breathable)
  /** @type {CompiledNote[]} */
  const out = []
  /** @type {Segment[]} */
  const segments = []
  /** @type {string[]} */
  const warnings = []
  const timing = { rests: 0, breaths: 0, shortened: 0 }
  let segmentFirst = 0

  for (const [index, note] of sorted.entries()) {
    const next = sorted[index + 1]
    const number = first + index
    const end = note.start + note.dur
    const onset = next === undefined ? end : next.start
    if (onset <= note.start + SAME_INSTANT) {
      throw new Error(`notes ${number} and ${number + 1} both start at beat ${note.start} (${note.pitch} and ${next.pitch}); a singing line takes one note at a time. Drop or shift one of them with svs edit, then sing the variant.`)
    }
    const overlap = round(end - onset)
    if (overlap >= OVERLAP_WARN_BEATS) {
      timing.shortened += 1
      warnings.push(`note ${number} was shortened by ${overlap} beat(s) because note ${number + 1} starts before it ends`)
    }

    // The note ends at the next onset at the latest. It runs to that onset
    // when the silence after it is too short to be a rest.
    const gap = round(onset - Math.min(end, onset))
    if (breaths.has(number)) {
      if (next === undefined) throw new Error(`note ${number} is the last note of the music here, so nothing follows it to breathe before; breathe after an earlier note`)
      if (!canBreathe.has(number)) {
        const atCut = cuts.has(number) || gap >= maxRestBeats
        const why = atCut
          ? `, and a line end first gives the next phrase its ${PHRASE_LEAD_SECONDS} s lead`
          : ''
        throw new Error(`only ${round(gap * secondsPerBeat)} s of silence follows note ${number}${why}, but a breath needs ${MIN_BREATH_SECONDS} s`
          + `; the notes that can hold a breath are ${breathable.length === 0 ? 'none' : breathable.join(', ')}`)
      }
    }
    const toRest = gap >= MIN_REST_BEATS
    out.push({ ...note, dur: toRest ? note.dur : round(onset - note.start), role: 'sing', note: number })
    if (!toRest) continue

    let breathBeats = breaths.has(number) ? round(Math.min(breathBeatsOf, gap)) : 0
    const cut = cuts.has(number) || gap >= maxRestBeats

    if (cut && breaths.has(number)) {
      // At a cut the gap is split into the rest between the phrases, the lead
      // the next phrase needs and the breath. The next phrase's request opens
      // with that lead rest and then the breath, so the breath sits right
      // before the phrase's first note instead of at the end of the phrase
      // that just ended. The lead stays first: asked without one, the service
      // starts its first note at the request's very first sample and squeezes
      // the onset into the note (see timeline.js and the V10 measurement), and
      // a breath cannot take the lead's place (V11). The breath takes what is
      // left — the lead is what keeps the singing right, the breath is what
      // can be given up. A breath shorter than MIN_BREATH_SECONDS would sit in
      // the voicebank's noise floor anyway, and such a breath was already
      // refused above, so only a rounding difference between `breathRoom` and
      // this arithmetic can reach the warning here.
      let leadBeats = round(Math.min(leadBeatsOf, gap))
      let left = round(gap - leadBeats)
      breathBeats = left >= minBreathBeats ? round(Math.min(breathBeatsOf, left)) : 0
      let middleBeats = round(left - breathBeats)
      if (middleBeats > 0 && middleBeats < MIN_REST_BEATS) {
        // A sliver below one rest is not silence a singer articulates.
        if (breathBeats > 0) breathBeats = round(breathBeats + middleBeats)
        else leadBeats = round(leadBeats + middleBeats)
        middleBeats = 0
      }
      // The previous phrase ends at its last sung note: the rest that
      // separates the phrases belongs to neither of them.
      segments.push({ first: segmentFirst, last: out.length - 1 })
      segmentFirst = out.length
      if (middleBeats >= MIN_REST_BEATS) {
        // Between the phrases: not sent with either of them.
        out.push({ midi: note.midi, pitch: note.pitch, dur: middleBeats, syllable: REST, role: 'rest' })
        timing.rests += 1
        segmentFirst = out.length
      }
      if (leadBeats >= MIN_REST_BEATS) {
        out.push({ midi: next.midi, pitch: next.pitch, dur: leadBeats, syllable: REST, role: 'rest' })
        timing.rests += 1
      }
      if (breathBeats === 0) {
        warnings.push(`note ${number}: the ${round(gap * secondsPerBeat)} s of silence after it fits neither a breath nor the lead the next phrase needs, so no breath was placed there`)
      } else {
        out.push({ midi: next.midi, pitch: next.pitch, dur: breathBeats, syllable: BREATH, role: 'breath' })
        timing.breaths += 1
      }
      continue
    }

    const restBeats = round(gap - breathBeats)
    const keptRest = restBeats >= MIN_REST_BEATS
    if (keptRest) {
      out.push({ midi: note.midi, pitch: note.pitch, dur: restBeats, syllable: REST, role: 'rest' })
      timing.rests += 1
    }
    if (cut) {
      // The rest that separates two phrases belongs to neither of them: it is
      // not sent.
      segments.push({ first: segmentFirst, last: keptRest ? out.length - 2 : out.length - 1 })
      segmentFirst = out.length
    }
    if (breathBeats > 0) {
      out.push({ midi: next.midi, pitch: next.pitch, dur: breathBeats, syllable: BREATH, role: 'breath' })
      timing.breaths += 1
    }
  }
  segments.push({ first: segmentFirst, last: out.length - 1 })

  let cursor = 0
  const compiled = out.map((note) => {
    const item = { ...note, start: cursor }
    cursor = round(cursor + note.dur)
    return item
  })
  return { notes: compiled, segments, timing, warnings }
}

/**
 * Refuse notes that do not run on from one another.
 *
 * A service that renders durations one after another cannot show a gap or an
 * overlap: the first shortens the song and the second lengthens it, and
 * neither is reported. This is the check at that seam, so a request that
 * skipped the compiler fails here instead of singing the wrong rhythm.
 *
 * @param {unknown} notes
 * @param {string} [label] What the notes belong to, for the message.
 * @throws {Error} Naming the first note that does not follow the previous one.
 */
export function assertSequential(notes, label = 'the synth request') {
  if (!Array.isArray(notes)) return
  for (let index = 1; index < notes.length; index++) {
    const previous = notes[index - 1]
    const current = notes[index]
    if (previous === null || current === null || typeof previous !== 'object' || typeof current !== 'object') continue
    const delta = current.start - (previous.start + previous.dur)
    if (Math.abs(delta) <= 1e-3) continue
    const what = delta > 0 ? `starts ${round(delta)} beat(s) after the previous note ends` : `overlaps the previous note by ${round(-delta)} beat(s)`
    throw new Error(`note ${index + 1} of ${label} ${what}; silence has to be compiled into an explicit rest before it reaches a synth provider`)
  }
}

/**
 * Check the breath positions before the loop needs them.
 *
 * @param {unknown} values
 * @param {number} first Number of the first note.
 * @param {number} count How many notes there are.
 * @returns {Set<number>}
 * @throws {Error} On a value that is not one of the notes.
 */
function breathSet(values, first, count) {
  const out = new Set()
  for (const value of values) {
    const number = Number(value)
    if (!Number.isInteger(number)) throw new Error(`breatheAfter: ${JSON.stringify(value)} is not a whole note number`)
    if (number < first || number >= first + count) {
      throw new Error(`breatheAfter: note ${number} is not being sung (the notes are ${first}-${first + count - 1})`)
    }
    out.add(number)
  }
  return out
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 1000) / 1000
}
