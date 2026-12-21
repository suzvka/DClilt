#!/usr/bin/env node
// Administrative verbs are deliberately unavailable through the model's svs tool.
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createSvs } from '../core/index.js'
import { seedExamples } from '../core/examples.js'
import { runArgv, parseTokens, tokenize } from '../core/cli.js'
import { DEFAULT_CONFIG, readConfig, svsHome } from '../core/library.js'
import { publicConfig, saveSettings } from '../core/settings.js'

async function stdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
}

function config([verb, key, value, ...extra]) {
  if (verb === 'get' && !key) return publicConfig()
  if (!Object.hasOwn(DEFAULT_CONFIG, key) || extra.length) throw Error('Expected config get | set KEY VALUE | unset KEY')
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

async function execute(svs, [verb, ...args]) {
  if (verb === 'catalog') return svs.tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  if (verb === 'config') return config(args.filter(x => x !== '--json'))
  const { values: opt, positionals: [id, ...extra] } = parseArgs({ args, allowPositionals: true, options: {
    'read-only': { type: 'boolean' }, json: { type: 'boolean' }, async: { type: 'boolean' },
    ...Object.fromEntries('range voice variant wait ops name args syllables language job-id mode'.split(' ').map(k => [k, { type: 'string' }]))
  } })
  if (!id || extra.length) throw Error('Expected one song id or tool name')
  const tool = verb === 'tool' ? id : 'svs_' + verb
  const input = verb === 'tool' ? JSON.parse(opt.args ?? await stdin()) : verb === 'edit'
    ? { songId: id, ops: JSON.parse(opt.ops ?? await stdin()), name: opt.name }
    : verb === 'audio'
      ? { jobId: id, ...(opt.mode ? { mode: opt.mode } : {}) }
      : { songId: id, variantId: opt.variant, range: opt.range, voice: opt.voice, language: opt.language, syllables: opt.syllables }
  if (opt['read-only'] && tool !== 'svs_sing' && tool !== 'svs_audio' && tool !== 'svs_usage') {
    const [group, action] = parseTokens(tokenize(String(input.command ?? ''))).positional
    const readable = group === 'help' || group === 'caps' ||
      (group === 'guide' && action !== 'install' && action !== 'remove') ||
      (group === 'song' && (action === 'list' || action === 'brief')) ||
      (group === 'lyrics' && action === 'show') ||
      (group === 'notes' && action === 'show') ||
      (group === 'annotations' && action === 'show')
    if (tool !== 'svs' || !readable) throw Error('Read-only library; enable allow_writes to edit')
  }
  const wait = Number(opt.wait ?? readConfig().timeoutMs)
  if (!Number.isSafeInteger(wait) || wait < 1 || wait > 2147483647) throw Error('Invalid --wait milliseconds')
  const signal = AbortSignal.timeout(wait)
  const ctx = { signal, ...(opt['job-id'] ? { jobId: opt['job-id'] } : {}) }
  let result = await svs.invoke(tool, input, ctx)
  if (tool === 'svs_sing' && opt.async) {
    process.stdout.write(JSON.stringify(result) + '\n')
    if (result.status === 'pending') {
      const done = await svs.jobs.get(result.jobId).wait({ signal })
      const finalResult = done
        ? await svs.invoke('svs_audio', { jobId: result.jobId })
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
      ? await svs.invoke('svs_audio', { jobId: result.jobId })
      : { status: 'failed', jobId: result.jobId, error: 'Render timed out' }
  }
  if (result.status === 'failed') process.exitCode = 1
  return result
}

const argv = process.argv.slice(2)
let svs
try {
  const dir = argv[0] === '--data-dir' ? argv.splice(0, 2)[1] : svsHome()
  if (!dir) throw Error('Missing data directory')
  svs = createSvs({ dataDir: resolve(dir) })
  seedExamples()
  if (['catalog', 'config', 'tool', 'edit', 'sing', 'audio'].includes(argv[0])) {
    const out = await execute(svs, argv)
    if (out !== STREAMED) console.log(JSON.stringify(out))
  } else {
    const input = argv[0] === 'compose' || argv.includes('update') ? await stdin() : undefined
    console.log((await runArgv(argv, input, { service: svs.service })).output)
    if (!argv.length || argv[0] === 'help') console.log('Local only: [--data-dir DIR] config get/set/unset | compose < score.json | edit ID --ops JSON | sing ID --language zh --syllables "wan feng ..." [--wait MS] [--async] | audio JOB_ID | tool NAME --args JSON')
  }
} catch (error) {
  console.error('svs: ' + error.message)
  process.exitCode = 1
} finally {
  svs?.dispose()
}
