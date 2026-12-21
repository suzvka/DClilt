/**
 * The model-facing tool catalog, platform neutral.
 *
 * Four tools: one command line for the library (`svs`), the score writer
 * (`svs_compose`), and the two rendering tools (`svs_edit`, `svs_sing`) that
 * wait for a real singing protocol. Each entry is plain data plus
 * `execute(args, context)` and `render(value)`.
 *
 * Schemas are standard JSON Schema (`required: [...]`); adapters translate to
 * their dialect. See `dsh-schema.js` for the one dialect that needs it.
 *
 * @module svs/core/tools
 */

import { existsSync } from 'node:fs'
import { runCli } from './cli.js'
import { compose, composeSummary, renderComposed } from './compose.js'
import * as store from './library.js'
import { createPhraseCache } from './phrase-cache.js'
import { applyOps, singPayload } from './score.js'
import { renderTimeline } from './timeline.js'
import { activeConnection } from './providers.js'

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
    cliTool(service),
    editTool(service),
    singTool({ service, jobs, mediaUrl, phrases }),
    audioTool({ jobs, mediaUrl }),
    composeTool(),
    usageTool(service),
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
    description: `歌曲库命令行。command = 单行命令（无 "svs" 前缀）；完整语法：svs help。
唱一首歌：先 "song brief <id 或歌名>" —— 一屏给出每行歌词/音符数/静音/标注，以及 svs_sing 要的 range、每行音节数与可换气的音符号；然后直接调 svs_sing，其余命令不必先查。
id 处可以直接写歌名（精确或不歧义的前缀），只有重名/多义时才会让你在候选里挑。
改曲库（改词/分行/标注/简介/改名/删除）才用 song·lyrics·annotations 的其它动词。
notes show 是音高视图：只在用户问音高、时序时用，演唱不需要。
写新曲目用 svs_compose 工具（直接写谱，不需要 MIDI 文件）；写谱前先 "guide compose" 读内置作曲指南。
技能库：guide list 列出内置与用户技能，guide <name> 读正文；guide install <目录|SKILL.md|URL> [--name N] [--force] 添加用户技能，guide remove <name> 删除。
加歌：import analyze 只列候选，learn 只存用户选中的一条；旋律取舍由用户定；未提供歌词的音符默认填“呐”。delete 非用户要求不传 --yes。
默认文本输出足够；--json 仅在你需要精确解析结构时用。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['command'],
      properties: {
        command: { type: 'string', description: '如 "song brief sq_1a2b3c"、"guide compose"、"song list"、"lyrics update sq_1a2b3c"。' },
        input: { type: 'string', description: '"lyrics update" 的 stdin：每行一个 "# START_UPDATE <line>" … "# END_UPDATE" 块；"compose" 的 stdin：整份 JSON 谱面（与 svs_compose 参数相同）。' },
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
    description: '为已学歌曲创建非破坏变体。ops 顺序执行，每个 range 相对上一步结果；原曲不变。行号 1-based。支持的 op 见 "svs caps"。',
    parameters: {
      type: 'object', additionalProperties: false, required: ['songId', 'ops'],
      properties: {
        songId: { type: 'string', description: '来自 "svs song list"。' },
        ops: {
          type: 'array',
          description: '有序操作。例：[{"kind":"transpose","range":"p4..p7","semitones":-2}]',
          items: { type: 'object', additionalProperties: true },
        },
        name: { type: 'string', description: '变体短标签，列变体时显示。' },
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
    description: `异步提交逐行演唱任务。必须显式传 language（歌词语言短码，如 zh、en；须为所选声库支持的演唱语言）：
zh 写无声调拼音（如 "wan feng chuan guo"，汉字被拒），en 写英文音节（一音符一音节，多音节词拆开填写，如 "hel lo"），其他语言同理。syllables 由调用方转写，合成 API 原样接收、不转汉字。
行号、每行音符数与 range 见 "svs song brief <songId>"（变体加 --variant <variantId>）。
标注仅供参考（拼音/气口/音域），不发给合成服务；变体无自有标注，演唱前不带 --variant 读原曲标注。
校验通过后立即返回 pending 与 jobId（即缓存索引），后台合成完成或失败时宿主会主动唤醒通知，请勿循环轮询；音频文件通过 svs_audio 按 jobId 获取或发送。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['songId', 'lines', 'language'],
      properties: {
        songId: { type: 'string', description: '歌曲 id 或歌名（精确或不歧义的前缀）。' },
        variantId: { type: 'string', description: 'svs_edit 的变体 id；省略=唱原曲。' },
        range: { type: 'string', description: '"all"|"p4"|"p4..p7"，1-based；省略=按 lines 覆盖的行推断。' },
        lines: {
          type: 'array',
          description: 'range 内每行一项，音节数须等于该行音符数。',
          items: {
            type: 'object', additionalProperties: false, required: ['line', 'syllables'],
            properties: {
              line: { type: 'integer', description: '1-based 行号，同 "svs song brief" 编号。' },
              syllables: { type: 'string', description: '空格分隔，每音符一个发音音节；按 language 书写：zh 为无声调拼音（汉字被拒），en 为英文音节（一音符一音节，多音节词拆开填写）；SP=休止一音符，AP=一音符作气口；音符间静默已含，勿加 token。' },
            },
          },
        },
        breatheAfter: {
          type: 'array',
          description: '换气的音符号，取 "svs song brief" 末行 breathe 列出的位置；行末的静音要先让 0.3s 给下一句，故需 ≥0.45s，不可用的位置在送唱前即被拒绝。',
          items: { type: 'integer' },
        },
        voice: { type: 'string', description: '音源 id；默认用配置音源。' },
        language: { type: 'string', description: '必填。歌词语言短码（如 zh、en），须为所选声库支持的演唱语言；zh 写无声调拼音，en 写英文音节。' },
      },
    },
    output: {
      oneOf: [
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId', 'title', 'notes', 'seconds', 'provider'],
          properties: {
            status: { type: 'string', const: 'ready' },
            jobId: { type: 'string' },
            title: { type: 'string' },
            notes: { type: 'integer' },
            seconds: { type: 'number' },
            provider: { type: 'string' },
            rests: { type: 'integer', description: '渲染为休止的静默数。' },
            breaths: { type: 'integer', description: '渲染出的气口数。' },
            warning: { type: 'string', description: '渲染提示，如音频短于谱面。' },
            url: { type: 'string' },
            file: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId'],
          properties: {
            status: { type: 'string', const: 'pending' },
            jobId: { type: 'string' },
            title: { type: 'string' },
            notes: { type: 'integer' },
            rests: { type: 'integer' },
            breaths: { type: 'integer' },
            etaSeconds: { type: 'integer' },
            hint: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'error'],
          properties: {
            status: { type: 'string', const: 'failed' },
            jobId: { type: 'string' },
            title: { type: 'string' },
            error: { type: 'string' },
          },
        },
      ],
    },
    async execute(args, context = {}) {
      if (typeof args.songId !== 'string' || args.songId === '') {
        throw new Error('svs_sing 需要 songId')
      }
      const hasLines = Array.isArray(args.lines) && args.lines.length > 0
      const flat = typeof args.syllables === 'string' && args.syllables.trim() !== ''
      if (!hasLines && !flat) {
        throw new Error('svs_sing 需要 "lines"：range 内每行一项，每音符一个音节（按 language 书写：zh 无声调拼音，其他语言按声库支持语言；SP=休止，AP=气口）；'
          + '行号、音符数与 range 见 "svs song brief <songId>"')
      }

      const config = store.readConfig()
      const { song, notes, lines } = loadScore(service, args.songId, args.variantId)
      // A caller that names its lines has already said which part of the song
      // it wants: without this, `lines: 1..11` of a 17-line song is refused for
      // not covering line 12, which is a round trip bought with nothing.
      const range = spokenRange(args.range, args.lines)
      if (typeof args.language !== 'string' || args.language.trim() === '') {
        throw new Error('svs_sing 需要显式传 language（歌词语言短码，如 "zh"、"en"；须为所选声库支持的演唱语言：zh 写无声调拼音，en 写英文音节）')
      }
      const language = args.language.trim().toLowerCase()
      const provider = service.resolveSynth(config.synthProvider)
      const connection = activeConnection(config)
      const voice = args.voice ?? (config.defaultVoice === '' ? undefined : config.defaultVoice)
      const singer = connection.singer || ''
      const request = singPayload(song, notes, lines, {
        range,
        ...(hasLines ? { lyrics: args.lines } : { syllables: args.syllables }),
        ...(args.breatheAfter === undefined ? {} : { breatheAfter: args.breatheAfter }),
        language,
        ...(provider.id === 'dcsynth' && singer !== '' ? { voice: singer } : voice === undefined ? {} : { voice }),
      })
      if (typeof provider.validate === 'function') provider.validate(request)

      const key = [song.id, args.variantId ?? '', range ?? 'all', voice ?? '', language, provider.id, request.notes.length, request.bpm, request.lyrics].join('|')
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
        hint: '合成任务已提交，完成后会主动通知并给出缓存索引 jobId；请勿轮询，完成后再用 svs_audio 决定发送方式。',
      }
    },
    render: renderSing,
  }
}

/* -------------------------------------------------------------------- audio */

function audioTool({ jobs, mediaUrl }) {
  return {
    name: 'svs_audio',
    description: `按 jobId 从缓存查找或发送已合成的音频。
合成完成收到唤醒通知后，或用户后续索要音频文件时调用。
mode 可选 "voice"（语音消息，默认）或 "file"（音频文件）：在聊天平台宿主按所选方式直接发到当前会话；在带 Web 链接的宿主返回音频访问地址与缓存文件路径。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['jobId'],
      properties: {
        jobId: { type: 'string', description: '合成任务 id（svs_sing 返回的 jobId，即缓存文件索引）。' },
        mode: { type: 'string', enum: ['voice', 'file'], description: '发送方式："voice" 发语音消息（默认），"file" 发音频文件。' },
      },
    },
    output: {
      oneOf: [
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId'],
          properties: {
            status: { type: 'string', const: 'ready' },
            jobId: { type: 'string' },
            mode: { type: 'string', enum: ['voice', 'file'] },
            title: { type: 'string' },
            notes: { type: 'integer' },
            seconds: { type: 'number' },
            provider: { type: 'string' },
            rests: { type: 'integer' },
            breaths: { type: 'integer' },
            format: { type: 'string' },
            bytes: { type: 'integer' },
            warning: { type: 'string' },
            url: { type: 'string' },
            file: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId'],
          properties: {
            status: { type: 'string', const: 'pending' },
            jobId: { type: 'string' },
            hint: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId', 'error'],
          properties: {
            status: { type: 'string', const: 'failed' },
            jobId: { type: 'string' },
            title: { type: 'string' },
            error: { type: 'string' },
          },
        },
        {
          type: 'object', additionalProperties: false, required: ['status', 'jobId', 'error'],
          properties: {
            status: { type: 'string', const: 'missing' },
            jobId: { type: 'string' },
            error: { type: 'string' },
          },
        },
      ],
    },
    async execute(args) {
      if (typeof args.jobId !== 'string' || args.jobId.trim() === '') {
        throw new Error('svs_audio 需要 jobId')
      }
      const jobId = args.jobId.trim()
      const mode = args.mode === 'file' ? 'file' : args.mode === 'voice' ? 'voice' : undefined
      const job = jobs.get(jobId)
      if (job !== undefined) {
        if (job.status === 'running') {
          return { status: 'pending', jobId: job.id, hint: '仍在后台合成中，完成后会主动通知，请勿轮询。' }
        }
        if (job.status === 'failed') {
          return { status: 'failed', jobId: job.id, error: job.error?.message ?? 'render failed' }
        }
        if (job.status === 'ready') {
          const ready = readyOf(job.value, job.id)
          if (ready.file === undefined || existsSync(ready.file)) {
            return { ...ready, ...(mode === undefined ? {} : { mode }) }
          }
        }
      }

      const cached = store.findMedia(jobId)
      if (cached !== undefined) {
        return {
          status: 'ready',
          jobId,
          ...(mode === undefined ? {} : { mode }),
          format: cached.format,
          bytes: cached.bytes,
          file: cached.file,
          ...(mediaUrl === undefined ? {} : { url: mediaUrl(cached.name) }),
        }
      }

      return {
        status: 'missing',
        jobId,
        error: `未在缓存中找到任务 ${jobId} 对应的音频文件（可能不存在或已被清理）。`,
      }
    },
    render: renderAudio,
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
 * @param {object} job The render result: title, notes, rests, breaths, etaSeconds, warnings and the synth output.
 * @param {string} [fallbackId]
 * @returns {object} Ready result without the internal estimate.
 */
function readyOf(job, fallbackId) {
  const jobId = job.jobId ?? fallbackId
  return {
    status: 'ready',
    ...(jobId === undefined ? {} : { jobId }),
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

/* ------------------------------------------------------------------ compose */

function composeTool() {
  return {
    name: 'svs_compose',
    description: `写新歌前先运行 svs 命令 "guide compose" 读内置作曲指南（节奏密度/语速/旋律写法与自检）；本工具负责校验谱面并入库。
把每行的音符直接写成一首可唱的曲目存入曲库，返回 songId（之后照常 song brief + svs_sing 演唱，改词/断行/注释用 svs 命令，变体用 svs_edit）。
输入：title + lines，每行一项，行界就是曲目的分行。lines[].notes 为空格分隔的 token：音高:拍数，如 "E4:0.5 G4:0.5 A4:1 G4:0.5 E4:0.5 C4:2 R:0.5" —— 音高用科学音名（C4、F#4、Bb3）或 MIDI 数字（60），R=休止（推进时间不发声），拍数可写小数或分数（0.25、0.5、1/2），省略=1 拍。音符按书写顺序连续排布（天然单声部，不写 start）；第 1 行开头与最后一行末尾不能有 R；除最后一行外，每行结尾长音后加 R:0.5–R:1 换气（两行之间没有 R 会被合并成一句、歌手无处换气，全曲一口气唱完）。
lines[].lyrics 可选，音节数须等于该行音符数（CJK 每字一音节，其他按空格分；省略则该行每个音符默认填“呐”）；lines[].annotation 可选，一行演唱提示（存为 sing 标注）。
相同谱面（title/bpm/meter/lines）重复提交返回既有曲目（created=false），改已有歌曲不要重复写谱。歌词发音不在写谱时给：svs_sing 时每个音符给一个发音音节并显式传 language（zh 无声调拼音，其他语言按声库支持语言）。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['title', 'lines'],
      properties: {
        title: { type: 'string', description: '歌名（非空，≤120 字符）。' },
        bpm: { type: 'number', description: '速度 1..300，默认 120。' },
        meter: { type: 'string', description: '拍号，如 "4/4"（默认）。' },
        intro: { type: 'string', description: '一句简介。' },
        voice: { type: 'string', description: '默认音源 id（可选）。' },
        lines: {
          type: 'array', minItems: 1,
          description: '按顺序每行一项；行边界就是曲目的分行（breaks）。',
          items: {
            type: 'object', additionalProperties: false, required: ['notes'],
            properties: {
              notes: { type: 'string', description: '空格分隔的 音高:拍数 token，如 "E4:0.5 G4:0.5 A4:1 G4:0.5 E4:0.5 C4:2"；R=休止。' },
              lyrics: { type: 'string', description: '可选；省略则该行每个音符默认填“呐”；音节数须等于该行音符数，如 "晚风轻轻吹过"。' },
              annotation: { type: 'string', description: '可选的一行演唱提示（sing 标注）。' },
            },
          },
        },
      },
    },
    output: {
      type: 'object', additionalProperties: false, required: ['songId', 'title', 'notes', 'lines', 'durationSec', 'created'],
      properties: {
        songId: { type: 'string' },
        title: { type: 'string' },
        notes: { type: 'integer' },
        lines: { type: 'integer' },
        durationSec: { type: 'number' },
        created: { type: 'boolean', description: 'true=新建；false=相同谱面已存在，返回原曲。' },
        warning: { type: 'string' },
      },
    },
    execute(args) {
      return composeSummary(compose(args))
    },
    render: renderComposed,
  }
}

/* -------------------------------------------------------------------- usage */

function usageTool(service) {
  return {
    name: 'svs_usage',
    description: `查当前合成服务账户的配额与用量（DCsynth GET /v1/usage）：套餐、额度窗口（daily/monthly）、已用与剩余 credits，以及本窗口的调用数、音频与 GPU 时长。
用户问“还剩多少额度/今天用了多少”，或渲染因额度用尽失败（HTTP 429、E_QUOTA_EXCEEDED）时用它；只读，不消耗额度。
所选 provider 不支持时直接报错（目前只有 DCsynth 提供）。`,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {},
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['provider', 'unit', 'unlimited', 'usedCredits', 'calls', 'ok', 'failed', 'audioSeconds', 'gpuSeconds'],
      properties: {
        provider: { type: 'string' },
        plan: { type: 'string', description: '套餐名，如「免费版」；无订阅时缺省。' },
        window: { type: 'string', description: '"daily" 或 "monthly"；不限量时缺省。' },
        unit: { type: 'string', description: 'credits 的单位。' },
        unlimited: { type: 'boolean', description: 'true = 套餐未配置额度，不限量。' },
        credits: { type: 'number', description: '本窗口额度（credits）。' },
        remainingCredits: { type: 'number', description: '本窗口剩余额度（credits）。' },
        resetHour: { type: 'integer', description: 'daily 窗口的刷新整点（0–23，时区见 resetUtcOffsetMinutes）。' },
        resetUtcOffsetMinutes: { type: 'integer', description: '刷新时刻的时区偏移（分钟，480 = UTC+8）。' },
        usedCredits: { type: 'number', description: '本窗口已用 credits。' },
        periodStart: { type: 'string', description: '窗口起点（ISO 8601）。' },
        periodEnd: { type: 'string', description: '窗口终点（ISO 8601）。' },
        calls: { type: 'integer' },
        ok: { type: 'integer' },
        failed: { type: 'integer' },
        audioSeconds: { type: 'number', description: '本窗口产出音频总时长（秒）。' },
        gpuSeconds: { type: 'number', description: '本窗口 GPU 推理总时长（秒）。' },
      },
    },
    async execute(args, context = {}) {
      const provider = service.resolveSynth(store.readConfig().synthProvider)
      if (typeof provider.usage !== 'function') {
        throw new Error(`合成服务 ${provider.id} 不提供配额查询；只有实现了 usage 的 provider（目前是 DCsynth）能回答剩余额度`)
      }
      return projectUsage(provider.id, await provider.usage(context.signal))
    },
    render: renderUsage,
  }
}

/**
 * Keep the facts a caller acts on; drop account ids and service internals.
 * @param {string} providerId
 * @param {any} payload What the provider's `usage()` returned.
 * @returns {object} One tool result, matching the declared output schema.
 */
function projectUsage(providerId, payload) {
  const quota = payload?.quota ?? {}
  const stats = payload?.usage ?? {}
  const period = payload?.period ?? {}
  const result = {
    provider: providerId,
    unit: typeof quota.unit === 'string' && quota.unit !== '' ? quota.unit : 'credit',
    unlimited: quota.unlimited === true,
    usedCredits: count(quota.usedCredits),
    calls: Math.round(count(stats.calls)),
    ok: Math.round(count(stats.ok)),
    failed: Math.round(count(stats.failed)),
    audioSeconds: secondsOf(stats.audioMs),
    gpuSeconds: secondsOf(stats.gpuMs),
  }
  if (typeof payload?.plan?.name === 'string' && payload.plan.name !== '') result.plan = payload.plan.name
  if (!result.unlimited) {
    if (typeof quota.window === 'string') result.window = quota.window
    if (Number.isFinite(quota.credits)) result.credits = quota.credits
    if (Number.isFinite(quota.remainingCredits)) result.remainingCredits = quota.remainingCredits
    if (Number.isInteger(quota.resetHour)) result.resetHour = quota.resetHour
    if (Number.isInteger(quota.resetUtcOffsetMinutes)) result.resetUtcOffsetMinutes = quota.resetUtcOffsetMinutes
  }
  if (typeof period.start === 'string') result.periodStart = period.start
  if (typeof period.end === 'string') result.periodEnd = period.end
  return result
}

/**
 * One screen a person and a model can both read.
 * @param {any} value
 * @returns {string}
 */
function renderUsage(value) {
  const heading = [value.provider, value.plan].filter(Boolean).join(' · ')
  const limit = value.unlimited
    ? 'quota: unlimited'
    : `quota: ${value.window ?? 'period'} ${amount(value.credits)} ${value.unit}`
      + (value.resetHour === undefined ? '' : `, resets ${clock(value.resetHour, value.resetUtcOffsetMinutes)}`)
  const remaining = value.unlimited ? 'remaining: unlimited' : `remaining: ${amount(value.remainingCredits)} ${value.unit}`
  const window = value.periodStart === undefined ? [] : [`window: ${value.periodStart}${value.periodEnd === undefined ? '' : ` → ${value.periodEnd}`}`]
  return [
    heading,
    limit,
    `used: ${amount(value.usedCredits)} ${value.unit} · ${remaining}`,
    ...window,
    `this window: ${value.calls} call${value.calls === 1 ? '' : 's'} (${value.ok} ok, ${value.failed} failed) · ${minutes(value.audioSeconds)} audio · ${minutes(value.gpuSeconds)} gpu`,
  ].join('\n')
}

/** @param {unknown} value @returns {number} */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** @param {unknown} ms @returns {number} Seconds, to one decimal. */
function secondsOf(ms) {
  return Math.round(count(ms) / 100) / 10
}

/** @param {unknown} value @returns {string} A quantity with at most two decimals. */
function amount(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0'
  return String(Math.round(value * 100) / 100).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/** @param {any} seconds @returns {string} */
function minutes(seconds) {
  const value = count(seconds)
  return value >= 60 ? `${Math.round(value / 6) / 10} min` : `${value}s`
}

/**
 * A daily reset hour in its own zone, e.g. "04:00 UTC+08:00".
 * @param {number} hour
 * @param {number | undefined} offsetMinutes
 * @returns {string}
 */
function clock(hour, offsetMinutes) {
  const offset = Number.isInteger(offsetMinutes) ? offsetMinutes : 0
  const sign = offset < 0 ? '-' : '+'
  const abs = Math.abs(offset)
  const zone = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
  return `${String(hour).padStart(2, '0')}:00 UTC${zone}`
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

/**
 * @param {any} value
 * @returns {string}
 */
function renderAudio(value) {
  if (value.status === 'ready') {
    const where = value.url === undefined ? (value.file === undefined ? '' : ` (${value.file})`) : `: ${value.url}`
    const detail = value.title !== undefined && value.seconds !== undefined
      ? `${value.title} — ${value.seconds.toFixed(1)}s`
      : value.format !== undefined && value.bytes !== undefined
        ? `${value.format.toUpperCase()} (${value.bytes} bytes)`
        : 'audio'
    const warning = value.warning === undefined ? '' : `\nWarning: ${value.warning}`
    return `Cached audio [jobId: ${value.jobId}] — ${detail}${where}${warning}`
  }
  if (value.status === 'pending') {
    return `Audio [jobId: ${value.jobId}] is still rendering; it will be announced when ready.`
  }
  if (value.status === 'failed') {
    return `Render failed [jobId: ${value.jobId}]: ${value.error}`
  }
  return `Cached audio missing [jobId: ${value.jobId}]: ${value.error}`
}
