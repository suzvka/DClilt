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
const info = run(['import', file, '--dry-run'])
const args = ['import', file, '--candidate', info.candidates[0].id, '--breaks', '1']
const { song } = run(args)
assert.equal(song.lines, 2)
assert.match(run(args, '', true), /already learned/)
assert.match(run(['tool', 'svs', '--read-only'], JSON.stringify({ command: 'song delete ' + song.id + ' --yes' }), true), /Read-only/)
const edit = run(['edit', song.id, '--ops', '[{"kind":"transpose","range":"p1","semitones":1}]'])
assert.equal(edit.variantId, 'v1')
const config = run(['config', 'set', 'dcsynthToken', '--stdin'], 'test-value')
assert.ok(config.dcsynthTokenConfigured && !config.dcsynthToken)
run(['config', 'set', 'enableMockSynth', 'true'])
run(['config', 'set', 'synthProvider', 'mock'])
// The imported song has no stored lyric yet, so a render names the note.
assert.match(run(['tool', 'svs_sing'], JSON.stringify({ songId: song.id, variantId: 'v1' }), true), /no stored lyric/)
// A per-line override still sings without one.
const ready = run(['tool', 'svs_sing'], JSON.stringify({ songId: song.id, variantId: 'v1', lines: [{ line: 1, syllables: 'la la' }] }))
assert.equal(ready.status, 'ready')
assert.equal(readFileSync(ready.file).toString('ascii', 0, 4), 'RIFF')
// With stored lyrics, the blocking verbs need no syllables at all.
run(['tool', 'svs'], JSON.stringify({
  command: `lyrics update ${song.id}`,
  input: '# START_UPDATE 1\nla\n# END_UPDATE\n# START_UPDATE 2\nha\n# END_UPDATE',
}))
const sung = run(['sing', song.id, '--variant', 'v1'])
assert.equal(sung.status, 'ready')
// A directly given score renders through the same blocking path…
const score = run(['tool', 'svs_sing_score'], JSON.stringify({
  notes: [{ midi: 60, start: 0, dur: 1, syllable: '晚' }, { midi: 62, start: 1, dur: 1, syllable: '风' }],
  bpm: 120, name: 'Blocking',
}))
assert.equal(score.status, 'ready')
assert.equal(score.title, 'Blocking')
// …and both render tools are allowed in read-only mode: they write nothing.
const readOnly = run(['tool', 'svs_sing_score', '--read-only'], JSON.stringify({
  notes: [{ midi: 60, start: 0, dur: 1, syllable: 'la' }], bpm: 120,
}))
assert.equal(readOnly.status, 'ready')
console.log('Blocking CLI smoke tests passed')
