import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const home = mkdtempSync(join(tmpdir(), 'svs-test-'))
const cli = fileURLToPath(new URL('../bin/svs.mjs', import.meta.url))
function run(args, input, fail = false) {
  const p = spawnSync(process.execPath, [cli, '--data-dir', home, ...args], { input: input ?? '', encoding: 'utf8', timeout: 10000 })
  assert.equal(p.status, fail ? 1 : 0, p.stderr || p.stdout)
  return fail ? p.stderr : JSON.parse(p.stdout)
}
const file = join(home, '晚 风.mid')
writeFileSync(file, Buffer.from('4d546864000000060000000101e04d54726b0000001600903c608360803c0000903e608360803e0000ff2f00','hex'))
const info = run(['import', 'analyze', file, '--json'])
assert.match(info.sha256, /^[0-9a-f]{64}$/)
assert.equal(info.candidates.length, 1)
assert.equal(run(['import', 'analyze', info.sha256, '--json']).sha256, info.sha256)
const args = ['import', 'learn', info.sha256, info.candidates[0].id, '--title', '晚 风', '--json']
const { song } = run(args)
assert.equal(song.title, '晚 风')
assert.equal(song.notes, 2)
assert.equal(song.lines, 1) // the notes run on, so the gap keeps them together
assert.equal(run(['song', 'breaks', song.id, '2', '--json']).lines.length, 2)
assert.match(run(['import', 'learn', info.sha256, info.candidates[0].id], '', true), /already learned/)
assert.match(run(['import', 'learn', info.sha256, 'nope'], '', true), /no line/)
assert.match(run(['tool', 'svs', '--read-only'], JSON.stringify({ command: 'import learn ' + info.sha256 + ' ' + info.candidates[0].id }), true), /Read-only/)
assert.match(run(['tool', 'svs', '--read-only'], JSON.stringify({ command: 'song delete ' + song.id + ' --yes' }), true), /Read-only/)
const edit = run(['edit', song.id, '--ops', '[{"kind":"transpose","range":"p1","semitones":1}]', '--json'])
assert.equal(edit.variantId, 'v1')
const config = run(['config', 'set', 'dcsynthToken', '--stdin'], 'test-value')
assert.ok(config.dcsynthTokenConfigured && !config.dcsynthToken)
run(['config', 'set', 'enableMockSynth', 'true'])
run(['config', 'set', 'synthProvider', 'mock'])
const ready = run(['tool', 'svs_sing'], JSON.stringify({ songId: song.id, variantId: 'v1', syllableLines: [{ line: 1, syllables: 'la' }, { line: 2, syllables: 'la' }], language: 'zh' }))
assert.equal(ready.status, 'ready')
assert.match(ready.jobId, /^j_[a-z0-9]+_[0-9a-f]{8}$/)
assert.equal(readFileSync(ready.file).toString('ascii', 0, 4), 'RIFF')
const fetched = run(['audio', ready.jobId, '--mode', 'file', '--json'])
assert.equal(fetched.status, 'ready')
assert.equal(fetched.file, ready.file)
assert.equal(fetched.mode, 'file')
assert.match(run(['tool', 'svs_sing'], JSON.stringify({ songId: song.id }), true), /缺少已确认的演唱音节/)
// Variant v1's confirmed syllables are cached in the sidecar: a plain sing works without lines.
const cachedSing = run(['tool', 'svs_sing'], JSON.stringify({ songId: song.id, variantId: 'v1' }))
assert.equal(cachedSing.status, 'ready')
const sung = run(['sing', song.id, '--variant', 'v1', '--language', 'zh', '--syllables', 'la la'])
assert.equal(sung.status, 'ready')
const roAudio = run(['tool', 'svs', '--read-only'], JSON.stringify({ command: `audio ${sung.jobId} --json` }))
assert.equal(JSON.parse(roAudio.output).status, 'ready')
console.log('Blocking CLI smoke tests passed')
