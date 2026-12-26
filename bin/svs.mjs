#!/usr/bin/env node
// Administrative verbs are deliberately unavailable through the model's svs tool.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createSvs } from '../core/index.js'
import { seedExamples } from '../core/examples.js'
import { runArgv, normalizeArgv, parseTokens, tokenize, lookupAudio } from '../core/cli.js'
import { DEFAULT_CONFIG, findVariant, readConfig, requireSong, svsHome } from '../core/library.js'
import { applyOps, resolveRange } from '../core/score.js'
import { publicConfig, saveSettings } from '../core/settings.js'

/**
 * Local convenience for `svs sing ID --syllables "wan feng ..."`: split one
 * flat whitespace-separated sequence across the song's lines so the tool gets
 * the standard `syllableLines` shape.
 */
function linesFromFlatSyllables(service, { songId, variantId, range }, raw) {
  const song = requireSong(songId)
  const wanted = typeof variantId === 'string' && variantId.trim() !== '' ? variantId.trim() : undefined
  const variant = findVariant(song, wanted)
  const lines = variant === undefined ? song.lines : applyOps(service, song, variant.ops).lines
  const sel = resolveRange(range, lines)
  const tokens = String(raw ?? '').trim().split(/\s+/).filter(Boolean)
  const expected = sel.last - sel.first + 1
  if (tokens.length !== expected) {
    throw Error(`--syllables has ${tokens.length} token(s) but the range has ${expected} note(s); give exactly one per note`)
  }
  const out = []
  let cursor = 0
  for (let lineNo = sel.from; lineNo <= sel.to; lineNo++) {
    const line = lines[lineNo - 1]
    const count = line.last - line.first + 1
    out.push({ line: lineNo, syllables: tokens.slice(cursor, cursor + count).join(' ') })
    cursor += count
  }
  return out
}

async function stdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
}

function config([verb, key, value, ...extra]) {
  if (verb === 'get') {
    if (value !== undefined || extra.length) throw Error('Expected config get [KEY]')
    const current = publicConfig()
    if (!key) return current
    if (!Object.hasOwn(current, key)) throw Error(`config ${key} is not public; omit the key to list config`)
    return current[key]
  }
  if (!Object.hasOwn(DEFAULT_CONFIG, key) || extra.length) throw Error('Expected config set KEY VALUE | unset KEY')
  if (verb === 'unset' && value === undefined) return saveSettings(key === 'dcsynthToken' ? { clearDcsynthToken: true } : { [key]: DEFAULT_CONFIG[key] })
  if (verb !== 'set') throw Error('Invalid config command')
  if (key === 'dcsynthToken') {
    if (value !== '--stdin' && value !== undefined) throw Error('Use config set dcsynthToken --stdin')
    return stdin().then(token => {
      if (!token.trim()) throw Error('Missing token on stdin')
      return saveSettings({ dcsynthToken: token })
    })
  }
  if (value === undefined) throw Error('Missing value')
  if (key === 'enableMockSynth' && !['true', 'false'].includes(value)) throw Error('Expected true or false')
  return saveSettings({ [key]: key === 'enableMockSynth' ? value === 'true' : value })
}

const STREAMED = Symbol('streamed')

/**
 * Whether this invocation only reads library data. Read-only starts skip
 * quarantined-song retries: no migration lock and no writes at startup.
 */
function isReadOnlyInvocation(argv) {
  const [verb] = argv
  if (verb === undefined || verb === 'help' || verb === '--help' || verb === '-h' || verb === 'version' || verb === '--version' || verb === '-v') return true
  if (verb === 'catalog' || verb === 'config') return true
  if (verb === 'tool' || verb === 'sing') return false
  let positional
  try { positional = parseTokens(normalizeArgv(argv)).positional } catch { return false }
  const [group, action] = positional
  return group === 'help' || group === 'caps' || group === 'audio' || group === 'usage' ||
    (group === 'guide' && action !== 'install' && action !== 'remove') ||
    (group === 'song' && (action === 'list' || action === 'show' || action === 'brief')) ||
    (group === 'lyrics' && action === 'show') ||
    (group === 'notes' && action === 'show') ||
    ((group === 'annotations' || group === 'annotation') && action === 'show')
}

async function execute(svs, [verb, ...args]) {
  if (verb === 'catalog') return svs.tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  if (verb === 'config') return config(args.filter(x => x !== '--json'))
  const { values: opt, positionals: [id, ...extra] } = parseArgs({ args, allowPositionals: true, options: {
    'read-only': { type: 'boolean' }, json: { type: 'boolean' }, async: { type: 'boolean' },
    ...Object.fromEntries('range variant wait args syllables language job-id session'.split(' ').map(k => [k, { type: 'string' }]))
  } })
  if (!id || extra.length) throw Error('Expected one song id or tool name')
  const tool = verb === 'tool' ? id : 'svs_' + verb
  const input = verb === 'tool' ? JSON.parse(opt.args ?? await stdin())
    : opt.syllables !== undefined && verb === 'sing'
      ? {
          songId: id, variantId: opt.variant, range: opt.range, language: opt.language,
          syllableLines: linesFromFlatSyllables(svs.service, { songId: id, variantId: opt.variant, range: opt.range }, opt.syllables),
        }
      : { songId: id, variantId: opt.variant, range: opt.range, language: opt.language }
  if (opt['read-only'] && tool !== 'svs_sing' && tool !== 'svs_canvas_read') {
    const [group, action] = parseTokens(normalizeArgv(tokenize(String(input.command ?? '')))).positional
    const readable = group === 'help' || group === 'caps' || group === 'audio' || group === 'usage' ||
      (group === 'guide' && action !== 'install' && action !== 'remove') ||
      (group === 'song' && (action === 'list' || action === 'show' || action === 'brief')) ||
      (group === 'lyrics' && action === 'show') ||
      (group === 'notes' && action === 'show') ||
      (group === 'annotations' && action === 'show')
    if (tool !== 'svs' || !readable) throw Error('Read-only library; enable allow_writes to edit')
  }
  const wait = Number(opt.wait ?? readConfig().timeoutMs)
  if (!Number.isSafeInteger(wait) || wait < 1 || wait > 2147483647) throw Error('Invalid --wait milliseconds')
  const signal = AbortSignal.timeout(wait)
  const ctx = { signal, ...(opt.session ? { session: opt.session } : {}), ...(opt['job-id'] ? { jobId: opt['job-id'] } : {}) }
  let result = await svs.invoke(tool, input, ctx)
  if (tool === 'svs_sing' && opt.async) {
    process.stdout.write(JSON.stringify(result) + '\n')
    if (result.status === 'pending') {
      const done = await svs.jobs.get(result.jobId).wait({ signal })
      const finalResult = done
        ? lookupAudio({ jobId: result.jobId, jobs: svs.jobs })
        : { status: 'failed', jobId: result.jobId, error: 'Render timed out' }
      process.stdout.write(JSON.stringify(finalResult) + '\n')
      if (finalResult.status === 'failed') process.exitCode = 1
    } else if (result.status === 'failed') {
      process.exitCode = 1
    }
    return STREAMED
  }
  if (tool === 'svs_sing' && result.status === 'pending') {
    const done = await svs.jobs.get(result.jobId).wait({ signal })
    result = done
      ? lookupAudio({ jobId: result.jobId, jobs: svs.jobs })
      : { status: 'failed', jobId: result.jobId, error: 'Render timed out' }
  }
  if (result.status === 'failed') process.exitCode = 1
  return result
}

const argv = process.argv.slice(2)
let svs
try {
  const hasDataDir = argv[0] === '--data-dir'
  const dir = hasDataDir ? argv.splice(0, 2)[1] : undefined
  if (argv[0] === 'version' || argv[0] === '--version' || argv[0] === '-v') {
    // Version never needs the library: skip migrations and seeding.
    console.log((await runArgv(argv)).output)
  } else {
    const dataDir = hasDataDir ? dir : svsHome()
    if (!dataDir) throw Error('Missing data directory')
    svs = createSvs({ dataDir: resolve(dataDir), retryQuarantine: !isReadOnlyInvocation(argv) })
    seedExamples()
    if (['catalog', 'config', 'tool', 'sing'].includes(argv[0])) {
      const out = await execute(svs, argv)
      if (out !== STREAMED) console.log(JSON.stringify(out))
    } else {
      const wantsInput = argv[0] === 'compose' || argv.includes('update') || (argv[0] === 'edit' && !argv.includes('--ops'))
      const input = wantsInput ? await stdin() : undefined
      console.log((await runArgv(argv, input, { service: svs.service, jobs: svs.jobs })).output)
      if (!argv.length || argv[0] === 'help') console.log('Local only: [--data-dir DIR] config get/set/unset | sing ID [--language zh] --syllables "wan feng ..." [--wait MS] [--async] | tool NAME --args JSON')
    }
  }
} catch (error) {
  console.error('svs: ' + error.message)
  process.exitCode = 1
} finally {
  svs?.dispose()
}
