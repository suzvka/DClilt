#!/usr/bin/env node
/**
 * Bundle the piano-roll score workbench (`web/editor-src/index.jsx`) into one
 * self-contained ES module at `web/score-editor.js`.
 *
 * React, ReactDOM, Konva, react-konva and `@yungui/omni-score/react` are all
 * bundled together so `<svs-panel>` never ends up with two React instances.
 * Omni-score's stylesheet is imported as text and injected into the
 * `<svs-score-editor>` shadow root at runtime.
 *
 * Run: npm run build:web  (or: node tools/build-web.mjs)
 */
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outfile = join(root, 'web', 'score-editor.js')

const result = await build({
  absWorkingDir: root,
  entryPoints: ['web/editor-src/index.jsx'],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  jsx: 'automatic',
  minify: true,
  loader: { '.css': 'text' },
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
})

// The bundle runs in a browser inside a shadow root: no Node built-ins and no
// unresolved externals may sneak in.
const problems = []
for (const [input, info] of Object.entries(result.metafile.inputs)) {
  for (const imported of info.imports ?? []) {
    if (imported.external) problems.push(`${input} -> ${imported.path}`)
    if (imported.path.startsWith('node:') || imported.path.startsWith('fs')) {
      problems.push(`${input} -> ${imported.path}`)
    }
  }
}
const outputs = Object.values(result.metafile.outputs)
for (const output of outputs) {
  for (const imported of output.imports ?? []) {
    if (imported.external) problems.push(`${relative(root, outfile)} -> ${imported.path}`)
  }
}
if (problems.length > 0) {
  console.error('web/score-editor.js must be a self-contained browser bundle; found:')
  for (const line of problems) console.error(`  ${line}`)
  process.exit(1)
}

const bytes = readFileSync(outfile)
const kb = (value) => `${(value / 1024).toFixed(1)} kB`
console.log(`built web/score-editor.js: ${kb(bytes.byteLength)} (${kb(gzipSync(bytes).byteLength)} gzip)`)
