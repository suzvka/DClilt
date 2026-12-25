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
import { applyOps, buildLines, expandSyllables, resolveRange, singPayload } from './score.js'
import { buildInlineScore } from './compose.js'
import { renderTimeline } from './timeline.js'
import { activeConnection } from './providers.js'
import { DEFAULT_LANGUAGE, HANZI, isZhLanguage, normalizeLanguage, parseLanguageCode } from './languages.js'
import { MELODY_MOODS, MELODY_SECTIONS, buildContinuePrefix, buildMelodyPart, prepareMelodyInput } from './melody.js'
import { lineFingerprint, lookupLineSyllables, writeSyllableLines } from './syllables.js'
import { fragmentSourceText, readFragment, updateFragmentSyllables, writeFragment } from './fragments.js'
import {
  applyCanvasTextEdits, applySyllableCache, canvasLines, canvasToSongRecord,
  createCanvas, loadSongIntoCanvas, normalizeSession, placeNotesOnCanvas, pushSnapshot,
  readCanvas, renderCanvasView, requireCanvas, sectionLabel, sessionKey, undoCanvas, writeCanvas,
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
【唱曲库里的歌（不改词不改音）】直接 svs_sing({ songId })，无需先看谱；首次若提示某行缺演唱音节，按报错为该行传一次 lines 后即会沉淀，之后同曲零参数可直接点唱。
【获取音频】合成完成唤醒后或用户索要音频时，用 "audio <jobId>"（可选 --mode voice 发语音或 --mode file 发文件）找回或发送已合成音频。
【创作与一切修改】请走画布环境：写新旋律用 svs_melody（直接写画布、不入库），查看画布源文本用 canvas_read，改音高/时值/休止/词/移调用 canvas_edit，修改已有曲目先用 svs_canvas 的 load 把曲目载入画布再改，最后 svs_canvas save 入库。本工具的 edit / compose / lyrics update 已收敛到画布，调用会被拒绝并指引画布用法。
【曲库管理】song list、song brief <id>（需要逐行音符/静音细节时排查用）、song rename <id> <新名>、song intro <id> "<简介>"（省略=清空）、song delete <id> --yes、annotations 标注管理、import analyze/learn 学新歌入库；查合成配额用 "usage"；其它语法用 "help" 查全文。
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
四种来源严格四选一（不可同时传）：
1) 曲库：传 songId（+可选 variantId、range）。默认无需 lines、无需先看谱：使用已确认并沉淀的演唱音节直接唱；若报错提示某行缺音节，按提示为该行传一次 lines（显式音节，校验通过并唱成功后自动保存，之后同曲零参数可直接点唱）。
2) 当前会话画布：传 canvas: true（+可选 range）。默认复用画布已缓存的已确认音节；改过词/音的无缓存行按报错传一次 lines；只改某行读音可用 canvas_edit 的 syllables 参数。
3) 直接音符开唱：传 notes + syllables（+可选 bpm、meter、language）。notes 如 "C4:1 D4:0.5 R:0.5 E4:1"，可换行分句；syllables 空格分隔，严格每个非 R 音符一个 token（含拖音 "-"，SP 休止，AP 气口）。纯内存临时谱，不读写画布。
4) 旋律片段：传 fragmentId（来自 svs_melody 的 target:"fragment"），lines 行号按片段内 1-based 行号。
lines 格式：[{ line, syllables, language? }]；syllables 按该行有效语言书写：zh 写无声调拼音（汉字被拒，多音字由调用方显式判断），en 写英文音节（多音节词按音符拆成音节 token）；拖音续音符 "-" 可只写该行发声位（系统按「词」原位补 "-"），也可写满每音一个（含 "-"）；SP 休止、AP 气口。系统绝不自动 G2P 猜读音。
breatheAfter 可选（音符号，1-based；省略=不额外插换气，句间静音由编译器自动留白）。
音频通过 svs 的 "audio <jobId>"（可选 --mode voice|file）获取或发送。`,
    parameters: {
      type: 'object', additionalProperties: false, required: [],
      properties: {
        songId: { type: 'string', description: '曲库歌曲 id 或歌名（精确或不歧义的前缀）；与 canvas:true / notes / fragmentId 四选一。' },
        canvas: { type: 'boolean', description: 'true = 唱当前会话画布（创作/微调中的草稿）；与 songId / notes / fragmentId 四选一。' },
        variantId: { type: 'string', description: '曲库歌曲的变体 id（仅 songId 模式可用；省略=唱原曲）。' },
        fragmentId: { type: 'string', description: '旋律片段 id（来自 svs_melody target:"fragment"）；与 songId / canvas / notes 四选一。' },
        notes: { type: 'string', description: '直接音符模式（与 syllables 搭配）：空格分隔的 "音高:拍数" 与 "R:休止拍数"（如 "C4:1 D4:0.5 R:0.5 E4:1"，可换行分句）；不读不写画布。与 songId / canvas / fragmentId 四选一。' },
        syllables: { type: 'string', description: '仅 notes 模式用：空格分隔的演唱音节，严格每个非 R 音符一个 token（含拖音 "-"，SP 静音，AP 气口）；zh 写无声调拼音，en 写英文音节。' },
        bpm: { type: 'number', description: '仅 notes 模式用：速度 30–300，默认 90。' },
        meter: { type: 'array', items: { type: 'integer' }, description: '仅 notes 模式用：拍号两项整数，如 [4,4]，默认 [4,4]。' },
        range: { type: 'string', description: '"all"|"p4"|"p4..p7"，1-based；省略=唱全部（曲库/画布/片段）。' },
        lines: {
          type: 'array',
          description: '仅曲库/画布/片段模式用：本次显式指定（或更新）音节的行，[{ line, syllables, language? }]。可只给缺少已确认音节的行或想改读音的行，其余行自动复用已保存音节/非汉字原词；只改某行读音也可用 canvas_edit 的 syllables。',
          items: {
            type: 'object', additionalProperties: false, required: ['line', 'syllables'],
            properties: {
              line: { type: 'integer', description: '1-based 行号（曲库/画布按当前歌/画布行号，片段按片段内行号）。' },
              syllables: { type: 'string', description: '空格分隔；按该行有效 language 书写：zh 为无声调拼音（汉字被拒），en 为英文音节；可只写该行发声位（非 "-" 槽位，系统按该行「词」原位补 "-"），或写满每音一个含 "-"；SP 休止，AP 气口。' },
              language: { type: 'string', description: '可选。该行歌词语言短码（如 zh、en），覆盖请求级 language；用于一句一语言的混唱，会随音节一并保存，后续零参复唱沿用。' },
            },
          },
        },
        breatheAfter: {
          type: 'array',
          description: '换气位置的音符号（1-based，可选）；不可用的位置在送唱前即被拒绝。省略=不额外插换气。',
          items: { type: 'integer' },
        },
        language: { type: 'string', description: '可选。本次请求的歌词语言短码（如 zh、en），省略时用歌曲/画布/片段默认语言；须为所选声库支持的演唱语言；书写规则见 syllables。' },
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
      const hasSongId = optionalText(args.songId) !== undefined
      const canvasMode = args.canvas === true
      const hasNotes = optionalText(args.notes) !== undefined
      const hasFragment = optionalText(args.fragmentId) !== undefined
      const sourceCount = [hasSongId, canvasMode, hasNotes, hasFragment].filter(Boolean).length
      if (sourceCount === 0) {
        throw new Error('svs_sing 需要四种来源之一：songId（唱曲库）、canvas: true（唱当前会话画布）、notes + syllables（直接输入音符与音节开唱）、fragmentId（唱旋律片段）。')
      }
      if (sourceCount > 1) {
        throw new Error('svs_sing 的四种来源只能选一个：songId / canvas: true / notes / fragmentId，请勿同时传。')
      }
      const variantId = optionalText(args.variantId)
      if (variantId !== undefined && !hasSongId) throw new Error('variantId 只能在 songId 模式使用。')
      if (hasNotes) {
        if (args.lines !== undefined) throw new Error('notes 直接开唱模式不接受 lines（画布行音节数组）；请用 syllables 字符串（严格每个非 R 音符一个 token，含 "-" 拖音）。')
        if (typeof args.syllables !== 'string' || args.syllables.trim() === '') {
          throw new Error('notes 直接开唱模式需要 syllables：空格分隔，严格每个非 R 音符一个 token（含 "-" 拖音，SP 静音，AP 气口）。')
        }
        if (args.range !== undefined && optionalText(args.range) !== undefined) throw new Error('range 不能与 notes 模式同用；请直接删减 notes 或分次提交。')
      } else {
        if (args.syllables !== undefined) throw new Error('syllables 字符串仅用于 notes 直接开唱模式；唱曲库/画布/片段请用 lines: [{ line, syllables }]。')
        if (args.bpm !== undefined) throw new Error('bpm 仅用于 notes 直接开唱模式。')
        if (args.meter !== undefined) throw new Error('meter 仅用于 notes 直接开唱模式。')
      }

      const session = normalizeSession(context.session)
      let song, notes, lines, songId = null, inline = null, canvasState = null, fragment = null, fragmentId = null
      if (hasNotes) {
        inline = buildInlineScore({
          notes: args.notes,
          syllables: args.syllables,
          ...(args.bpm === undefined ? {} : { bpm: args.bpm }),
          ...(args.language === undefined ? {} : { language: args.language }),
          ...(args.meter === undefined ? {} : { meter: args.meter }),
        })
        song = inline.song
        notes = inline.notes
        lines = inline.lines
      } else if (canvasMode) {
        canvasState = requireCanvas(session)
        song = { id: `canvas:${sessionKey(session)}`, title: canvasState.title, bpm: canvasState.bpm, meter: canvasState.meter, language: canvasState.language }
        notes = canvasState.notes.map((note) => ({ ...note }))
        lines = canvasLines(canvasState)
      } else if (hasFragment) {
        fragmentId = optionalText(args.fragmentId)
        fragment = readFragment(fragmentId, session)
        song = { id: `fragment:${fragment.id}`, title: fragment.title, bpm: fragment.bpm, meter: fragment.meter, language: fragment.language }
        notes = fragment.notes.map((note) => ({ ...note }))
        lines = buildLines(notes, fragment.breaks)
      } else {
        const loaded = loadScore(service, args.songId, variantId)
        song = loaded.song
        notes = loaded.notes.map((note) => ({ ...note }))
        lines = loaded.lines
        songId = song.id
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

      const effectiveRange = inline !== null ? undefined : spokenRange(args.range, args.lines)
      let resolvedForSing
      let resolvedRange = null
      if (inline !== null) {
        resolvedForSing = inline.resolved
      } else {
        const lookupLine = (_lineNo, lineNotes) => {
          if (songId !== null) {
            const stored = lookupLineSyllables(songId, variantId, lineNotes)
            if (stored !== null) return stored
          }
          return pinyinCacheTokens(lineNotes)
        }
        resolvedRange = resolveRangeSyllables({
          notes,
          lines,
          range: effectiveRange,
          givenLines: args.lines,
          requestLanguage: language,
          lookupLine,
        })
        resolvedForSing = { syllables: resolvedRange.syllables, languages: resolvedRange.languages }
      }

      const provider = service.resolveSynth(config.synthProvider)
      const connection = activeConnection(config)
      const voice = config.defaultVoice === '' ? undefined : config.defaultVoice
      const singer = connection.singer || ''
      const request = singPayload(song, notes, lines, {
        range: effectiveRange,
        resolved: resolvedForSing,
        ...(args.breatheAfter === undefined ? {} : { breatheAfter: args.breatheAfter }),
        language,
        ...(provider.id === 'dcsynth' && singer !== '' ? { voice: singer } : voice === undefined ? {} : { voice }),
      })
      if (typeof provider.validate === 'function') provider.validate(request)

      // Persist only explicit lines whose tokens passed validation. Canvas and
      // fragments cache immediately; library songs write their sidecar only
      // after a render succeeds, so provider-rejected syllables never stick.
      if (canvasMode && resolvedRange !== null && resolvedRange.explicitNoteUpdates.size > 0) {
        applySyllableCache(canvasState, resolvedRange.explicitNoteUpdates)
        writeCanvas(canvasState)
      }
      if (fragment !== null && resolvedRange !== null && resolvedRange.explicitNoteUpdates.size > 0) {
        updateFragmentSyllables(fragmentId, session, resolvedRange.explicitNoteUpdates)
      }
      const libraryUpdates = songId !== null && resolvedRange !== null ? resolvedRange.explicitUpdates : []

      // The key names the render inputs that actually take effect: the voice
      // the request ended up with, plus whatever the provider resolves from its
      // own settings (a DCsynth connection's singer, speaker, engine, endpoint).
      // The fingerprint covers pitch/timing/roles/syllables so editing a canvas
      // without changing note count or lyrics still starts a new render.
      const providerKey = typeof provider.cacheKey === 'function' ? provider.cacheKey(request) : ''
      const key = [song.id, variantId ?? '', effectiveRange ?? 'all', request.voice ?? '', language, provider.id, providerKey, request.bpm, requestFingerprint(request)].join('|')
      // The compiler's rests and breaths are part of the request but not of the
      // song the caller wrote lyrics for, so they are counted and reported apart.
      const sung = request.notes.filter((note) => note.role === 'sing').length
      const rests = request.notes.filter((note) => note.role === 'rest').length
      const breaths = request.notes.filter((note) => note.role === 'breath').length
      const meta = { title: song.title, notes: sung, rests, breaths, etaSeconds: estimateSeconds(request), warnings: request.warnings ?? [] }

      const job = jobs.start({
        id: context.jobId,
        key,
        run: async (signal, jobId) => {
          const rendered = await render(provider, request, signal, mediaUrl, config, phrases, jobId)
          if (libraryUpdates.length > 0 && songId !== null) writeSyllableLines(songId, variantId, libraryUpdates)
          return { ...meta, jobId, ...rendered }
        },
      })

      if (job.status === 'ready') {
        if (libraryUpdates.length > 0 && songId !== null) writeSyllableLines(songId, variantId, libraryUpdates)
        return readyOf(job.value, job.id)
      }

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
 * Effective singing language of one line: explicit line override, then the
 * line's stored per-note language, then the request-level language.
 * @param {object[]} lineNotes
 * @param {string} lineOverride
 * @param {string} requestLanguage
 * @returns {string}
 */
function effectiveLineLanguage(lineNotes, lineOverride, requestLanguage) {
  const override = normalizeLanguage(lineOverride)
  if (override !== '') return override
  const stored = lineNotes.map((note) => normalizeLanguage(note.language)).find(Boolean)
  return stored || normalizeLanguage(requestLanguage) || DEFAULT_LANGUAGE
}

/**
 * Written `syllable` tokens can be sung as-is when they are explicit syllables:
 * no blanks, no leading melisma and no hanzi on a zh line.
 * @param {object[]} lineNotes
 * @param {string} lineLanguage
 * @returns {string[] | null}
 */
function lexicalTokens(lineNotes, lineLanguage) {
  const tokens = []
  for (const [index, note] of lineNotes.entries()) {
    const token = typeof note.syllable === 'string' ? note.syllable.trim() : ''
    if (token === '') return null
    if (index === 0 && token === '-') return null
    if (token !== '-' && isZhLanguage(lineLanguage) && HANZI.test(token)) return null
    tokens.push(token)
  }
  return tokens
}

/**
 * Confirmed syllables cached on notes' internal `pinyin` field.
 * @param {object[]} lineNotes
 * @returns {{ syllables: string[], languages: string[] } | null}
 */
function pinyinCacheTokens(lineNotes) {
  const tokens = []
  for (const note of lineNotes) {
    const token = typeof note.pinyin === 'string' ? note.pinyin.trim() : ''
    if (token === '') return null
    tokens.push(token)
  }
  return { syllables: tokens, languages: [] }
}

/**
 * Resolve one syllable per note of a range from explicit `lines`, cached
 * confirmed syllables or non-hanzi written syllables — never G2P.
 *
 * @param {{
 *   notes: object[], lines: object[], range?: string,
 *   givenLines?: object[], requestLanguage: string,
 *   lookupLine?: (lineNo: number, lineNotes: object[]) => { syllables: string[], languages: string[] } | null,
 * }} input
 * @returns {{
 *   range: { first: number, last: number, from: number, to: number },
 *   syllables: string[], languages: string[],
 *   explicitUpdates: { fingerprint: string, syllables: string[], languages: string[] }[],
 *   explicitNoteUpdates: Map<number, { syllable: string, language: string }>,
 * }}
 */
function resolveRangeSyllables({ notes, lines, range, givenLines, requestLanguage, lookupLine }) {
  const sel = resolveRange(range, lines)
  const where = range === undefined || range === '' ? 'the whole song' : `range ${range}`
  const given = new Map()
  if (givenLines !== undefined) {
    if (!Array.isArray(givenLines)) {
      throw new Error('lines 必须是数组，每项 { line, syllables, language? }。')
    }
    for (const entry of givenLines) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('lines 每项必须是 { line, syllables, language? } 对象。')
      }
      const number = Number(entry.line)
      if (!Number.isInteger(number)) {
        throw new Error(`lines 每项的 line 必须是整数行号（收到 ${JSON.stringify(entry.line)}）。`)
      }
      if (given.has(number)) throw new Error(`lines 里第 ${number} 行重复了，每行最多给一项。`)
      if (number < sel.from || number > sel.to) {
        throw new Error(`lines 第 ${number} 行不在本次演唱范围（${where}，第 ${sel.from}–${sel.to} 行）内。`)
      }
      if (entry.language !== undefined && entry.language !== null && typeof entry.language !== 'string') {
        throw new Error(`lines 第 ${number} 行的 language 必须是语言短码字符串（如 "zh"、"en"）。`)
      }
      given.set(number, entry)
    }
  }

  const flatSyllables = []
  const flatLanguages = []
  const explicitUpdates = []
  const explicitNoteUpdates = new Map()
  const missing = []

  for (let lineNo = sel.from; lineNo <= sel.to; lineNo++) {
    const line = lines[lineNo - 1]
    const lineNotes = notes.slice(line.first, line.last + 1)
    const templates = lineNotes.map((note) => note.syllable ?? '')
    const entry = given.get(lineNo)
    if (entry !== undefined && entry.syllables !== undefined && entry.syllables !== null && typeof entry.syllables !== 'string') {
      throw new Error(`lines 第 ${lineNo} 行的 syllables 必须是空格分隔的字符串。`)
    }
    const lineOverride = entry === undefined || entry.language === undefined || entry.language === null
      ? ''
      : parseLanguageCode(entry.language, { where: `lines 第 ${lineNo} 行 language`, optional: true })
    const lineLanguage = effectiveLineLanguage(lineNotes, lineOverride, requestLanguage)
    const raw = entry === undefined || entry.syllables === undefined || entry.syllables === null
      ? ''
      : entry.syllables.trim()
    let tokens = null
    let source = ''
    let storedLanguages = []
    if (raw !== '') {
      const split = raw.split(/\s+/).filter(Boolean)
      const expanded = expandSyllables(split, templates)
      if (expanded === null) {
        const count = lineNotes.length
        const slots = templates.filter((syllable) => syllable !== '-').length
        const choices = slots < count && slots > 0
          ? `每音一个（含 "-"）共 ${count} 个，或只写 ${slots} 个发声位（系统按「词」原位补 "-"）`
          : `每音一个（含 "-"）共 ${count} 个`
        throw new Error(`第 ${lineNo} 行有 ${count} 个音符，但 syllables 给了 ${split.length} 个音节；须${choices}。`)
      }
      tokens = expanded
      source = 'explicit'
    } else {
      const stored = typeof lookupLine === 'function' ? lookupLine(lineNo, lineNotes) : null
      if (stored !== null && typeof stored === 'object' && Array.isArray(stored.syllables)
        && stored.syllables.length === lineNotes.length
        && stored.syllables.every((token) => typeof token === 'string' && token.trim() !== '')) {
        tokens = stored.syllables.map((token) => token.trim())
        storedLanguages = Array.isArray(stored.languages) && stored.languages.length === lineNotes.length
          ? stored.languages.map((language) => normalizeLanguage(language))
          : []
        source = 'cached'
      } else {
        const lexical = lexicalTokens(lineNotes, lineLanguage)
        if (lexical !== null) {
          tokens = lexical
          source = 'lexical'
        }
      }
    }
    if (tokens === null) {
      missing.push({ lineNo, count: lineNotes.length, slots: templates.filter((syllable) => syllable !== '-').length })
      continue
    }
    const lineLanguages = []
    for (const [index, rawToken] of tokens.entries()) {
      const token = rawToken.trim()
      if (token === '') throw new Error(`第 ${lineNo} 行第 ${index + 1} 个音符的音节为空；每个音符都要有一个显式演唱音节。`)
      if (index === 0 && token === '-') {
        throw new Error(`第 ${lineNo} 行第 1 个音符的音节不能是 "-"（拖音只能接在前一个音后）。`)
      }
      const language = lineOverride || storedLanguages[index] || normalizeLanguage(lineNotes[index]?.language) || lineLanguage
      if (isZhLanguage(language) && HANZI.test(token)) {
        throw new Error(`第 ${lineNo} 行第 ${index + 1} 个音符的音节是汉字 ${JSON.stringify(token)}；zh 须写无声调拼音（例如 "hang"），其它语言写对应演唱音节。系统不会自动猜读音。`)
      }
      flatSyllables.push(token)
      flatLanguages.push(language)
      lineLanguages.push(language)
    }
    if (source === 'explicit') {
      for (const [index, token] of tokens.entries()) {
        explicitNoteUpdates.set(line.first + index, { syllable: token, language: lineOverride })
      }
      explicitUpdates.push({ fingerprint: lineFingerprint(lineNotes), syllables: tokens, languages: lineLanguages })
    }
  }

  if (missing.length > 0) {
    const scope = range === undefined || range === '' ? '' : `（范围 ${range}）`
    const rows = missing.map((item) => `第 ${item.lineNo} 行（${item.count} 音 / ${item.slots} 发声位）`).join('、')
    const example = missing.slice(0, 3).map((item) => `{ line: ${item.lineNo}, syllables: "…" }`).join('、')
    throw new Error(`缺少已确认的演唱音节${scope}：${rows}。请为这些行传一次 lines: [{ line, syllables }]（例如 ${example}），按该行有效语言显式书写每个音符的演唱音节（zh 写无声调拼音，汉字被拒；en 写英文音节）；可只写发声位（系统按「词」原位补 "-"），也可写满每音一个含 "-"；SP=休止，AP=气口。系统绝不自动 G2P 猜读音；校验通过并唱成功后会保存，后续同曲可直接点唱。`)
  }
  return { range: sel, syllables: flatSyllables, languages: flatLanguages, explicitUpdates, explicitNoteUpdates }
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
    description: `按照参数生成一段旋律（DCsynth 中文歌词旋律服务）。请确保你已加载过作曲 skill。
【输入】
- lines：中文歌词数组，一行一句（1–64 行）；中文按字对齐发声位。
- syllableCounts：无歌词/只想定节奏时，每行音节槽数数组（1–64 项，每项 1–127），系统用占位字「啦」重复生成对应长度的行驱动 API（返回 lyricProxy: true）。
- lines 与 syllableCounts 二选一（不可同时传，也不可都省略）。
- syllables：可选 string[]，与 lines/syllableCounts 等长，每行用空格给出该行各发声位的实际演唱音节（如 ["ni hao"]、["beau ti ful"]）；英文/非中文唱词可用 syllableCounts + syllables，或中文代理行 + syllables 覆盖成英文音节；zh 不要放汉字。不给则首唱时再按报错补。
- language：可选演唱语言短码（如 zh、en，默认 zh）；用英文 syllables 或英文唱词时传 "en"，落盘到画布/片段后试唱即按该语言发送。
【target 两种落点】
- canvas（默认）：直接作用于当前会话画布（省略 range=追加；传 range 如 "p5..p8"=替换这些行），返回紧凑回执（不含谱面 view）。画布已有内容时自动把可用的完整中文行（最多 16 行）作为前缀调 /v1/melody/continue 参考续写，只把新增段落写入画布，原前缀音符不改动；前缀含非汉字音节、音高超出 35–94 或拍号非 4/4 时自动回退独立生成，并在 warning 说明。
- fragment：不落画布，存为当前会话片段并返回 fragmentId + 全部原始信息（逐音 notes、breaks、tags、source 源文本、完整元数据）。用法：直接 svs_sing({ fragmentId }) 试唱；或 svs_canvas({ action: "apply", fragmentId, range? }) 原文写入画布；或自行改写 source/notes 后配合 canvas_edit 或 svs_sing({ notes, syllables }) 使用。
【intent 只能含以下 6 个可选字段，多传 422】
- section：${MELODY_SECTIONS.join(' / ')} 旋律倾向：缺省 verse。需配合音域/情绪才能拉开对比。
- mood：${MELODY_MOODS.join(' / ')}（缺省 neutral）。
- key：调性名字符串（"C"、"Am"、"F#m"），缺省 "C"。
- tempo：30–300 BPM（缺省 90），只写速度标记不改变模型节奏型。
- vocalRange：[最低音 MIDI, 最高音 MIDI]（35 ≤ 最低 < 最高 ≤ 94），如 [60, 74]。
- creativity：创意度 0–1；省略用模型默认。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['title'],
      properties: {
        title: { type: 'string', description: '标题。' },
        target: { type: 'string', enum: ['canvas', 'fragment'], description: '落点：canvas（默认）直接写入当前会话画布；fragment 存为会话片段并返回完整原始旋律信息供自行使用。' },
        lines: {
          type: 'array', items: { type: 'string' },
          description: '中文歌词，一行一句；1–64 行，每行去标点后 1–127 字符。与 syllableCounts 二选一。',
        },
        syllableCounts: {
          type: 'array', items: { type: 'integer' },
          description: '每行音节槽数（1–64 项，每项 1–127 整数）；无法写中文歌词时用占位字「啦」驱动 API。与 lines 二选一。',
        },
        syllables: {
          type: 'array', items: { type: 'string' },
          description: '可选：与 lines/syllableCounts 等长，每行空格分隔的演唱音节 token，数量须等于该行去重后的发声位数（syllableIndex 数）；如 en 写 ["beau ti ful"]；zh 写无声调拼音、不要汉字。',
        },
        language: {
          type: 'string',
          description: '可选：该旋律/片段的演唱语言短码（如 zh、en），默认 zh；英文唱词或英文 syllables 请传 "en"。',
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
        range: { type: 'string', description: '仅 target:"canvas" 用：替换画布行范围（如 "p5..p8"，1-based）；省略=追加/续写到画布末尾。target:"fragment" 不可传。' },
      },
    },
    output: {
      type: 'object', additionalProperties: false,
      required: ['target', 'fragmentId', 'title', 'key', 'bpm', 'section', 'mood', 'seed', 'lineCount', 'noteCount', 'durationSec', 'hint'],
      properties: {
        target: { type: 'string', description: 'canvas 或 fragment。' },
        fragmentId: { type: 'string', description: '本次生成的旋律片段 id（可 svs_sing({ fragmentId }) 试唱或 svs_canvas apply 落画）。' },
        title: { type: 'string', description: 'canvas：当前画布标题；fragment：片段标题。' },
        key: { type: 'string', description: '本次生成实际生效的调性。' },
        bpm: { type: 'number', description: 'canvas：当前画布 BPM；fragment：片段 BPM。' },
        section: { type: 'string', description: '本次生成段落标签。' },
        mood: { type: 'string', description: '本次生成情绪标签。' },
        seed: { type: 'integer', description: '本次实际使用的随机种子。' },
        lineCount: { type: 'integer', description: 'canvas：画布当前总行数；fragment：本片段行数。' },
        noteCount: { type: 'integer', description: 'canvas：画布当前总音符数；fragment：本片段音符数。' },
        durationSec: { type: 'number', description: 'canvas：画布总时长（秒）；fragment：本片段时长（秒）。' },
        writtenRange: { type: 'string', description: '仅 canvas：本次写入画布的行范围，如 "p1..p4"。' },
        meter: { type: 'array', items: { type: 'integer' }, description: '仅 fragment：拍号，如 [4,4]。' },
        intent: { type: 'object', description: '仅 fragment：本次请求的 intent 原样。' },
        lyricProxy: { type: 'boolean', description: '是否使用占位歌词（啦啦…）驱动生成；为 true 时请用 syllables 或自行改写唱词。' },
        notes: {
          type: 'array',
          description: '仅 fragment：逐音原始信息（首音 start 已归零）。',
          items: {
            type: 'object', additionalProperties: false,
            required: ['midi', 'start', 'dur', 'syllable', 'pinyin', 'groupId'],
            properties: {
              midi: { type: 'integer' },
              pitch: { type: 'string' },
              start: { type: 'number' },
              dur: { type: 'number' },
              syllable: { type: 'string' },
              pinyin: { type: 'string' },
              groupId: { type: 'string' },
              language: { type: 'string' },
            },
          },
        },
        breaks: { type: 'array', items: { type: 'integer' }, description: '仅 fragment：每行起始音符下标（第一个新行起）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '仅 fragment：每行段标签。' },
        source: { type: 'string', description: '仅 fragment：无行号画布源文本（可直接粘作 canvas_edit 的 old_string）。' },
        warning: { type: 'string', description: '非致命提示（如标点清洗、未参考画布前缀回退原因），有才返回。' },
        hint: { type: 'string', description: '下一步提示。' },
      },
    },
    async execute(args = {}, context = {}) {
      const target = args.target === undefined || args.target === null ? 'canvas' : String(args.target)
      if (target !== 'canvas' && target !== 'fragment') {
        throw new Error(`svs_melody 的 target 只能是 "canvas" 或 "fragment"（收到 ${JSON.stringify(args.target)}）。`)
      }
      const rangeArg = optionalText(args.range)
      const melodyLanguage = parseLanguageCode(optionalText(args.language) ?? DEFAULT_LANGUAGE, { where: 'svs_melody language' })
      if (target === 'fragment' && rangeArg !== undefined) {
        throw new Error('svs_melody 的 range 仅用于 target: "canvas"（替换画布行范围）；target: "fragment" 不落画布，请勿传 range。')
      }
      const { title, lines: requestLines, lyricProxy, syllables, request } = prepareMelodyInput(args)
      const session = normalizeSession(context.session)
      const prior = target === 'canvas' ? readCanvas(session) : null

      // Check the canvas before spending a melody call: an empty canvas cannot
      // be range-replaced, and appending under a new song title onto yesterday's
      // leftover draft would silently mix two songs.
      if (target === 'canvas') {
        if (rangeArg !== undefined && prior === null) {
          throw new Error(`画布当前为空，无法替换范围 ${rangeArg}；请先不带 range 生成第一段写入画布。`)
        }
        if (rangeArg === undefined && prior !== null && prior.notes.length > 0 && prior.title && prior.title !== title) {
          throw new Error(`画布上已有《${prior.title}》的草稿（${canvasLines(prior).length} 行，未入库），与本次 title《${title}》不同；为避免新歌追加到旧草稿，本次未生成。写新歌请先 svs_canvas({ action: "clear", title: "${title}" })；若确实要续写旧草稿，把 title 写成 "${prior.title}" 或传 range 替换指定行。`)
        }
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

      // Canvas continuation: reference the complete Chinese prefix lines that
      // stay untouched (all lines when appending, lines before the replaced
      // range otherwise). Local limitations fall back to /generate + warning;
      // a service error from /continue is surfaced directly.
      const MAX_PREFIX_LINES = 16
      let prefix = null
      let fallbackReason = ''
      if (target === 'canvas' && prior !== null && prior.notes.length > 0) {
        const priorLines = canvasLines(prior)
        let candidateLines = priorLines
        if (rangeArg !== undefined) {
          const sel = resolveRange(rangeArg, priorLines)
          candidateLines = priorLines.slice(0, sel.from - 1)
        }
        const budget = Math.max(0, 64 - requestLines.length)
        const maxPrefix = Math.min(MAX_PREFIX_LINES, budget)
        if (candidateLines.length === 0) {
          fallbackReason = rangeArg !== undefined
            ? `替换范围 ${rangeArg} 之前没有可参考的完整行`
            : '画布没有可参考的完整行'
        } else if (maxPrefix === 0) {
          fallbackReason = '续写行数已占满 64 行上限，无法再带前缀'
        } else if (typeof provider.generateMelodyContinue !== 'function') {
          fallbackReason = `合成服务 ${provider.id} 不支持旋律续写接口`
        } else if (!(Array.isArray(prior.meter) && prior.meter[0] === 4 && prior.meter[1] === 4)) {
          fallbackReason = `画布拍号 ${prior.meter?.[0] ?? 4}/${prior.meter?.[1] ?? 4} 不是 4/4，续写接口仅支持 4/4`
        } else {
          const slices = candidateLines.slice(-maxPrefix).map((line) => prior.notes.slice(line.first, line.last + 1))
          const built = buildContinuePrefix(slices)
          if (built.ok) prefix = built
          else fallbackReason = built.reason
        }
      }

      const signal = context.signal ?? new AbortController().signal
      let result
      let part
      let usedContinue = false
      if (prefix !== null) {
        result = await provider.generateMelodyContinue({
          ...request,
          prefixNotes: prefix.notes,
          prefixPpq: prefix.ppq,
          prefixLineCount: prefix.lineCount,
        }, signal)
        part = buildMelodyPart({ title, request, result, syllables, fromSentence: prefix.lineCount, lyricProxy })
        usedContinue = true
      } else {
        result = await provider.generateMelody(request, signal)
        part = buildMelodyPart({ title, request, result, syllables, lyricProxy })
        if (fallbackReason !== '') {
          part = { ...part, warnings: [`未参考画布前缀旋律（${fallbackReason}），已改为独立生成后拼接。`, ...part.warnings] }
        }
      }
      const warning = part.warnings.length === 0 ? undefined : part.warnings.join(' ')

      if (target === 'canvas') {
        // Re-read after the network wait so a concurrent edit in the same canvas is kept.
        const { state, writtenFrom, writtenTo } = placeNotesOnCanvas(readCanvas(session) ?? prior, {
          session,
          title,
          bpm: part.tempo,
          language: melodyLanguage,
          notes: part.notes,
          breaks: part.breaks,
          tags: part.tags,
          range: rangeArg,
        })
        writeCanvas(state)
        const writtenRange = writtenFrom === writtenTo ? `p${writtenFrom}` : `p${writtenFrom}..p${writtenTo}`
        const frag = writeFragment({
          session,
          title,
          bpm: part.tempo,
          language: melodyLanguage,
          key: part.info.key,
          section: part.info.section,
          mood: part.info.mood,
          seed: part.info.seed,
          intent: request.intent ?? {},
          lyricProxy,
          notes: part.notes,
          breaks: part.breaks,
          tags: part.tags,
        })
        const totalLines = canvasLines(state).length
        const lastNote = state.notes[state.notes.length - 1]
        const lastEnd = lastNote === undefined ? 0 : lastNote.start + lastNote.dur
        const durationSec = Math.round(((lastEnd * 60) / Math.max(1, state.bpm)) * 100) / 100
        return {
          target: 'canvas',
          fragmentId: frag.id,
          title: state.title,
          key: part.info.key,
          bpm: state.bpm,
          section: part.info.section,
          mood: part.info.mood,
          seed: part.info.seed,
          writtenRange,
          lineCount: totalLines,
          noteCount: state.notes.length,
          durationSec,
          lyricProxy: part.lyricProxy,
          ...(warning === undefined ? {} : { warning }),
          hint: `本次已写入画布第 ${writtenFrom}-${writtenTo} 行（${usedContinue ? '参考画布前缀续写' : '独立生成'}，未入库）；试唱 svs_sing({ canvas: true, range: "${writtenRange}" })，查看源文本用 canvas_read，改音/词/读音用 canvas_edit。显式传回 seed ${part.info.seed} 可复现此段。同一段已存为片段 ${frag.id}。`,
        }
      }

      const frag = writeFragment({
        session,
        title,
        bpm: part.tempo,
        language: melodyLanguage,
        key: part.info.key,
        section: part.info.section,
        mood: part.info.mood,
        seed: part.info.seed,
        intent: request.intent ?? {},
        lyricProxy,
        notes: part.notes,
        breaks: part.breaks,
        tags: part.tags,
      })
      const lastNote = frag.notes[frag.notes.length - 1]
      const lastEnd = lastNote === undefined ? 0 : lastNote.start + lastNote.dur
      const durationSec = Math.round(((lastEnd * 60) / Math.max(1, frag.bpm)) * 100) / 100
      return {
        target: 'fragment',
        fragmentId: frag.id,
        title,
        key: part.info.key,
        bpm: frag.bpm,
        meter: [...frag.meter],
        section: part.info.section,
        mood: part.info.mood,
        seed: part.info.seed,
        intent: request.intent ?? {},
        lyricProxy,
        lineCount: frag.tags.length,
        noteCount: frag.notes.length,
        durationSec,
        notes: frag.notes.map((note) => ({ ...note })),
        breaks: [...frag.breaks],
        tags: [...frag.tags],
        source: fragmentSourceText(frag),
        ...(warning === undefined ? {} : { warning }),
        hint: `旋律片段 ${frag.id} 已存好（24 小时内有效，属当前会话）。用法：① 试唱 svs_sing({ fragmentId: "${frag.id}" })（缺音节时传一次 lines，或生成时给 syllables）；② 原文写入画布 svs_canvas({ action: "apply", fragmentId: "${frag.id}" })（可带 range 替换指定行）；③ 自行改写：改 source 后配合 canvas_edit，或改 notes 后自行组合 notes 字符串传给 svs_sing({ notes, syllables })。`,
      }
    },
    render(value) {
      if (value.target === 'fragment') return JSON.stringify(value, null, 2)
      const warning = value.warning === undefined ? '' : `\n注意：${value.warning}`
      const proxy = value.lyricProxy === true ? '\n注意：歌词为占位字「啦」；请用 syllables 生成实际音节或用 canvas_edit 改写唱词后再正式试唱。' : ''
      return `已写入画布《${value.title}》第 ${value.writtenRange} 行（当前 ${value.lineCount} 行 / ${value.noteCount} 音 / ${value.durationSec}s，${value.bpm} BPM）· seed ${value.seed} · 片段 ${value.fragmentId}${warning}${proxy}\n${value.hint}`
    },
  }
}

/* ------------------------------------------------------------------ canvas */

function canvasTool({ service }) {
  return {
    name: 'svs_canvas',
    description: `当前会话画布草稿的生命周期管理（查看草稿用 canvas_read，改音/时值/词/读音/移调用 canvas_edit）。
【action 取值】
- load：把曲库已有曲目替换画布当前内容，可 undo。可选 range：只载入库曲的部分行、title。
- apply：把当前会话的旋律片段（来自 svs_melody 的 fragmentId）按片段原文写入画布（省略 range=追加，传 range 如 "p2..p4"=替换这些行），可 undo。可选 range、title。
- undo：回退到上一次写操作前的状态。自动保留最近 5 份快照。
- clear：清空画布开始下一首。清空前状态也会存快照，可 undo 找回。
- save：保存进曲库并返回 savedSongId。不传 songId：新建（或更新本画布上次保存的那首）；传 songId：覆盖保存到该已存在曲目（例如 load 进来的原曲 id，会更新它的音符/行界/BPM/标题，保留原曲 id、简介、创建时间与变体；若画布只是部分行，未载入的行会被替换掉；旧变体在新谱面上无法重放时会给出 warning），覆盖前请先征得用户同意。`,
    parameters: {
      type: 'object', additionalProperties: false, required: ['action'],
      properties: {
        action: { type: 'string', enum: ['load', 'apply', 'undo', 'clear', 'save'], description: '画布生命周期动作。' },
        range: { type: 'string', description: 'load：只载入库曲的部分行，如 "p2"、"p1..p4" 或 "all"；apply：可选目标替换行范围（如 "p2..p4"），省略=追加到画布末尾。' },
        songId: { type: 'string', description: 'load 必传（要载入的曲库歌曲 id 或歌名）；save 可选（显式指定要覆盖保存的已存在曲目 id，省略则新建或更新本画布已存曲目）。' },
        fragmentId: { type: 'string', description: 'apply 必传：旋律片段 id（来自 svs_melody target:"fragment" 的 fragmentId）。' },
        title: { type: 'string', description: '可选：load / apply 指定画布标题，clear 指定新标题。' },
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

      if (action === 'apply') {
        const fragmentId = optionalText(args.fragmentId)
        if (fragmentId === undefined) throw new Error('svs_canvas apply 需要 fragmentId（来自 svs_melody target:"fragment" 的 fragmentId）。')
        const frag = readFragment(fragmentId, session)
        const { state, writtenFrom, writtenTo } = placeNotesOnCanvas(readCanvas(session), {
          session,
          title: optionalText(args.title) ?? frag.title,
          bpm: frag.bpm,
          language: frag.language || 'zh',
          notes: frag.notes,
          breaks: frag.breaks,
          tags: frag.tags,
          range: rangeArg,
        })
        writeCanvas(state)
        const writtenRange = writtenFrom === writtenTo ? `p${writtenFrom}` : `p${writtenFrom}..p${writtenTo}`
        const view = renderCanvasView(state, { range: writtenRange, maxLines: 12 })
        return {
          action, title: state.title, lines: view.totalLines, notes: view.totalNotes, durationSec: view.durationSec,
          view: view.text, range: writtenRange,
          hint: `已把片段 ${frag.id}（《${frag.title}》）写入画布第 ${writtenFrom}-${writtenTo} 行（未入库）；试唱 svs_sing({ canvas: true, range: "${writtenRange}" })，改音/词/读音用 canvas_edit，入库用 save；误写可 undo。`,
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

      throw new Error(`svs_canvas 未知 action ${JSON.stringify(action)}；支持 load / apply / undo / clear / save。查看画布用 canvas_read，修改画布用 canvas_edit。`)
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
- 改音高/时值/休止/词、移调、平移用 canvas_edit；生成新段用 svs_melody。
- 试唱 svs_sing({ canvas: true }) 默认用画布已缓存的已确认音节与非汉字原词，无需先读本工具；只想改某行读音可用 canvas_edit 的 syllables。`,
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
    description: `编辑当前会话画布草稿（未入库），四种改法（改完只回显变更行的源文本）：
1) 字符串替换（首选）：传 old_string + new_string，或用 edits: [{old_string, new_string, replace_all?}] 一次批量多处。old_string 默认须在源文本中唯一：重复的旋律片段请多带相邻音符/词上下文；要一次改所有相同片段传 replace_all: true。改一行内的音高/时值/R 不影响其它行的 @起拍；可跨行替换整行来增删/移动乐句（删行让 new_string 为空）；改完各行间不得重叠（第 i 行末音结束拍 ≤ 第 i+1 行 @起拍），否则报错且整批不写入。改词时「词」token 数须等于该行非 R 音符数；未改字的拼音缓存自动保留。
2) 区间数值变换（不传 old_string/edits 时）：range（如 "5..8"、"p5..p8"，省略=全曲）+ transpose（±24 半音整数）和/或 shift（±64 拍）——只动 range 内行，不顺移其它行、不重新切句。
3) 只改某行读音（syllables）：syllables: [{line, syllables, language?}]，按行给已确认的演唱音节（zh 无声调拼音、en 英文音节），不看谱也能改发音；不改原词、不改音符位置；与字符串/数值改法互斥，可与 bpm/title 同用。
4) 可选 bpm（30–300）、title 改元数据。
任意失败整批不写入、不产生 undo 快照；每次成功调用可被 svs_canvas({ action: "undo" }) 整体撤销。`,
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        old_string: { type: 'string', description: '字符串替换：要被替换的精确片段（与 new_string 成对出现）。' },
        new_string: { type: 'string', description: '字符串替换：替换后的内容。' },
        replace_all: { type: 'boolean', description: '与 old_string/new_string 搭配：true 替换全部匹配。' },
        edits: { type: 'array', items: editItem, description: '批量替换数组，按顺序应用；不能与顶层 old_string 同用。' },
        syllables: {
          type: 'array',
          description: '只改某行已确认的演唱音节（不看谱）：[{ line, syllables, language? }]；与 old_string/new_string/edits/transpose/shift 互斥，可与 bpm/title 同用。',
          items: {
            type: 'object', additionalProperties: false, required: ['line', 'syllables'],
            properties: {
              line: { type: 'integer', description: '1-based 行号。' },
              syllables: { type: 'string', description: '空格分隔的演唱音节；zh 写无声调拼音（汉字被拒），en 写英文音节；可只写该行发声位（系统按「词」原位补 "-"），也可写满每音一个含 "-"；SP 休止，AP 气口。' },
              language: { type: 'string', description: '可选：该行演唱语言短码（如 zh、en）。' },
            },
          },
        },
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
        ...(args.syllables === undefined ? {} : { syllables: args.syllables }),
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
