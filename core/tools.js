/**
 * The model-facing tool catalog, platform neutral.
 *
 * Three tools: one command line for the library (`svs` — import, compose,
 * edit, usage, audio, guide, annotations), the render tool `svs_sing`, and the
 * section melody tool `svs_melody` backed by DCsynth. Each entry is plain data
 * plus `execute(args, context)` and `render(value)`.
 *
 * Schemas are standard JSON Schema (`required: [...]`); adapters translate to
 * their dialect. See `dsh-schema.js` for the one dialect that needs it.
 *
 * @module svs/core/tools
 */

import { readyOf, runCli } from './cli.js'
import * as store from './library.js'
import { createPhraseCache } from './phrase-cache.js'
import { applyOps, singPayload } from './score.js'
import { renderTimeline } from './timeline.js'
import { activeConnection } from './providers.js'
import { DEFAULT_LANGUAGE, parseLanguageCode } from './languages.js'
import { MELODY_MOODS, MELODY_SECTIONS, buildMelodySong, melodySummary, prepareMelodyInput } from './melody.js'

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
    description: `歌曲库命令行。command = 单行命令（无 "svs" 前缀）；完整语法：svs help。id/歌名处可写精确或不歧义的前缀，重名时会在候选里让你挑。
【唱一首歌】先 "song brief <id 或歌名>" 拿每行歌词/音符数/静音/标注、svs_sing 要的 range 与每行音节数、可换气的音符号，再直接调 svs_sing；唱已知歌曲只需这两步。
【获取音频】合成完成唤醒后或用户索要音频时，用 "audio <jobId>"（可选 --mode voice 发语音或 --mode file 发文件）找回或发送已合成音频。
【改曲库】改词/分行/标注/简介/改名/删除用 song、lyrics、annotations 的对应动词；notes show 是音高视图，只在用户问音高、时序时用，演唱不需要。
【写谱与变体】按段落目的 AI 创作旋律优先用 svs_melody 工具（写前先 "guide compose" 读指南）；手写谱面用 "compose"（input 传谱面 JSON，不需要 MIDI 文件）；造变体微调音符用 "edit <id> [--name N]"（input 或 --ops 传 ops JSON，如 setNotes 重写行内音高/时值、transpose 移调，ops 见 caps）；查合成配额与用量用 "usage"。
【技能库】guide list 列出内置与用户技能；guide <name> 读正文；guide install <目录|SKILL.md|URL> [--name N] [--force] 添加用户技能；guide remove <name> 删除。
【加歌】import analyze 只列候选，learn 只存用户选中的一条；旋律取舍由用户定；未提供歌词的音符默认填“呐”（zh 歌曲；其他语言填 "la"），演唱前用 lyrics update 换成拼音或发音音节；delete 非用户要求不传 --yes。
【输出】默认文本足够；--json 仅在需要精确解析结构时用。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['command'],
      properties: {
        command: { type: 'string', description: '如 "song brief sq_1a2b3c"、"audio j_xxx --mode voice"、"guide compose"、"song list"、"lyrics update sq_1a2b3c"、"usage"、"compose --json"、"edit sq_1a2b3c --name high --json"。' },
        input: { type: 'string', description: '"lyrics update" 的 stdin：每行一个 "# START_UPDATE <line> [lang]" … "# END_UPDATE" 块；"compose" 的 input：整份 JSON 谱面 {title,bpm,meter?,language?,intro?,lines:[{notes,lyrics?,language?,annotation?}]}；"edit" 的 input：ops JSON 数组，如 [{"kind":"transpose","range":"p2","semitones":-2}]。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false, required: ['output'],
      properties: { output: { type: 'string' } },
    },
    execute(args) {
      return runCli(String(args.command ?? ''), typeof args.input === 'string' ? args.input : undefined, { service, jobs, mediaUrl })
    },
    render: (value) => value.output,
  }
}

/* --------------------------------------------------------------------- sing */

function singTool({ service, jobs, mediaUrl, phrases }) {
  return {
    name: 'svs_sing',
    description: `异步提交逐行演唱任务。通常返回 pending + jobId，命中缓存时直接返回 ready；合成完成或失败时宿主会主动唤醒通知，请勿轮询。
language（可选）为本次请求的歌词语言短码（如 zh、en），省略时用歌曲默认语言（"svs song brief" 会列出）；须为所选声库支持的演唱语言：zh 写无声调拼音；en 写英文音节（一音符一音节，多音节词拆开，如 "hel lo"）；其他语言同理。lines[].language 可逐行覆盖以混唱；音符上保存的语言覆盖（若有）最优先。音节串由调用方给出，服务端原样合成、不做转换。
行号、每行音符数与 range 见 "svs song brief <songId>"（变体加 --variant <variantId>）。
标注仅供参考（拼音/气口/音域），不发给合成服务；变体无自有标注，演唱前先 "svs song brief <songId>"（不带 --variant）读原曲标注。
音频通过 svs 的 "audio <jobId>"（可选 --mode voice|file）获取或发送。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['songId', 'lines'],
      properties: {
        songId: { type: 'string', description: '歌曲 id 或歌名（精确或不歧义的前缀）。' },
        variantId: { type: 'string', description: 'svs edit 得到的变体 id；省略或留空=唱原曲。' },
        range: { type: 'string', description: '"all"|"p4"|"p4..p7"，1-based；省略=按 lines 覆盖的行推断。' },
        lines: {
          type: 'array',
          description: 'range 内每行一项，音节数须等于该行音符数；行号与音符数见 "svs song brief"。',
          items: {
            type: 'object', additionalProperties: false, required: ['line', 'syllables'],
            properties: {
              line: { type: 'integer', description: '1-based 行号，同 "svs song brief" 编号。' },
              syllables: { type: 'string', description: '空格分隔，每音符一个发音音节；按该行有效 language 书写：zh 为无声调拼音（汉字被拒），en 为英文音节（一音符一音节，多音节词拆开）；SP 占一个音符渲染为休止，AP 占一个音符渲染为气口；音符间静默已自动处理，无需额外 token。' },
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
            etaSeconds: { type: 'integer', description: '预计剩余秒数。' },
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
      const variantId = optionalText(args.variantId)
      const { song, notes, lines } = loadScore(service, args.songId, variantId)
      // A caller that names its lines has already said which part of the song
      // it wants: without this, `lines: 1..11` of a 17-line song is refused for
      // not covering line 12, which is a round trip bought with nothing.
      const range = spokenRange(args.range, args.lines)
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
        ...(hasLines ? { lyrics: args.lines } : { syllables: args.syllables }),
        ...(args.breatheAfter === undefined ? {} : { breatheAfter: args.breatheAfter }),
        language,
        ...(provider.id === 'dcsynth' && singer !== '' ? { voice: singer } : voice === undefined ? {} : { voice }),
      })
      if (typeof provider.validate === 'function') provider.validate(request)

      // The key names the render inputs that actually take effect: the voice
      // the request ended up with, plus whatever the provider resolves from its
      // own settings (a DCsynth connection's singer, speaker, engine, endpoint).
      const providerKey = typeof provider.cacheKey === 'function' ? provider.cacheKey(request) : ''
      const key = [song.id, variantId ?? '', range ?? 'all', request.voice ?? '', language, request.notes.map((note) => note.language ?? '').join(','), provider.id, providerKey, request.notes.length, request.bpm, request.lyrics].join('|')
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

/* ------------------------------------------------------------------- melody */

function melodyTool({ service }) {
  return {
    name: 'svs_melody',
    description: `为单个连续乐段创作旋律（DCsynth /v1/melody/generate，固定 4/4、中文歌词），同步返回并存入曲库为普通歌曲（songId）。
【定位】与 svs_sing 同级：先按段落功能给参数（intent），而不是逐音手填旋律；写整曲前先 "svs guide compose" 读段落参数指南。
【歌词 lines】中文汉字，一行一句，1–64 行，每行去标点后 1–127 字；标点与空白由服务端清洗。一次只生成一个连续乐段，主歌/副歌等不同段落请分次调用、保持同一 key 与 tempo。
【intent 各字段可选，不能传其他字段】
- section：${MELODY_SECTIONS.join(' / ')}（缺省 verse）。只是条件标签，模型对标签响应有限，需配合 mood/vocalRange 拉开主副歌对比。
- mood：${MELODY_MOODS.join(' / ')}（缺省 neutral）。主歌叙事多用 neutral/negative，明朗副歌多用 positive。
- key：调性名字符串（如 "C"、"Am"、"F#m"），缺省 "C"；大调偏明亮、小调偏暗，同曲各段保持一致。
- tempo：30–300 BPM，缺省 90；仅写入乐谱速度标记，不影响模型节奏疏密（节奏疏密主要由每句歌词字数与分行决定）。
- vocalRange：[最低音 MIDI, 最高音 MIDI]，满足 35 ≤ 最低 < 最高 ≤ 94（如 [57,72] 中低音叙事、[64,79] 高音副歌）；省略用模型默认。
- creativity：0–1，越高越偏离常规进行（缺省对应 temperature 1.2/top_p 0.9；求稳 0.2–0.35，副歌钩子或求新意 0.3–0.5）。
【换版本】对结果不满意优先换 seed（0–4294967295，缺省 0；同 seed 同参数可复现）或调整 mood/vocalRange/creativity 重生成。
【微调与演唱】生成结果含拖音时一字多音，续音符歌词为 "-"（传 svs_sing 时对应位置音节也写 "-"，其余音符写无声调拼音，每音符一个 token）。可用 svs notes show <songId> --full 看逐音高时值，用 svs edit 的 setNotes（重写指定范围 pitch:beats 与 R 休止）、transpose（整段移调）等 ops 造变体微调，再用 svs_sing（带 variantId）试唱。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['title', 'lines'],
      properties: {
        title: { type: 'string', description: '存入曲库的曲目/乐段标题，如「窗边的月亮·副歌」。' },
        lines: {
          type: 'array', items: { type: 'string' },
          description: '中文歌词，一行一句；1–64 行，每行去标点后 1–127 字。',
        },
        intent: {
          type: 'object', additionalProperties: false,
          properties: {
            key: { type: 'string', description: '调性名，如 "C"、"Am"、"F#m"；缺省 "C"。' },
            tempo: { type: 'number', description: 'BPM 30–300；仅写入乐谱速度标记，不改变模型节奏生成；缺省 90。' },
            mood: { type: 'string', enum: MELODY_MOODS, description: '情绪；缺省 neutral。' },
            section: { type: 'string', enum: MELODY_SECTIONS, description: '乐段类型标签；缺省 verse。需配合音域/情绪拉开对比。' },
            vocalRange: { type: 'array', items: { type: 'integer' }, description: '[最低音 MIDI, 最高音 MIDI]（35 ≤ 最低 < 最高 ≤ 94），如 [60, 74]。' },
            creativity: { type: 'number', description: '创意度 0–1；越高越偏离常规进行，省略用模型默认。' },
          },
        },
        seed: { type: 'integer', description: '随机种子 0–4294967295，缺省 0；换 seed 换一版旋律，同 seed 同参数可复现。' },
        melody: { type: 'string', description: '可选旋律服务 ID；省略用平台默认服务。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['songId', 'title', 'key', 'bpm', 'meter', 'section', 'mood', 'lines', 'notes', 'durationSec', 'seed', 'created', 'lineNotes', 'hint'],
      properties: {
        songId: { type: 'string', description: '新曲目的 id，用于 svs song brief / edit 与 svs_sing。' },
        title: { type: 'string' },
        key: { type: 'string', description: '实际生效的调性。' },
        bpm: { type: 'number', description: '乐谱速度标记 BPM。' },
        meter: { type: 'string', description: '固定 "4/4"。' },
        section: { type: 'string', description: '段落类型标签。' },
        mood: { type: 'string', description: '情绪标签。' },
        lines: { type: 'integer', description: '曲目行数。' },
        notes: { type: 'integer', description: '总音符数（含拖音续音符，不含休止）。' },
        durationSec: { type: 'number', description: '谱面时长（秒）。' },
        seed: { type: 'integer', description: '本次实际使用的随机种子。' },
        created: { type: 'boolean', description: '是否新写入曲库；相同谱面重复生成时为 false（复用已有曲目）。' },
        lineNotes: { type: 'array', items: { type: 'integer' }, description: '每行（1-based）的音符数，演唱音节数须与之一致。' },
        warning: { type: 'string', description: '非致命提示（如标点清洗、生僻字近似），有才返回。' },
        hint: { type: 'string', description: '下一步查看、微调与演唱指引。' },
      },
    },
    async execute(args, context = {}) {
      const { title, request } = prepareMelodyInput(args)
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
      const existing = store.getSong(built.record.id)
      if (existing !== undefined) return melodySummary({ ...built, record: existing }, false)
      store.putSong(built.record)
      return melodySummary(built, true)
    },
    render(value) {
      const warning = value.warning === undefined ? '' : `\n注意：${value.warning}`
      return `已生成乐段旋律《${value.title}》(${value.songId})：${value.key} 调 · ${value.section} · ${value.mood} · ${value.bpm} BPM · ${value.lines} 行 ${value.notes} 音符 · ${value.durationSec}s（seed ${value.seed}）${value.created ? '' : '（相同谱面已在曲库）'}${warning}\n${value.hint}`
    },
  }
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
