/**
 * The model-facing tool catalog, platform neutral.
 *
 * Three tools: one command line for the library (`svs`), and the two rendering
 * tools (`svs_edit`, `svs_sing`) that wait for a real singing protocol. Each
 * entry is plain data plus `execute(args, context)` and `render(value)`.
 *
 * Schemas are standard JSON Schema (`required: [...]`); adapters translate to
 * their dialect. See `dsh-schema.js` for the one dialect that needs it.
 *
 * @module svs/core/tools
 */

import { runCli } from './cli.js'
import * as store from './library.js'
import { createPhraseCache } from './phrase-cache.js'
import { applyOps, singPayload } from './score.js'
import { renderTimeline } from './timeline.js'

export { MAX_TITLE } from './library.js'

/** How long a sing call blocks before answering "pending". */
const DEFAULT_SING_WAIT_MS = 20_000

/**
 * Build the catalog.
 * @param {{ service: import('./service.js').SvsService, jobs: ReturnType<typeof import('./jobs.js').createJobs>, mediaUrl?: (name: string) => string, phrases?: ReturnType<typeof createPhraseCache> }} options
 *   `phrases` lets a retry reuse phrases that already rendered; one per tool
 *   set, so it lives as long as the host keeps this catalog.
 * @returns {object[]} Tools, in a stable order.
 */
export function createTools({ service, jobs, mediaUrl, phrases = createPhraseCache() }) {
  return [
    cliTool(service),
    editTool(service),
    singTool({ service, jobs, mediaUrl, phrases }),
  ]
}

/**
 * Dispatch one tool by name — the single entry point every adapter shares.
 * @param {object[]} tools
 * @param {string} name
 * @param {object} args
 * @param {{ signal?: AbortSignal, onSettled?: (value: object) => void }} [context]
 * @returns {Promise<any>}
 */
export function dispatch(tools, name, args, context = {}) {
  const tool = tools.find((candidate) => candidate.name === name)
  if (tool === undefined) {
    throw new Error(`unknown svs tool ${JSON.stringify(name)} (available: ${tools.map((entry) => entry.name).join(', ')})`)
  }
  return tool.execute(args ?? {}, context)
}

/* ---------------------------------------------------------------------- svs */

function cliTool(service) {
  return {
    name: 'svs',
    description: 'The song library, as a command line. Start with "svs help" — it prints the grammar. '
      + 'Typical commands: "song list", "song show <id>", "song rename <id> <title>", "song intro <id> <text>", '
      + '"song copy <id>", "song breaks <id> 5,9", "song delete <id> --yes", "lyrics show <id> [--lines 1,3-5]", '
      + '"lyrics update <id>" (blocks on stdin), "notes show <id> [--lines 1,3-5]", '
      + '"annotations show/add/update/remove/clear". '
      + 'Lines are 1-based; "--json" gives machine-readable output.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['command'],
      properties: {
        command: { type: 'string', description: 'One command line, e.g. "song list" or "lyrics show sq_1a2b3c --lines 2".' },
        input: { type: 'string', description: 'stdin for "lyrics update": one "# START_UPDATE <line>" … "# END_UPDATE" block per line.' },
      },
    },
    output: {
      type: 'object', additionalProperties: false, required: ['output'],
      properties: { output: { type: 'string' } },
    },
    execute(args) {
      return runCli(String(args.command ?? ''), typeof args.input === 'string' ? args.input : undefined, { service })
    },
    render: (value) => value.output,
  }
}

/* --------------------------------------------------------------------- edit */

function editTool(service) {
  return {
    name: 'svs_edit',
    description: 'Create a non-destructive variant of a learned song. Operations apply in order and each range refers to '
      + 'the score as the previous operation left it; the original song is never modified. Lines are 1-based. '
      + 'Call "svs caps" for the operations this installation supports.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['songId', 'ops'],
      properties: {
        songId: { type: 'string', description: 'Song id from "svs song list".' },
        ops: {
          type: 'array',
          description: 'Ordered operations. Example: [{"kind":"transpose","range":"p4..p7","semitones":-2}].',
          items: { type: 'object', additionalProperties: true },
        },
        name: { type: 'string', description: 'Short label for the variant, shown when listing variants.' },
      },
    },
    output: {
      type: 'object', additionalProperties: false, required: ['variantId', 'name', 'notes', 'lines'],
      properties: {
        variantId: { type: 'string' },
        name: { type: 'string' },
        notes: { type: 'integer' },
        lines: { type: 'integer' },
      },
    },
    execute(args) {
      if (!Array.isArray(args.ops) || args.ops.length === 0) throw new Error('ops must contain at least one operation')
      const song = store.requireSong(args.songId)
      const edited = applyOps(service, song, args.ops)
      const variantId = `v${(song.variants ?? []).length + 1}`
      const label = args.name === undefined || args.name.trim() === '' ? variantId : args.name.trim().slice(0, store.MAX_TITLE)
      store.addVariant(song.id, { id: variantId, name: label, ops: args.ops, createdAt: new Date().toISOString() })
      return { variantId, name: label, notes: edited.notes.length, lines: edited.lines.length }
    },
    render: (value) => `Variant ${value.variantId} "${value.name}" created (${value.notes} notes, ${value.lines} lines).`,
  }
}

/* --------------------------------------------------------------------- sing */

function singTool({ service, jobs, mediaUrl, phrases }) {
  return {
    name: 'svs_sing',
    description: 'Sing a learned song or one of its variants, one line at a time. Requires "lines": one entry per '
      + 'line of the sung range, {"line": 3, "syllables": "wan feng chuan guo"}, with exactly one toneless pinyin '
      + 'syllable per note of that line (a hanzi is refused). "svs lyrics show" prints the line numbers and each '
      + 'line\'s note count, so transliterate the text yourself: the synth API receives the tokens verbatim and '
      + 'never converts characters. A variant is segmented by its own edits, so read its lines with "svs lyrics show '
      + '<songId> --variant <variantId>" before singing it. The silence between notes is kept for you, so never add '
      + 'a token for it: write SP to silence one note and AP to make one note a breath. Optional "breatheAfter" '
      + 'lists note numbers to breathe after, in the silence that follows them. Returns playable audio when the '
      + 'render finishes inside the wait budget; a slow render answers "pending" with a jobId and finishes in the '
      + 'background, so call again with that jobId to collect it. Do not poll in a loop: the installation may '
      + 'notify you instead. Line annotations printed by "svs lyrics show" are hints for your own pinyin, breath '
      + 'and range choices; they are never sent to the singing service. A variant has no annotations of its own, '
      + 'so read the base song without --variant before singing one.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        songId: { type: 'string', description: 'Song id from "svs song list". Required unless jobId is given.' },
        variantId: { type: 'string', description: 'Variant id from svs_edit; omit to sing the base song.' },
        range: { type: 'string', description: 'Line range "all" (default), "p4" or "p4..p7" (1-based).' },
        lines: {
          type: 'array',
          description: 'One entry per line of "range", each holding one syllable per note of that line.',
          items: {
            type: 'object', additionalProperties: false, required: ['line', 'syllables'],
            properties: {
              line: { type: 'integer', description: '1-based line number, as "svs lyrics show" prints it.' },
              syllables: { type: 'string', description: 'Space-separated pinyin syllables, one per note of that line; SP silences a note, AP makes it a breath.' },
            },
          },
        },
        breatheAfter: {
          type: 'array',
          description: 'Note numbers (as "svs lyrics show" marks them) after which the singer takes a breath, in the silence that follows. Each needs at least 0.15 s of silence.',
          items: { type: 'integer' },
        },
        voice: { type: 'string', description: 'Voicebank id; defaults to the configured voice.' },
        jobId: { type: 'string', description: 'Collect a render that answered "pending" earlier.' },
      },
    },
    output: {
      oneOf: [
        {
          type: 'object', additionalProperties: false, required: ['status', 'title', 'notes', 'seconds', 'provider'],
          properties: {
            status: { type: 'string', const: 'ready' },
            title: { type: 'string' },
            notes: { type: 'integer' },
            seconds: { type: 'number' },
            provider: { type: 'string' },
            rests: { type: 'integer', description: 'Silence that was rendered as rests; absent when there was none.' },
            breaths: { type: 'integer', description: 'Breaths that were rendered; absent when there were none.' },
            warning: { type: 'string', description: 'Something to know about this render, such as audio shorter than the score.' },
            url: { type: 'string' },
            file: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId'],
          properties: {
            status: { type: 'string', const: 'pending' },
            jobId: { type: 'string' },
            etaSeconds: { type: 'integer' },
            hint: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'error'],
          properties: {
            status: { type: 'string', const: 'failed' },
            error: { type: 'string' },
          },
        },
      ],
    },
    async execute(args, context = {}) {
      if (typeof args.jobId === 'string' && args.jobId !== '') return statusOf(jobs, args.jobId)
      if (typeof args.songId !== 'string' || args.songId === '') {
        throw new Error('svs_sing needs either songId (start a render) or jobId (collect one that answered pending)')
      }
      const hasLines = Array.isArray(args.lines) && args.lines.length > 0
      const flat = typeof args.syllables === 'string' && args.syllables.trim() !== ''
      if (!hasLines && !flat) {
        throw new Error('svs_sing needs "lines": one entry per line of the sung range, like '
          + '[{"line":2,"syllables":"wan feng chuan guo"}], with exactly one pinyin syllable per note of that line '
          + '(SP silences a note, AP makes it a breath); run "svs lyrics show <songId>" for the line numbers and note counts')
      }

      const config = store.readConfig()
      const { song, notes, lines } = loadScore(service, args.songId, args.variantId)
      const provider = service.resolveSynth(config.synthProvider)
      const voice = args.voice ?? (config.defaultVoice === '' ? undefined : config.defaultVoice)
      const singer = config.dcsynthSinger || ''
      const request = singPayload(song, notes, lines, {
        range: args.range,
        ...(hasLines ? { lyrics: args.lines } : { syllables: args.syllables }),
        ...(args.breatheAfter === undefined ? {} : { breatheAfter: args.breatheAfter }),
        ...(provider.id === 'dcsynth' && singer !== '' ? { voice: singer } : voice === undefined ? {} : { voice }),
      })
      const key = [song.id, args.variantId ?? '', args.range ?? 'all', voice ?? '', provider.id, request.notes.length, request.bpm, request.lyrics].join('|')
      // The compiler's rests and breaths are part of the request but not of the
      // song the caller wrote lyrics for, so they are counted and reported apart.
      const sung = request.notes.filter((note) => note.role === 'sing').length
      const rests = request.notes.filter((note) => note.role === 'rest').length
      const breaths = request.notes.filter((note) => note.role === 'breath').length
      const meta = { title: song.title, notes: sung, rests, breaths, etaSeconds: estimateSeconds(request), warnings: request.warnings ?? [] }

      const job = jobs.start({
        key,
        run: async (signal) => ({ ...meta, ...(await render(provider, request, signal, mediaUrl, config, phrases)) }),
      })

      const wait = await job.wait({ timeoutMs: waitBudget(config), signal: context.signal })
      if (wait && job.status === 'ready') return readyOf(job.value)
      if (wait && job.status === 'failed') return { status: 'failed', error: job.error?.message ?? 'render failed' }

      // Still running: hand the caller a handle and let the adapter decide how
      // to announce the result. The job owns its own signal, so this wait is
      // unaffected by the tool call ending.
      if (typeof context.onSettled === 'function') {
        const notify = context.onSettled
        void job.wait().then(() => {
          if (job.status === 'ready') notify(readyOf(job.value))
        }).catch(() => {})
      }
      return { status: 'pending', jobId: job.id, etaSeconds: meta.etaSeconds, hint: 'The render continues in the background; it will be delivered when ready.' }
    },
    render: renderSing,
  }
}

/**
 * @param {{ get: (id: string) => any }} jobs
 * @param {string} id
 * @returns {any} Ready, pending or failed.
 */
function statusOf(jobs, id) {
  const job = jobs.get(id)
  if (job === undefined) {
    throw new Error(`No render job ${JSON.stringify(id)} is still around. Start a new one with svs_sing songId.`)
  }
  if (job.status === 'ready') return readyOf(job.value)
  if (job.status === 'failed') return { status: 'failed', error: job.error?.message ?? 'render failed' }
  return { status: 'pending', jobId: job.id, hint: 'Still rendering; it will be delivered when ready.' }
}

/**
 * @param {object} job The render result: title, notes, rests, breaths, etaSeconds, warnings and the synth output.
 * @returns {object} Ready result without the internal estimate.
 */
function readyOf(job) {
  return {
    status: 'ready',
    title: job.title,
    notes: job.notes,
    seconds: job.seconds,
    provider: job.provider,
    ...(job.rests ? { rests: job.rests } : {}),
    ...(job.breaths ? { breaths: job.breaths } : {}),
    ...(job.warning === undefined ? {} : { warning: job.warning }),
    ...(job.url === undefined ? {} : { url: job.url }),
    ...(job.file === undefined ? {} : { file: job.file }),
  }
}

/**
 * Ask the provider for audio and put the bytes where the base can serve them.
 *
 * Whatever the compiler had to say about the score travels with the result, and
 * so does one check on the audio: a render shorter than the score lost time
 * somewhere, which is the one way a service can accept a correct sequence and
 * still return the wrong song.
 *
 * @param {import('./contracts.js').SynthProvider} provider
 * @param {import('./contracts.js').SynthesisRequest} request
 * @param {AbortSignal} signal
 * @param {((name: string) => string) | undefined} mediaUrl
 * @param {{ synthConcurrency?: number, synthRetries?: number }} [config]
 * @param {{ get(signature: string): any, set(signature: string, result: any): void }} [phrases]
 * @returns {Promise<{ seconds: number, provider: string, url?: string, file?: string, warning?: string }>}
 */
async function render(provider, request, signal, mediaUrl, config = {}, phrases) {
  const result = await renderTimeline(provider, request, signal, {
    concurrency: config.synthConcurrency,
    retries: config.synthRetries,
    ...(phrases === undefined ? {} : { cache: phrases }),
  })
  const seconds = result.seconds ?? estimateSeconds(request)
  const warnings = [...(request.warnings ?? [])]
  const short = shortAudioWarning(request, result.scoreSeconds ?? seconds)
  if (short !== undefined) warnings.push(short)
  const warning = warnings.length === 0 ? {} : { warning: warnings.join(' ') }
  if (result.url !== undefined) {
    return { url: result.url, seconds, provider: provider.id, ...warning }
  }
  if (result.bytes === undefined) throw new Error(`synth provider ${provider.id} returned neither a URL nor audio bytes`)
  const media = store.putMedia(result.bytes, result.format ?? 'mp3')
  return {
    seconds,
    provider: provider.id,
    file: media.file,
    ...(mediaUrl === undefined ? {} : { url: mediaUrl(media.name) }),
    ...warning,
  }
}

/** A render may end this much earlier than the score before it counts as short. */
const SHORT_AUDIO_SECONDS = 0.5
/** …or this share of the score, whichever is larger. */
const SHORT_AUDIO_SHARE = 0.1

/**
 * @param {import('./contracts.js').SynthesisRequest} request
 * @param {number | undefined} seconds Duration of the audio that covers the
 *   score itself; the lead and tail rests a joined render adds are excluded.
 * @returns {string | undefined} A warning when the audio is shorter than the score.
 */
function shortAudioWarning(request, seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return undefined
  const expected = estimateSeconds(request)
  if (seconds + Math.max(SHORT_AUDIO_SECONDS, expected * SHORT_AUDIO_SHARE) >= expected) return undefined
  return `the audio covers ${seconds.toFixed(1)}s of the ${expected.toFixed(1)}s score, so the service may have dropped rests`
}

/**
 * @param {import('./contracts.js').SynthesisRequest} request
 * @returns {number} Estimated duration in seconds.
 */
function estimateSeconds(request) {
  const end = request.notes.reduce((max, note) => Math.max(max, note.start + note.dur), 0)
  return Math.round(((end * 60) / Math.max(1, request.bpm)) * 10) / 10
}

/**
 * @param {{ singWaitMs?: number }} config
 * @returns {number} Blocking budget for one svs_sing call.
 */
function waitBudget(config) {
  return Number.isFinite(config.singWaitMs) ? Math.max(0, Number(config.singWaitMs)) : DEFAULT_SING_WAIT_MS
}

/* ------------------------------------------------------------------ helpers */

/**
 * Load a song plus the notes for an optional variant.
 * @param {import('./service.js').SvsService} service
 * @param {string} songId
 * @param {string | undefined} variantId
 * @returns {{ song: object, notes: object[], lines: object[], variant: object | undefined }}
 */
function loadScore(service, songId, variantId) {
  const song = store.requireSong(songId)
  const variant = store.findVariant(song, variantId)
  if (variantId !== undefined && variant === undefined) {
    throw new Error(`Song ${songId} has no variant ${JSON.stringify(variantId)}; run "svs song show ${songId}" to list variants.`)
  }
  if (variant === undefined) return { song, notes: song.notes, lines: song.lines, variant }
  const edited = applyOps(service, song, variant.ops)
  return { song, notes: edited.notes, lines: edited.lines, variant }
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderSing(value) {
  if (value.status === 'ready') {
    const where = value.url === undefined ? (value.file === undefined ? '' : ` (${value.file})`) : `: ${value.url}`
    const rests = value.rests === undefined ? '' : `, ${value.rests} rest${value.rests === 1 ? '' : 's'}`
    const breaths = value.breaths === undefined ? '' : `, ${value.breaths} breath${value.breaths === 1 ? '' : 's'}`
    const warning = value.warning === undefined ? '' : `\nWarning: ${value.warning}`
    return `${value.title} — ${value.seconds.toFixed(1)}s, ${value.notes} notes${rests}${breaths} via ${value.provider}${where}${warning}`
  }
  if (value.status === 'pending') {
    return `Still rendering (job ${value.jobId}${value.etaSeconds === undefined ? '' : `, about ${value.etaSeconds}s`}); it will be delivered when ready. Collect it with svs_sing jobId=${value.jobId}.`
  }
  return `Rendering failed: ${value.error}`
}
