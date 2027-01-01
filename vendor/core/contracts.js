/**
 * The three contracts this plugin is built around.
 *
 * dclilt itself is deliberately small: a store, six model-facing tools and
 * (in the dsh adapter) a panel. Everything that touches an external format or
 * service sits behind one of three seams, and each seam is a single object with
 * a name, a capability description, and one behavioural method:
 *
 * | Seam | Direction | Built in | Extend when |
 * |---|---|---|---|
 * | {@link ScoreImporter} | bytes → candidates → notes | Standard MIDI File | adding MusicXML, USTX, SVP, or a project-file reader |
 * | {@link EditOperation} | notes → notes | transpose / shift / drop / setLyrics / setNotes / patchNotes / setText | adding quantize, legato, pitch-curve, harmony |
 * | {@link SynthProvider} | notes → audio | reference HTTP + mock | wiring a real singing service protocol |
 *
 * None of the three is imported by the others, and the core (storage, phrase
 * segmentation, tools, panel) knows only these shapes. Adding a format, an
 * operation or a service is a registration, never an edit to the core.
 *
 * @module svs/core/contracts
 */

/**
 * @typedef {object} SongNote
 * @property {number} midi MIDI note number.
 * @property {string} pitch Scientific pitch name, e.g. "C4".
 * @property {number} start Start in beats from the first sounded note.
 * @property {number} dur Duration in beats.
 * @property {string} [syllable] Lyric syllable carried by this note.
 * @property {string} [pinyin] Confirmed singing syllable cache for this note
 *   (zh pinyin, en syllable tokens, etc.); an internal storage field that is
 *   never sent to a provider verbatim — `singPayload` reads it into the
 *   requested syllable slot.
 * @property {string} [language] Per-note language override (short code, e.g. "en");
 *   absent means the song's default language. Only kept when it differs from
 *   the song language.
 *
 * This is the beat-note view used by importers, operations, compilation and
 * the panel. The stored song document is a neutral `ScoreDoc` (`score`), and
 * `core/document.js` projects between the two shapes.
 */

/**
 * One selectable line inside an imported file: a MIDI track+channel today, a
 * voice in a score file tomorrow.
 *
 * `id` is opaque to the core and to the panel. It is only ever handed back to
 * the same importer.
 *
 * @typedef {object} ScoreCandidate
 * @property {string} id Importer-defined identifier, stable within one import.
 * @property {string} label Human-facing row title, e.g. "track 2 · vocal".
 * @property {number} notes Number of notes on this line.
 * @property {string} low Lowest pitch name.
 * @property {string} high Highest pitch name.
 * @property {string} [medianPitch] Median pitch name.
 * @property {number} monophonicRatio 0-1 share of sounding time with one note.
 * @property {number} [chordShare] 0-1 share of note onsets that start a chord.
 * @property {number} [maxPolyphony] Largest number of notes sounding at once.
 * @property {number} density Notes per second.
 * @property {number} [meanBeats] Average note duration in beats.
 * @property {number} [longestGapBeats] Longest silence between notes, in beats.
 * @property {number} startBeat First sounded beat.
 * @property {number} [endBeat] Last sounded beat (note end).
 * @property {string} [preview] Opening pitch names, space-separated.
 * @property {boolean} [melodicName] Track name looks like a melody/lead/vocal name.
 * @property {boolean} [percussion] Channel 10 percussion line.
 * @property {number} lyrics Lyric events available in the source, 0 when none.
 * @property {string} [lyricSample] Opening lyric text, when the source carries lyrics.
 * @property {string} [rangeWarning] Set when the range is outside a typical singing voice.
 * @property {number} [program] GM program number, when the format has one.
 * @property {string} [programName] General MIDI instrument name for `program`.
 * @property {string} [name] Source track name, when the format has one.
 */

/**
 * The result of reading bytes, before a line is chosen.
 *
 * `import()` must not guess: it reports what exists. `materialize()` turns one
 * chosen candidate into singable notes, and is where format-specific
 * normalization (beat grid, lyric attachment, polyphony reduction) belongs.
 *
 * @typedef {object} ImportedScore
 * @property {string} format Short format id for diagnostics, e.g. "midi".
 * @property {{ bpm: number, meter: [number, number], durationSec: number, name?: string }} meta
 * @property {ScoreCandidate[]} candidates
 * @property {(candidateId: string, options: { transpose?: number }) => { notes: SongNote[], diagnostics?: string[] }} materialize
 */

/**
 * One importable file format.
 *
 * `sniff` decides whether this importer understands the bytes; it must be cheap
 * and must not throw. Importers are tried in registration order and the first
 * `sniff` that returns true wins, so a specific format must be registered before
 * a generic one.
 *
 * @typedef {object} ScoreImporter
 * @property {string} id Unique id, e.g. "midi".
 * @property {string} label Human-facing name, shown in the panel.
 * @property {string[]} extensions Extensions offered by the file picker, with the dot.
 * @property {(bytes: Uint8Array) => boolean} sniff
 * @property {(bytes: Uint8Array, options: { name?: string }) => ImportedScore} import
 */

/**
 * One edit operation over a resolved note range.
 *
 * `apply` receives a fresh copy of the notes and the resolved inclusive note
 * index range; it returns the whole note array. It must not mutate the song,
 * must not perform I/O, and must throw a readable message for invalid inputs —
 * the message reaches the model, so it has to say what was expected.
 *
 * @typedef {object} EditOperation
 * @property {string} kind Operation name used on the wire, e.g. "transpose".
 * @property {string} summary One line shown by `svs_capabilities`.
 * @property {string} fields Parameter names this operation reads, for documentation.
 * @property {(input: { notes: SongNote[], range: { first: number, last: number }, op: Record<string, any>, language?: string }) => SongNote[]} apply
 */

/**
 * One singing service.
 *
 * `synthesize` is the only required behaviour. `capabilities()` exists so the
 * panel and the tools can describe what the deployment can do without trying a
 * render.
 *
 * @typedef {object} SynthProvider
 * @property {string} id Unique id, e.g. "http".
 * @property {string} label Human-facing name.
 * @property {() => { voices?: string[], acceptsLyrics?: boolean, maxNotes?: number, notes?: string, pcm?: boolean }} capabilities
 *   `pcm` says the provider returns mono 16-bit PCM WAV, so a request may be
 *   rendered one segment at a time and joined.
 * @property {(request: SynthesisRequest, signal: AbortSignal) => Promise<SynthesisResult>} synthesize
 * @property {(request: SynthesisRequest, signal?: AbortSignal) => Promise<number[]>} [predictDurations]
 *   Predict per-phoneme durations in seconds for a request carrying
 *   `phonemeState` (same order and length as `phonemeState.phonemes`, rests
 *   included). Absent means this service cannot predict phoneme durations.
 * @property {(request: SynthesisRequest) => string} [cacheKey] Identity of the
 *   render inputs the provider resolves from its own settings (endpoint, engine,
 *   voicebank, speaker). Two requests with the same request, provider and
 *   cacheKey produce the same audio, so a cache may key on it; absent means the
 *   provider id alone is enough.
 * @property {(signal?: AbortSignal) => Promise<object>} [usage] Report the
 *   account's quota and usage; absent means this service cannot answer "how
 *   much is left" (only DCsynth implements it).
 * @property {(request: { lines: string[], intent?: object, seed?: number, melody?: string }, signal?: AbortSignal) => Promise<object>} [generateMelody]
 *   Generate one section's melody from Chinese lyric lines and intent; returns
 *   `{ score, seed, meta, warnings }`. Absent means this service cannot compose melody.
 * @property {boolean} [configured] Whether it can serve requests now; defaults to true.
 */

/**
 * @typedef {object} SynthesisRequest
 * @property {import('./compile.js').CompiledNote[]} notes A gap-free sequence: each note starts where the
 *   previous one ends, so the durations add up to the length of the score. Silence between the notes of
 *   the song is written as explicit `SP` notes by the compiler. Each note's `syllable` is one phonetic
 *   syllable supplied by the caller, never a hanzi for G2P.
 * @property {string} lyrics The syllable sequence, space-separated, one token per note.
 * @property {number} bpm
 * @property {[number, number]} meter
 * @property {string} [voice] Voicebank id for providers that use one (e.g. DCsynth singer).
 * @property {string} [language] Request-level lyric language (short code, e.g. "zh", "en");
 *   omitted lets the provider pick the voicebank's default language. A note's
 *   own `language` overrides it for that note (mixed-language singing).
 * @property {{ rests: number, breaths: number, shortened: number }} [timing] What the compiler inserted or cut short.
 * @property {{ first: number, last: number }[]} [segments] Where the request may be cut, as inclusive
 *   ranges of `notes`. The rest between two ranges is not sent to the service: the
 *   caller writes that silence itself. A single range, or none, goes out as one request.
 * @property {string[]} [warnings] What the caller should know about the score; absent when there is nothing.
 */

/**
 * @typedef {object} SynthesisResult
 * @property {string} [url] Service-hosted audio; returned to the model as-is.
 * @property {Uint8Array} [bytes] Inline audio, stored under `media/`.
 * @property {string} [format] Extension for inline audio, default "mp3".
 * @property {number} [seconds] Reported duration; estimated when absent.
 * @property {number} [scoreSeconds] The part of a joined render that covers
 *   the score itself, without the lead and tail rests added at its edges.
 */

/* ---------------------------------------------------------------- validation */

/**
 * @param {unknown} value
 * @param {string} label
 * @returns {asserts value is Record<string, any>}
 */
function requireObject(value, label) {
  if (value === null || typeof value !== 'object') throw new TypeError(`${label} must be an object`)
}

/**
 * @param {unknown} value
 * @param {string} label
 */
function requireText(value, label) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${label} must be a non-empty string`)
}

/**
 * Reject an importer that cannot satisfy the contract.
 *
 * Registration is a same-process typed boundary, so this validates shape only —
 * it exists to turn a wrong registration into a loud failure at load instead of
 * a confusing one during a later import.
 *
 * @param {ScoreImporter} importer
 * @throws {TypeError} When a required member is missing or has the wrong type.
 */
export function assertImporter(importer) {
  requireObject(importer, 'importer')
  requireText(importer.id, 'importer.id')
  requireText(importer.label, 'importer.label')
  if (!Array.isArray(importer.extensions) || importer.extensions.length === 0) {
    throw new TypeError(`importer ${importer.id}: extensions must be a non-empty array`)
  }
  for (const extension of importer.extensions) requireText(extension, `importer ${importer.id}: extension`)
  if (typeof importer.sniff !== 'function') throw new TypeError(`importer ${importer.id}: sniff must be a function`)
  if (typeof importer.import !== 'function') throw new TypeError(`importer ${importer.id}: import must be a function`)
}

/**
 * Reject an operation that cannot satisfy the contract.
 * @param {EditOperation} operation
 * @throws {TypeError} When a required member is missing or has the wrong type.
 */
export function assertOperation(operation) {
  requireObject(operation, 'operation')
  requireText(operation.kind, 'operation.kind')
  if (!/^[a-z][a-zA-Z0-9]*$/.test(operation.kind)) {
    throw new TypeError(`operation ${operation.kind}: kind must be lowerCamelCase`)
  }
  requireText(operation.summary, `operation ${operation.kind}: summary`)
  if (!Array.isArray(operation.fields)) throw new TypeError(`operation ${operation.kind}: fields must be an array`)
  if (typeof operation.apply !== 'function') throw new TypeError(`operation ${operation.kind}: apply must be a function`)
}

/**
 * Reject a synth provider that cannot satisfy the contract.
 * @param {SynthProvider} provider
 * @throws {TypeError} When a required member is missing or has the wrong type.
 */
export function assertSynth(provider) {
  requireObject(provider, 'synth')
  requireText(provider.id, 'synth.id')
  requireText(provider.label, 'synth.label')
  if (typeof provider.synthesize !== 'function') throw new TypeError(`synth ${provider.id}: synthesize must be a function`)
  if (provider.predictDurations !== undefined && typeof provider.predictDurations !== 'function') {
    throw new TypeError(`synth ${provider.id}: predictDurations must be a function when present`)
  }
  if (provider.cacheKey !== undefined && typeof provider.cacheKey !== 'function') {
    throw new TypeError(`synth ${provider.id}: cacheKey must be a function when present`)
  }
  if (provider.capabilities !== undefined && typeof provider.capabilities !== 'function') {
    throw new TypeError(`synth ${provider.id}: capabilities must be a function when present`)
  }
  if (provider.usage !== undefined && typeof provider.usage !== 'function') {
    throw new TypeError(`synth ${provider.id}: usage must be a function when present`)
  }
  if (provider.generateMelody !== undefined && typeof provider.generateMelody !== 'function') {
    throw new TypeError(`synth ${provider.id}: generateMelody must be a function when present`)
  }
}

/**
 * Validate what an importer returned before the core stores it.
 *
 * This is a boundary worth checking: an importer is an extension point, and a
 * malformed candidate would otherwise surface as an empty panel row or a
 * half-stored song.
 *
 * @param {ImportedScore} imported
 * @param {string} importerId
 * @returns {ImportedScore}
 * @throws {TypeError} When a candidate is malformed.
 */
export function assertImported(imported, importerId) {
  requireObject(imported, `import(${importerId}) result`)
  if (!Array.isArray(imported.candidates) || imported.candidates.length === 0) {
    throw new TypeError(`importer ${importerId}: a file must yield at least one candidate`)
  }
  if (typeof imported.materialize !== 'function') throw new TypeError(`importer ${importerId}: materialize must be a function`)
  requireObject(imported.meta, `importer ${importerId}: meta`)
  for (const candidate of imported.candidates) {
    requireObject(candidate, `importer ${importerId}: candidate`)
    requireText(candidate.id, `importer ${importerId}: candidate.id`)
    requireText(candidate.label, `importer ${importerId}: candidate.label`)
    for (const key of ['notes', 'monophonicRatio', 'density', 'startBeat', 'lyrics']) {
      if (typeof candidate[key] !== 'number' || Number.isNaN(candidate[key])) {
        throw new TypeError(`importer ${importerId}: candidate ${candidate.id} needs a numeric ${key}`)
      }
    }
    requireText(candidate.low, `importer ${importerId}: candidate ${candidate.id} low`)
    requireText(candidate.high, `importer ${importerId}: candidate ${candidate.id} high`)
  }
  return imported
}

/**
 * Validate notes returned by `materialize` or an operation.
 * @param {unknown} notes
 * @param {string} label
 * @returns {SongNote[]}
 * @throws {TypeError} When a note is malformed.
 */
export function assertNotes(notes, label) {
  if (!Array.isArray(notes)) throw new TypeError(`${label}: notes must be an array`)
  for (const note of notes) {
    requireObject(note, `${label}: note`)
    if (typeof note.midi !== 'number' || !Number.isFinite(note.midi)) throw new TypeError(`${label}: note.midi must be a number`)
    if (typeof note.start !== 'number' || !Number.isFinite(note.start)) throw new TypeError(`${label}: note.start must be a beat number`)
    if (typeof note.dur !== 'number' || !Number.isFinite(note.dur) || note.dur <= 0) throw new TypeError(`${label}: note.dur must be a positive beat count`)
    if (typeof note.pitch !== 'string') throw new TypeError(`${label}: note.pitch must be a string`)
    if (note.syllable !== undefined && typeof note.syllable !== 'string') throw new TypeError(`${label}: note.syllable must be a string when present`)
  }
  return notes
}