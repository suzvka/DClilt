/**
 * The model-facing tool catalog, platform neutral.
 *
 * Six tools: one command line for the song library (`svs` — query, import,
 * audio, guide, usage), the render tool `svs_sing` (sings a library song or the
 * session canvas), the section melody generator `svs_melody` (writes its output
 * onto the session canvas, not the library), `svs_canvas` (canvas draft
 * lifecycle: load/undo/clear/save), and the editor pair `canvas_read` /
 * `canvas_edit` (read the source sheet; edit it by exact string replacement).
 * Each entry is plain data plus `execute(args, context)` and `render(value)`.
 * `context.session` is the host-level session id used to isolate canvases
 * between conversations.
 *
 * Schemas are standard JSON Schema (`required: [...]`); adapters translate to
 * their dialect. See `dsh-schema.js` for the one dialect that needs it.
 *
 * @module svs/core/tools
 */

import { createHash } from 'node:crypto'
import { normalizeArgv, parseTokens, readyOf, runCli, tokenize } from './cli.js'
import * as store from './library.js'
import { createPhraseCache } from './phrase-cache.js'
import { applyOps, singPayload } from './score.js'
import { renderTimeline } from './timeline.js'
import { activeConnection } from './providers.js'
import { DEFAULT_LANGUAGE, parseLanguageCode } from './languages.js'
import { MELODY_MOODS, MELODY_SECTIONS, buildMelodySong, prepareMelodyInput } from './melody.js'
import {
  applyCanvasTextEdits, applySyllableCache, canvasLines, canvasSyllables, canvasToSongRecord,
  createCanvas, loadSongIntoCanvas, normalizeSession, placeMelodyOnCanvas, pushSnapshot,
  readCanvas, renderCanvasView, requireCanvas, sessionKey, undoCanvas, writeCanvas,
} from './canvas.js'

export { MAX_TITLE } from './library.js'

/**
 * Build the catalog.
 * @param {{ service: import('./service.js').SvsService, jobs: ReturnType<typeof import('./jobs.js').createJobs>, mediaUrl?: (name: string) => string, phrases?: ReturnType<typeof createPhraseCache> }} options
 *   `phrases` lets a retry reuse phrases that already rendered; one per tool
 *   set, so it lives as long as the host keeps this catalog.
 * @returns {object[]} Tools, in a stable order.
 */
export function createTools({ service, jobs, mediaUrl, phrases = createPhraseCache() }) {
  return [
    cliTool({ service, jobs, mediaUrl }),
    singTool({ service, jobs, mediaUrl, phrases }),
    melodyTool({ service }),
    canvasTool({ service }),
    canvasReadTool(),
    canvasEditTool(),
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

function cliTool({ service, jobs, mediaUrl }) {
  return {
    name: 'svs',
    description: `歌曲库只读查询与管理命令行。command = 单行命令（无 "svs" 前缀）；完整语法：svs help。id/歌名处可写精确或不歧义的前缀。
【唱曲库里的歌（不改词不改音）】先 "song brief <id 或歌名>" 拿每行歌词/音符数/静音、range 与每行音节数、可换气音符号，再直接调 svs_sing。
【获取音频】合成完成唤醒后或用户索要音频时，用 "audio <jobId>"（可选 --mode voice 发语音或 --mode file 发文件）找回或发送已合成音频。
【创作与一切修改】请走画布环境：写新旋律用 svs_melody（直接写画布、不入库），查看画布源文本用 canvas_read，改音高/时值/休止/词/移调用 canvas_edit，修改已有曲目先用 svs_canvas 的 load 把曲目载入画布再改，最后 svs_canvas save 入库。本工具的 edit / compose / lyrics update 已收敛到画布，调用会被拒绝并指引画布用法。
【曲库管理】song list、song rename <id> <新名>、song intro <id> "<简介>"（省略=清空）、song delete <id> --yes、annotations 标注管理、import analyze/learn 学新歌入库；查合成配额用 "usage"；其它语法用 "help" 查全文。
【技能库】guide list 列出内置与用户技能；guide <name> 读正文（如 guide compose 读段落创作与画布指南）。
【输出】默认文本足够；--json 仅在需要精确解析结构时用。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['command'],
      properties: {
        command: { type: 'string', description: '如 "song brief sq_1a2b3c"、"audio j_xxx --mode voice"、"guide compose"、"song list"、"usage"、"import analyze ..."。' },
        input: { type: 'string', description: '部分命令的 stdin 文本（如 import 相关输入）；创作/改词/改音不用此参数，请用画布工具。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false, required: ['output'],
      properties: { output: { type: 'string' } },
    },
    execute(args) {
      const command = String(args.command ?? '')
      const { positional } = parseTokens(normalizeArgv(tokenize(command)))
      const blocked = positional[0] === 'edit' || positional[0] === 'compose'
        || (positional[0] === 'lyrics' && positional[1] === 'update')
      if (blocked) {
        throw new Error('修改统一在画布上进行（本次命令未执行）：创作新乐段直接用 svs_melody 写进画布；修改已有曲目先用 svs_canvas({ action: "load", songId: "<曲目id或歌名>" }) 载入画布，再用 canvas_read 查看源文本、用 canvas_edit 的 old_string/new_string（或 transpose/shift）修改；满意后用 svs_canvas({ action: "save" }) 另存入库。')
      }
      return runCli(command, typeof args.input === 'string' ? args.input : undefined, { service, jobs, mediaUrl })
    },
    render: (value) => value.output,
  }
}

/* --------------------------------------------------------------------- sing */

function singTool({ service, jobs, mediaUrl, phrases }) {
  return {
    name: 'svs_sing',
    description: `异步提交演唱任务。通常返回 pending + jobId，命中缓存时直接返回 ready；合成完成或失败时宿主会主动唤醒通知，请勿轮询。
两种来源二选一：唱曲库已有歌曲传 songId（lines 给 range 内每行音节）；唱当前会话画布上的创作草稿传 canvas: true（songId 省略；lines 只需给要新指定拼音的行，其余行自动复用上次唱过的拼音缓存；新画布还没唱过时各行都没有缓存，需传全部要唱的行）。
zh 语言写无声调拼音（拒汉字，多音字由你判断读音）；拖音续音符 "-" 默认不用写：每行只写发声位（非 "-" 槽位）的音节即可，系统按该行已有拖音结构原位补 "-"；也可写满每音一个（含 "-"）以改变拖音位置；en 写英文音节；SP 占一个音符渲染为休止，AP 为气口。句间静音自动处理。
行号、每行音符数与 range：曲库歌见 "svs song brief <songId>"；画布用 canvas_read 查看源文本（每行 "@起拍 [标签] | 音: 音高:时值 与 R 休止 | 词: token"，「词」与「音」去掉 R 后的音符一一对应，拖音位写 "-"）。
音频通过 svs 的 "audio <jobId>"（可选 --mode voice|file）获取或发送。`,
    parameters: {
      type: 'object', additionalProperties: false, required: [],
      properties: {
        songId: { type: 'string', description: '曲库歌曲 id 或歌名（精确或不歧义的前缀）；与 canvas: true 二选一。' },
        canvas: { type: 'boolean', description: 'true = 唱当前会话的画布（创作/微调中的草稿，与 songId 二选一）。此时 lines 只需给改过或尚未缓存拼音的行，其余行复用已缓存的拼音；画布还没唱过时各行都无缓存，需传全部行。' },
        variantId: { type: 'string', description: '曲库歌曲的变体 id（仅唱曲库歌曲时可用；省略=唱原曲）。' },
        range: { type: 'string', description: '"all"|"p4"|"p4..p7"，1-based；省略=按 lines 覆盖的行推断（唱画布且未给 lines 时唱整张画布）。' },
        lines: {
          type: 'array',
          description: '唱曲库歌曲：range 内每行一项；每行音节数可等于该行发声位数（非 "-" 槽位，系统原位补 "-"），也可写满该行音符数（含 "-"，可指定拖音位置）——两数见 "svs song brief" 每行的 notes/slots。唱画布（canvas:true）：只需给想新指定音节（或没有拼音缓存）的行，其余行自动复用上次唱过的拼音。',
          items: {
            type: 'object', additionalProperties: false, required: ['line', 'syllables'],
            properties: {
              line: { type: 'integer', description: '1-based 行号，同 "svs song brief" 编号。' },
              syllables: { type: 'string', description: '空格分隔；按该行有效 language 书写：zh 为无声调拼音（汉字被拒），en 为英文音节（一音符一音节，多音节词拆开）；可只写该行发声位（非 "-" 槽位）的音节（系统按该行已有拖音结构自动原位补 "-"），或写满每音一个并用 "-" 指定拖音；SP 占一个音符渲染为休止，AP 占一个音符渲染为气口；音符间静默已自动处理，无需额外 token。' },
              language: { type: 'string', description: '可选。该行歌词语言短码（如 zh、en），覆盖请求级 language；用于一句一语言的混唱。' },
            },
          },
        },
        breatheAfter: {
          type: 'array',
          description: '换气位置的音符号，只能取 "svs song brief" 末行 breathe 列出的值；不可用的位置在送唱前即被拒绝。',
          items: { type: 'integer' },
        },
        language: { type: 'string', description: '可选。本次请求的歌词语言短码（如 zh、en），省略时用歌曲默认语言；须为所选声库支持的演唱语言；书写规则见 syllables。' },
      },
    },
    output: {
      oneOf: [
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId', 'title', 'notes', 'seconds', 'provider'],
          properties: {
            status: { type: 'string', const: 'ready' },
            jobId: { type: 'string', description: '任务 id，用于 svs 的 "audio <jobId>" 获取或发送音频。' },
            title: { type: 'string', description: '歌曲标题。' },
            notes: { type: 'integer', description: '演唱音符数。' },
            seconds: { type: 'number', description: '音频时长（秒）。' },
            provider: { type: 'string', description: '合成服务 id。' },
            rests: { type: 'integer', description: '渲染为休止的静默数。' },
            breaths: { type: 'integer', description: '渲染出的气口数。' },
            warning: { type: 'string', description: '渲染提示，如音频短于谱面。' },
            url: { type: 'string', description: '音频 URL。' },
            file: { type: 'string', description: '本地音频文件路径。' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId'],
          properties: {
            status: { type: 'string', const: 'pending' },
            jobId: { type: 'string', description: '任务 id，用于 svs 的 "audio <jobId>" 获取或发送音频。' },
            title: { type: 'string', description: '歌曲标题。' },
            notes: { type: 'integer', description: '演唱音符数。' },
            rests: { type: 'integer', description: '渲染为休止的静默数。' },
            breaths: { type: 'integer', description: '渲染出的气口数。' },
            etaSeconds: { type: 'number', description: '预计剩余秒数。' },
            hint: { type: 'string', description: '给调用方的提示。' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'error'],
          properties: {
            status: { type: 'string', const: 'failed' },
            jobId: { type: 'string', description: '任务 id。' },
            title: { type: 'string', description: '歌曲标题。' },
            error: { type: 'string', description: '失败原因。' },
          },
        },
      ],
    },
    async execute(args, context = {}) {
      const canvasMode = args.canvas === true
      let song, notes, lines, variantId, range, syllableInput
      let canvasState = null
      let cacheUpdates = null

      if (canvasMode) {
        if (optionalText(args.songId) !== undefined || optionalText(args.variantId) !== undefined) {
          throw new Error('svs_sing 唱画布时传 canvas: true 即可，不要再传 songId 或 variantId。')
        }
        const session = normalizeSession(context.session)
        canvasState = requireCanvas(session)
        const resolved = canvasSyllables(canvasState, optionalText(args.range), args.lines)
        range = resolved.range
        syllableInput = { lyrics: resolved.lines }
        cacheUpdates = resolved.updates
        song = { id: `canvas:${sessionKey(session)}`, title: canvasState.title, bpm: canvasState.bpm, meter: canvasState.meter, language: canvasState.language }
        notes = canvasState.notes.map((note) => ({ ...note }))
        lines = canvasLines(canvasState)
        variantId = undefined
      } else {
        if (typeof args.songId !== 'string' || args.songId.trim() === '') {
          throw new Error('svs_sing 需要 songId（唱曲库歌曲），或传 canvas: true 演唱当前会话画布。')
        }
        const hasLines = Array.isArray(args.lines) && args.lines.length > 0
        const flat = typeof args.syllables === 'string' && args.syllables.trim() !== ''
        if (!hasLines && !flat) {
          throw new Error('svs_sing 需要 "lines"：range 内每行一项，给该行发声位音节（系统按原行拖音结构自动补 "-"）或写满每音一个（含 "-"）（按 language 书写：zh 无声调拼音，其他语言按声库支持语言；SP=休止，AP=气口）；'
            + '行号、音符数/发声位数与 range 见 "svs song brief <songId>"')
        }
        variantId = optionalText(args.variantId)
        const loaded = loadScore(service, args.songId, variantId)
        song = loaded.song
        notes = loaded.notes
        lines = loaded.lines
        range = spokenRange(args.range, args.lines)
        syllableInput = hasLines ? { lyrics: args.lines } : { syllables: args.syllables }
      }

      const config = store.readConfig()
      let language
      if (typeof args.language === 'string' && args.language.trim() !== '') {
        try {
          language = parseLanguageCode(args.language, { where: 'language' })
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error))
        }
      } else if (args.language !== undefined && args.language !== null && typeof args.language !== 'string') {
        throw new Error('svs_sing 的 language 必须是语言短码，如 "zh"、"en"')
      } else {
        language = parseLanguageCode(song.language ?? DEFAULT_LANGUAGE, { where: 'song language' })
      }
      const provider = service.resolveSynth(config.synthProvider)
      const connection = activeConnection(config)
      const voice = config.defaultVoice === '' ? undefined : config.defaultVoice
      const singer = connection.singer || ''
      const request = singPayload(song, notes, lines, {
        range,
        ...syllableInput,
        ...(args.breatheAfter === undefined ? {} : { breatheAfter: args.breatheAfter }),
        language,
        ...(provider.id === 'dcsynth' && singer !== '' ? { voice: singer } : voice === undefined ? {} : { voice }),
      })
      if (typeof provider.validate === 'function') provider.validate(request)
      // Cache only the model-written syllables that passed validation, so later
      // partial re-sings on the canvas reuse them (never any G2P guessing).
      if (canvasMode && canvasState !== null && cacheUpdates !== null) {
        applySyllableCache(canvasState, cacheUpdates)
        writeCanvas(canvasState)
      }

      // The key names the render inputs that actually take effect: the voice
      // the request ended up with, plus whatever the provider resolves from its
      // own settings (a DCsynth connection's singer, speaker, engine, endpoint).
      // The fingerprint covers pitch/timing/roles/syllables so editing a canvas
      // without changing note count or lyrics still starts a new render.
      const providerKey = typeof provider.cacheKey === 'function' ? provider.cacheKey(request) : ''
      const key = [song.id, variantId ?? '', range ?? 'all', request.voice ?? '', language, provider.id, providerKey, request.bpm, requestFingerprint(request)].join('|')
      // The compiler's rests and breaths are part of the request but not of the
      // song the caller wrote lyrics for, so they are counted and reported apart.
      const sung = request.notes.filter((note) => note.role === 'sing').length
      const rests = request.notes.filter((note) => note.role === 'rest').length
      const breaths = request.notes.filter((note) => note.role === 'breath').length
      const meta = { title: song.title, notes: sung, rests, breaths, etaSeconds: estimateSeconds(request), warnings: request.warnings ?? [] }

      const job = jobs.start({
        id: context.jobId,
        key,
        run: async (signal, jobId) => ({
          ...meta,
          jobId,
          ...(await render(provider, request, signal, mediaUrl, config, phrases, jobId)),
        }),
      })

      if (job.status === 'ready') return readyOf(job.value, job.id)

      // Async submission: return immediately with the registered jobId and let
      // the adapter wake the model once the render settles (ready or failed).
      if (typeof context.onSettled === 'function') {
        const notify = context.onSettled
        void job.wait().then(() => {
          if (job.status === 'ready') notify(readyOf(job.value, job.id))
          else if (job.status === 'failed') {
            notify({ status: 'failed', jobId: job.id, title: meta.title, error: job.error?.message ?? 'render failed' })
          }
        }).catch(() => {})
      }
      return {
        status: 'pending',
        jobId: job.id,
        title: meta.title,
        notes: meta.notes,
        ...(meta.rests ? { rests: meta.rests } : {}),
        ...(meta.breaths ? { breaths: meta.breaths } : {}),
        etaSeconds: meta.etaSeconds,
        hint: '合成任务已提交，完成后会主动通知；请勿轮询。',
      }
    },
    render: renderSing,
  }
}

/**
 * The line range a call asks for: what it said, else the span its `lines` cover.
 *
 * @param {unknown} range The caller's `range`, if it gave one.
 * @param {unknown} lines The per-line syllable entries, if it gave any.
 * @returns {string | undefined} A `p3..p7` range, or undefined for the whole song.
 */
function spokenRange(range, lines) {
  if (typeof range === 'string' && range.trim() !== '') return range.trim()
  if (range !== undefined && range !== null && range !== '') return range
  if (!Array.isArray(lines)) return range
  const numbers = lines
    .map((entry) => Number(/** @type {any} */ (entry)?.line))
    .filter((number) => Number.isInteger(number) && number >= 1)
  if (numbers.length === 0) return range
  const first = Math.min(...numbers)
  const last = Math.max(...numbers)
  return first === last ? `p${first}` : `p${first}..p${last}`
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
 * @param {string} [jobId]
 * @returns {Promise<{ seconds: number, provider: string, url?: string, file?: string, warning?: string }>}
 */
async function render(provider, request, signal, mediaUrl, config = {}, phrases, jobId) {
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
  const media = store.putMedia(result.bytes, result.format ?? 'mp3', jobId)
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
 * Fingerprint the musical content that reaches synthesis: pitch, timing,
 * roles (including rests/breaths), syllables and per-note languages.
 * @param {import('./contracts.js').SynthesisRequest} request
 * @returns {string}
 */
function requestFingerprint(request) {
  const payload = JSON.stringify({
    notes: request.notes.map((note) => [
      note.midi, note.start, note.dur, note.role ?? 'sing', note.syllable ?? '', note.language ?? '',
    ]),
    segments: request.segments ?? [],
    bpm: request.bpm,
    meter: request.meter ?? null,
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 16)
}

/* ------------------------------------------------------------------- melody */

function melodyTool({ service }) {
  return {
    name: 'svs_melody',
    description: `按照参数生成一段旋律。请确保你已加载过作曲 skill。
【intent 只能含以下 6 个可选字段，多传 422】
- section：${MELODY_SECTIONS.join(' / ')} 旋律倾向：缺省 verse。需配合音域/情绪才能拉开对比。
- mood：${MELODY_MOODS.join(' / ')}（缺省 neutral）。
- key：调性名字符串（"C"、"Am"、"F#m"），缺省 "C"。
- tempo：30–300 BPM（缺省 90），只写速度标记不改变模型节奏型。
- vocalRange：[最低音 MIDI, 最高音 MIDI]（35 ≤ 最低 < 最高 ≤ 94），如 [60, 74]。
- creativity：创意度 0–1；省略用模型默认。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['title', 'lines'],
      properties: {
        title: { type: 'string', description: '标题。' },
        lines: {
          type: 'array', items: { type: 'string' },
          description: '歌词，一行一句；1–64 行，每行去标点后 1–127 字符。仅支持中文。',
        },
        intent: {
          type: 'object', additionalProperties: false,
          properties: {
            key: { type: 'string', description: '调性名，如 "C"、"Am"、"F#m"；缺省 "C"。' },
            tempo: { type: 'number', description: 'BPM 30–300；仅写入乐谱速度标记，不改变模型节奏生成；缺省 90。' },
            mood: { type: 'string', enum: MELODY_MOODS, description: '缺省 neutral。' },
            section: { type: 'string', enum: MELODY_SECTIONS, description: '旋律倾向：缺省 verse。需配合音域/情绪才能拉开对比。' },
            vocalRange: { type: 'array', items: { type: 'integer' }, description: '[最低音 MIDI, 最高音 MIDI]（35 ≤ 最低 < 最高 ≤ 94），如 [60, 74]。' },
            creativity: { type: 'number', description: '创意度 0–1；省略用模型默认。' },
          },
        },
        seed: { type: 'integer', description: '随机种子 0–4294967295；省略时自动随机非 0 种子，显式传同一 seed 与相同参数可复现。' },
        melody: { type: 'string', description: '可选旋律服务 ID；省略用平台默认服务。' },
        range: { type: 'string', description: '可选。替换画布上的行范围（如 "p1..p4"，1-based 行号）；省略=追加到画布末尾。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['title', 'key', 'bpm', 'section', 'mood', 'seed', 'writtenRange', 'lines', 'notes', 'durationSec', 'view', 'hint'],
      properties: {
        title: { type: 'string', description: '当前画布标题。' },
        key: { type: 'string', description: '本次生成实际生效的调性。' },
        bpm: { type: 'number', description: '当前画布 BPM。' },
        section: { type: 'string', description: '本次生成段落标签。' },
        mood: { type: 'string', description: '本次生成情绪标签。' },
        seed: { type: 'integer', description: '本次实际使用的随机种子。' },
        writtenRange: { type: 'string', description: '本次写入画布的行范围，如 "p1..p4"。' },
        lines: { type: 'integer', description: '画布当前总行数。' },
        notes: { type: 'integer', description: '画布当前总音符数。' },
        durationSec: { type: 'number', description: '画布当前总时长（秒）。' },
        view: { type: 'string', description: '本次写入行的源文本视图（每行 "@起拍 [标签] | 音: 音高:时值 与 R 休止 | 词: token"，可直接作为 canvas_edit 的 old_string）与画布概览。' },
        warning: { type: 'string', description: '非致命提示（如标点清洗、生僻字近似），有才返回。' },
        hint: { type: 'string', description: '下一步提示。' },
      },
    },
    async execute(args, context = {}) {
      const { title, request } = prepareMelodyInput(args)
      const session = normalizeSession(context.session)
      const rangeArg = optionalText(args.range)
      const prior = readCanvas(session)
      // Check the canvas before spending a melody call: an empty canvas cannot
      // be range-replaced, and appending under a new song title onto yesterday's
      // leftover draft would silently mix two songs.
      if (rangeArg !== undefined && prior === null) {
        throw new Error(`画布当前为空，无法替换范围 ${rangeArg}；请先不带 range 生成第一段写入画布。`)
      }
      if (rangeArg === undefined && prior !== null && prior.notes.length > 0 && prior.title && prior.title !== title) {
        throw new Error(`画布上已有《${prior.title}》的草稿（${canvasLines(prior).length} 行，未入库），与本次 title《${title}》不同；为避免新歌追加到旧草稿，本次未生成。写新歌请先 svs_canvas({ action: "clear", title: "${title}" })；若确实要续写旧草稿，把 title 写成 "${prior.title}" 或传 range 替换指定行。`)
      }
      let provider
      try {
        provider = service.resolveSynth('dcsynth')
      } catch {
        provider = service.resolveSynth(store.readConfig().synthProvider)
      }
      if (typeof provider.generateMelody !== 'function') {
        throw new Error(`合成服务 ${provider.id} 不支持旋律生成；svs_melody 需要 DCsynth 服务商。`)
      }
      const result = await provider.generateMelody(request, context.signal ?? new AbortController().signal)
      const built = buildMelodySong({ title, request, result })
      // Re-read after the network wait so a concurrent edit in the same canvas is kept.
      const { state, writtenFrom, writtenTo } = placeMelodyOnCanvas(readCanvas(session) ?? prior, {
        session, title, record: built.record, section: built.info.section, range: rangeArg,
      })
      writeCanvas(state)
      const writtenRange = writtenFrom === writtenTo ? `p${writtenFrom}` : `p${writtenFrom}..p${writtenTo}`
      const view = renderCanvasView(state, { range: writtenRange, maxLines: 8 })
      return {
        title: state.title,
        key: built.info.key,
        bpm: state.bpm,
        section: built.info.section,
        mood: built.info.mood,
        seed: built.info.seed,
        writtenRange,
        lines: view.totalLines,
        notes: view.totalNotes,
        durationSec: view.durationSec,
        view: view.text,
        ...(built.warnings.length === 0 ? {} : { warning: built.warnings.join(' ') }),
        hint: `本次实际 seed ${built.info.seed}；已写入画布（未入库），试唱 svs_sing({ canvas: true })。显式传回此 seed 可复现此段。`,
      }
    },
    render(value) {
      return value.warning === undefined ? value.view : `${value.view}\n注意：${value.warning}`
    },
  }
}

/* ------------------------------------------------------------------ canvas */

function canvasTool({ service }) {
  return {
    name: 'svs_canvas',
    description: `当前会话画布草稿的生命周期管理（查看草稿用 canvas_read，改音/时值/词/移调用 canvas_edit）。
【action 取值】
- load：把曲库已有曲目替换画布当前内容，可 undo。可选 range：只载入库曲的部分行、title。
- undo：回退到上一次写操作前的状态。自动保留最近 5 份快照。
- clear：清空画布开始下一首。清空前状态也会存快照，可 undo 找回。
- save：保存进曲库并返回 savedSongId。不传 songId：新建（或更新本画布上次保存的那首）；传 songId：覆盖保存到该已存在曲目（例如 load 进来的原曲 id，会更新它的音符/行界/BPM/标题，保留原曲 id、简介、创建时间与变体；若画布只是部分行，未载入的行会被替换掉；旧变体在新谱面上无法重放时会给出 warning），覆盖前请先征得用户同意。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: ['load', 'undo', 'clear', 'save'], description: '画布生命周期动作。' },
        range: { type: 'string', description: '仅 load 用：只载入库曲的部分行，如 "p2"、"p1..p4" 或 "all"。' },
        songId: { type: 'string', description: 'load 必传（要载入的曲库歌曲 id 或歌名）；save 可选（显式指定要覆盖保存的已存在曲目 id，省略则新建或更新本画布已存曲目）。' },
        title: { type: 'string', description: '可选：load 指定画布标题，clear 指定新标题。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['action', 'title', 'lines', 'notes', 'durationSec', 'view'],
      properties: {
        action: { type: 'string' },
        title: { type: 'string' },
        lines: { type: 'integer' },
        notes: { type: 'integer' },
        durationSec: { type: 'number' },
        view: { type: 'string', description: '画布源文本视图或回执。' },
        range: { type: 'string' },
        savedSongId: { type: 'string', description: 'save 后写入曲库的歌曲 id。' },
        undone: { type: 'string', description: 'undo 回退掉的快照标签。' },
        warning: { type: 'string' },
        hint: { type: 'string' },
      },
    },
    execute(args, context = {}) {
      const action = String(args.action ?? '')
      const session = normalizeSession(context.session)
      const rangeArg = optionalText(args.range)

      if (action === 'load') {
        const songId = optionalText(args.songId)
        if (songId === undefined) throw new Error('svs_canvas load 需要 songId（曲库歌曲 id 或歌名）。')
        const song = store.requireSong(songId)
        const { state, loadedFrom, loadedTo } = loadSongIntoCanvas(readCanvas(session), song, rangeArg, session, optionalText(args.title))
        writeCanvas(state)
        const view = renderCanvasView(state, { maxLines: 12 })
        const partial = loadedFrom !== 1 || loadedTo !== song.lines.length
        const saveTip = partial
          ? `注意：当前画布只含原曲第 ${loadedFrom}-${loadedTo} 行（原曲共 ${song.lines.length} 行）；save 传 songId: "${song.id}" 会用画布内容替换整首原曲，未载入的行将丢失。覆盖前务必征得用户同意；只想保留完整原曲时请用全量 load（不传 range）或 save 不传 songId 另存新曲。`
          : `save 不传 songId 会另存为新曲，save 传 songId: "${song.id}" 则覆盖更新原曲（覆盖前先问用户）。`
        return {
          action, title: state.title, lines: view.totalLines, notes: view.totalNotes, durationSec: view.durationSec,
          view: view.text, range: `p${loadedFrom}..p${loadedTo}`,
          hint: `已把曲库《${song.title}》（${song.id}）第 ${loadedFrom}-${loadedTo} 行复制进画布（原曲未改动）。可 edit 后用 svs_sing({ canvas: true }) 试唱；${saveTip}`,
        }
      }

      if (action === 'undo') {
        const state = requireCanvas(session)
        const undone = undoCanvas(state)
        writeCanvas(state)
        const view = renderCanvasView(state, { maxLines: 8 })
        return {
          action, title: state.title, lines: view.totalLines, notes: view.totalNotes, durationSec: view.durationSec,
          view: view.text, undone, hint: `已回退最近一次写操作（${undone}）。`,
        }
      }

      if (action === 'clear') {
        const prev = readCanvas(session)
        const fresh = createCanvas({ session, title: optionalText(args.title) ?? '未命名画布' })
        if (prev !== null && prev.notes.length > 0) {
          pushSnapshot(prev, 'clear 前')
          fresh.snapshots = prev.snapshots
        }
        writeCanvas(fresh)
        return {
          action, title: fresh.title, lines: 0, notes: 0, durationSec: 0,
          view: `画布已清空（标题《${fresh.title}》）。用 svs_melody 写入下一段旋律，或误清时调 undo 恢复。`,
          hint: '下一首可直接用 svs_melody 生成。',
        }
      }

      if (action === 'save') {
        const state = requireCanvas(session)
        if (state.notes.length === 0) throw new Error('画布为空，没有可保存的音符。')
        const explicitTarget = optionalText(args.songId)
        let base = null
        if (explicitTarget !== undefined) {
          base = store.requireSong(explicitTarget)
        } else if (state.savedSongId) {
          try { base = store.requireSong(state.savedSongId) } catch { base = null }
        }
        const overwritten = base !== null && explicitTarget !== undefined
        const record = canvasToSongRecord(state, base)
        const brokenVariants = []
        for (const variant of record.variants) {
          try {
            applyOps(service, record, variant?.ops)
          } catch (error) {
            brokenVariants.push(`${variant?.id ?? '(无 id)'}（${error instanceof Error ? error.message : String(error)}）`)
          }
        }
        const warning = brokenVariants.length > 0
          ? `原曲有 ${brokenVariants.length} 个变体无法在新乐谱上重放：${brokenVariants.join('；')}。变体已保留未删，但用这些 variantId 演唱可能报错或与预期不符，请重建变体或让用户确认后清理。`
          : undefined
        store.putSong(record)
        state.savedSongId = record.id
        writeCanvas(state)
        const view = renderCanvasView(state, { maxLines: 8 })
        const baseHint = overwritten
          ? `已覆盖保存到曲库原曲《${record.title}》（songId: ${record.id}，id 不变，原曲旧内容已替换）。直接 svs_sing({ songId: "${record.id}" }) 唱新版；画布仍在，可继续改。`
          : `已正式保存到曲库（songId: ${record.id}）。以后可直接 svs_sing({ songId: "${record.id}", ... }) 唱它；画布仍可继续改。`
        return {
          action, title: state.title, lines: view.totalLines, notes: view.totalNotes, durationSec: view.durationSec,
          view: view.text, savedSongId: record.id,
          ...(warning !== undefined ? { warning } : {}),
          hint: warning !== undefined ? `${baseHint}\n注意：${warning}` : baseHint,
        }
      }

      throw new Error(`svs_canvas 未知 action ${JSON.stringify(action)}；支持 load / undo / clear / save。查看画布用 canvas_read，修改画布用 canvas_edit。`)
    },
    render(value) {
      return value.hint === undefined ? value.view : `${value.view}\n${value.hint}`
    },
  }
}

/* ------------------------------------------------------------- canvas_read */

function canvasReadTool() {
  return {
    name: 'canvas_read',
    description: `查看当前会话画布草稿的源文本（只读，可传 range 看局部）。每行一句旋律，形如 "3→ @10 [主歌] | 音: C4:0.5 D4:0.5 R:0.25 E4:1 | 词: 站 台 - 风"：
- @起拍 = 该行第一个音的起始拍；R:拍数 = 音之间的休止（不占词位）；「词」每个 token 与「音」去掉 R 后的音符一一对应，拖音位写 "-"。
- 行首 "3→ " 只是行号，复制做 canvas_edit 的 old_string 时可带可不带。
- 改音高/时值/休止/词、移调、平移用 canvas_edit；生成新段用 svs_melody。`,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        range: { type: 'string', description: '可选行范围："3"、"3..7"、"p3..p7" 或 "all"；省略=全部。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['title', 'lines', 'notes', 'durationSec', 'view'],
      properties: {
        title: { type: 'string' },
        lines: { type: 'integer' },
        notes: { type: 'integer' },
        durationSec: { type: 'number' },
        view: { type: 'string', description: '编号源文本视图。' },
        range: { type: 'string' },
        warning: { type: 'string' },
        hint: { type: 'string' },
      },
    },
    execute(args = {}, context = {}) {
      const session = normalizeSession(context.session)
      const state = readCanvas(session)
      const rangeArg = optionalText(args.range)
      if (state === null || state.notes.length === 0) {
        return {
          title: state?.title ?? '空画布', lines: 0, notes: 0, durationSec: 0,
          view: '画布当前为空：用 svs_melody 生成第一段旋律，或用 svs_canvas({ action: "load", songId: "<曲目id>" }) 载入曲库曲目。',
          ...(rangeArg === undefined ? {} : { range: rangeArg }),
          hint: '画布里已有歌之后，用 svs_sing({ canvas: true, ... }) 试唱。',
        }
      }
      const view = renderCanvasView(state, { range: rangeArg })
      const stale = staleCanvasNote(state)
      return {
        title: state.title, lines: view.totalLines, notes: view.totalNotes, durationSec: view.durationSec,
        view: stale === '' ? view.text : `${view.text}\n${stale}`,
        ...(rangeArg === undefined ? {} : { range: rangeArg }),
        hint: '改音/时值/词用 canvas_edit 的 old_string/new_string（可粘上面对应片段）；词 token 对应「音」去掉 R 后的每个音符。',
      }
    },
    render(value) {
      return value.hint === undefined ? value.view : `${value.view}\n${value.hint}`
    },
  }
}

/* ------------------------------------------------------------- canvas_edit */

function canvasEditTool() {
  const editItem = {
    type: 'object', additionalProperties: false, required: ['old_string', 'new_string'],
    properties: {
      old_string: { type: 'string', description: '要替换的画布源文本片段（须精确匹配；可带 "3→ " 行号前缀，会自动剥掉）。' },
      new_string: { type: 'string', description: '替换后的文本；保持整行格式 "@起拍 [标签] | 音: ... | 词: ..."。' },
      replace_all: { type: 'boolean', description: 'true = 替换所有匹配（默认要求唯一匹配）。' },
    },
  }
  return {
    name: 'canvas_edit',
    description: `编辑当前会话画布草稿（未入库），三种改法（改完只回显变更行的源文本）：
1) 字符串替换（首选）：传 old_string + new_string，或用 edits: [{old_string, new_string, replace_all?}] 一次批量多处。old_string 默认须在源文本中唯一：重复的旋律片段请多带相邻音符/词上下文；要一次改所有相同片段传 replace_all: true。改一行内的音高/时值/R 不影响其它行的 @起拍；可跨行替换整行来增删/移动乐句（删行让 new_string 为空）；改完各行间不得重叠（第 i 行末音结束拍 ≤ 第 i+1 行 @起拍），否则报错且整批不写入。改词时「词」token 数须等于该行非 R 音符数；未改字的拼音缓存自动保留。
2) 区间数值变换（不传 old_string/edits 时）：range（如 "5..8"、"p5..p8"，省略=全曲）+ transpose（±24 半音整数）和/或 shift（±64 拍）——只动 range 内行，不顺移其它行、不重新切句。
3) 可选 bpm（30–300）、title 改元数据。
任意失败整批不写入、不产生 undo 快照；每次成功调用可被 svs_canvas({ action: "undo" }) 整体撤销。`,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        old_string: { type: 'string', description: '字符串替换：要被替换的精确片段（与 new_string 成对出现）。' },
        new_string: { type: 'string', description: '字符串替换：替换后的内容。' },
        replace_all: { type: 'boolean', description: '与 old_string/new_string 搭配：true 替换全部匹配。' },
        edits: { type: 'array', items: editItem, description: '批量替换数组，按顺序应用；不能与顶层 old_string 同用。' },
        range: { type: 'string', description: '仅 transpose/shift 用：行范围，如 "5..8"、"p5..p8"；省略=全部行。' },
        transpose: { type: 'integer', description: '仅数值变换：区间整体移调半音数（-24..24）。' },
        shift: { type: 'number', description: '仅数值变换：区间整体平移拍数（-64..64，负=提前）。' },
        bpm: { type: 'number', description: '改画布速度标记 BPM（30–300），不改变音符拍数位置。' },
        title: { type: 'string', description: '改画布标题。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['title', 'lines', 'notes', 'durationSec', 'view'],
      properties: {
        title: { type: 'string' },
        lines: { type: 'integer' },
        notes: { type: 'integer' },
        durationSec: { type: 'number' },
        view: { type: 'string', description: '回显视图：只含本次变更行的源文本行（或概览）。' },
        warning: { type: 'string' },
        hint: { type: 'string' },
      },
    },
    execute(args = {}, context = {}) {
      const session = normalizeSession(context.session)
      const state = requireCanvas(session)
      const edits = []
      const hasSingle = args.old_string !== undefined || args.new_string !== undefined
      if (hasSingle) {
        if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
          throw new Error('canvas_edit 的 old_string 与 new_string 必须成对提供字符串。')
        }
        edits.push({ old_string: args.old_string, new_string: args.new_string, replace_all: args.replace_all === true })
      }
      if (args.edits !== undefined) {
        if (!Array.isArray(args.edits) || args.edits.length === 0) {
          throw new Error('canvas_edit 的 edits 必须是非空数组，每项 {old_string, new_string, replace_all?}。')
        }
        if (hasSingle) throw new Error('canvas_edit 不能同时传顶层 old_string/new_string 与 edits；批量替换请都放进 edits 数组。')
        args.edits.forEach((item, index) => {
          if (item === null || typeof item !== 'object') throw new Error(`canvas_edit edits 第 ${index + 1} 项必须是对象。`)
          edits.push({ old_string: item.old_string, new_string: item.new_string, replace_all: item.replace_all === true })
        })
      }
      const { changedLines } = applyCanvasTextEdits(state, {
        edits,
        ...(args.range === undefined ? {} : { range: args.range }),
        ...(args.transpose === undefined ? {} : { transpose: args.transpose }),
        ...(args.shift === undefined ? {} : { shift: args.shift }),
        ...(args.bpm === undefined ? {} : { bpm: args.bpm }),
        ...(args.title === undefined ? {} : { title: args.title }),
      })
      writeCanvas(state)
      const view = changedLines.length > 0
        ? renderCanvasView(state, { onlyLines: changedLines, maxLines: 8 })
        : renderCanvasView(state, { maxLines: 8 })
      return {
        title: state.title, lines: view.totalLines, notes: view.totalNotes, durationSec: view.durationSec,
        view: view.text,
        hint: '已改（未入库）；试唱 svs_sing({ canvas: true })，回退 svs_canvas({ action: "undo" })。',
      }
    },
    render(value) {
      return value.hint === undefined ? value.view : `${value.view}\n${value.hint}`
    },
  }
}

/* ------------------------------------------------------------------ helpers */

/** Hours after which an untouched draft is flagged as possibly left over from an earlier song. */
const STALE_CANVAS_HOURS = 12

/**
 * Reminder appended to a canvas show when the draft has been sitting around:
 * old drafts usually mean a new song in the same chat session.
 * @param {object} state
 * @returns {string}
 */
function staleCanvasNote(state) {
  const updated = Date.parse(state.updatedAt ?? '')
  if (!Number.isFinite(updated)) return ''
  const hours = (Date.now() - updated) / 3_600_000
  if (hours < STALE_CANVAS_HOURS) return ''
  return `（注意：这份画布草稿最后修改于约 ${Math.round(hours)} 小时前；若是写新歌，先 svs_canvas({ action: "clear" }) 再生成，避免接在旧草稿后。）`
}

/**
 * Load a song plus the notes for an optional variant.
 * @param {import('./service.js').SvsService} service
 * @param {string} songId
 * @param {string | undefined} variantId
 * @returns {{ song: object, notes: object[], lines: object[], variant: object | undefined }}
 */
function loadScore(service, songId, variantId) {
  const song = store.requireSong(songId)
  const wanted = optionalText(variantId)
  const variant = store.findVariant(song, wanted)
  if (wanted !== undefined && variant === undefined) {
    const available = (song.variants ?? []).map((entry) => entry.id)
    if (available.length === 0) throw new Error(`Song ${songId} has no variants; omit variantId to sing the original score.`)
    throw new Error(`Song ${songId} has no variant ${JSON.stringify(wanted)}; available variants: ${available.join(', ')}`)
  }
  if (variant === undefined) return { song, notes: song.notes, lines: song.lines, variant }
  const edited = applyOps(service, song, variant.ops)
  return { song, notes: edited.notes, lines: edited.lines, variant }
}

/**
 * An optional text argument: an omitted field and an empty (or blank) string
 * both mean "not given", so a caller that fills every optional field with ""
 * is not asked for a variant named "".
 * @param {unknown} value
 * @returns {string | undefined}
 */
function optionalText(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * @param {any} value
 * @returns {string}
 */
function renderSing(value) {
  if (value.status === 'ready') {
    const id = value.jobId === undefined ? '' : ` [jobId: ${value.jobId}]`
    const where = value.url === undefined ? (value.file === undefined ? '' : ` (${value.file})`) : `: ${value.url}`
    const rests = value.rests === undefined ? '' : `, ${value.rests} rest${value.rests === 1 ? '' : 's'}`
    const breaths = value.breaths === undefined ? '' : `, ${value.breaths} breath${value.breaths === 1 ? '' : 's'}`
    const warning = value.warning === undefined ? '' : `\nWarning: ${value.warning}`
    return `${value.title} — ${value.seconds.toFixed(1)}s, ${value.notes} notes${rests}${breaths} via ${value.provider}${id}${where}${warning}`
  }
  if (value.status === 'pending') {
    const title = value.title ? `《${value.title}》` : ''
    const eta = value.etaSeconds === undefined ? '' : `，预计约 ${value.etaSeconds}s`
    return `已提交${title}合成任务（jobId: ${value.jobId}${eta}）；后台完成后会主动通知并提供缓存索引，请勿轮询。`
  }
  const id = value.jobId === undefined ? '' : ` (jobId: ${value.jobId})`
  return `Rendering failed${id}: ${value.error}`
}
