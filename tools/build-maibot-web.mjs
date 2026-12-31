#!/usr/bin/env node
/**
 * Bundle the MaiBot WebUI page into one self-contained HTML file.
 *
 * The single bundle inlines `web/svs-panel.js`, its dynamic import of
 * `web/score-editor.js`, and the tiny MaiBot transport adapter
 * (`adapters/maibot/webui/app.js`). MaiBot custom pages run inside a sandboxed
 * iframe with CSP that only allows inline/blob scripts and data/blob media, so
 * the HTML must not reference any external script, stylesheet or module.
 *
 * Run: node tools/build-maibot-web.mjs --out <path/to/library.html>
 */
import { build } from 'esbuild'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MAX_HTML_BYTES = 2 * 1024 * 1024
const templatePath = resolve(root, 'adapters/maibot/webui/index.template.html')
const editorPath = resolve(root, 'web/score-editor.js')
if (!existsSync(editorPath)) {
  console.error('build-maibot-web: web/score-editor.js is missing; run `npm run build:web` first')
  process.exit(1)
}
const scoreEditorSource = readFileSync(editorPath, 'utf8')
const outArgIndex = process.argv.indexOf('--out')
if (outArgIndex >= 0 && process.argv[outArgIndex + 1] === undefined) {
  console.error('build-maibot-web: --out requires a path argument')
  process.exit(1)
}
const outfile = resolve(outArgIndex >= 0 ? process.argv[outArgIndex + 1] : resolve(root, '.out/maibot-web/library.html'))

const result = await build({
  absWorkingDir: root,
  entryPoints: ['adapters/maibot/webui/app.js'],
  outfile: 'maibot-web-inline.js',
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  metafile: true,
  define: {
    'process.env.NODE_ENV': '"production"',
    __SVS_SCORE_EDITOR_SOURCE__: JSON.stringify(scoreEditorSource),
  },
  logLevel: 'warning',
})

const problems = []
for (const [input, info] of Object.entries(result.metafile.inputs)) {
  for (const imported of info.imports ?? []) {
    if (imported.external) problems.push(`${input} -> external ${imported.path}`)
    if (imported.path.startsWith('node:')) problems.push(`${input} -> node builtin ${imported.path}`)
  }
}
for (const output of Object.values(result.metafile.outputs)) {
  for (const imported of output.imports ?? []) {
    if (imported.external) problems.push(`output -> external ${imported.path}`)
  }
}
if (problems.length > 0) {
  console.error('build-maibot-web: bundle must be self-contained; found:')
  for (const line of problems) console.error(`  ${line}`)
  process.exit(1)
}

const outputFiles = result.outputFiles ?? []
const jsOutputs = outputFiles.filter((file) => file.path.endsWith('.js'))
const otherOutputs = outputFiles.filter((file) => !file.path.endsWith('.js') && !file.path.endsWith('.map'))
if (jsOutputs.length !== 1 || otherOutputs.length > 0) {
  console.error(`build-maibot-web: expected one JS output, got ${outputFiles.map((file) => relative(root, file.path)).join(', ')}`)
  process.exit(1)
}

let code = jsOutputs[0].text
code = code.replace(/<\/script/gi, '<\\/script')
const template = readFileSync(templatePath, 'utf8')
if (!template.includes('<!-- MAIBOT_BUNDLE -->')) {
  console.error('build-maibot-web: template is missing the <!-- MAIBOT_BUNDLE --> placeholder')
  process.exit(1)
}
const html = template.replace('<!-- MAIBOT_BUNDLE -->', () => `<script>${code}</script>`)

const shell = html.slice(0, html.indexOf('<script>')) + html.slice(html.lastIndexOf('</script>') + '</script>'.length)
if (/<script\b[^>]*\bsrc\s*=/i.test(shell) || /<link\b[^>]*\bhref\s*=/i.test(shell)) {
  console.error('build-maibot-web: HTML shell must not reference external resources')
  process.exit(1)
}
const size = Buffer.byteLength(html, 'utf8')
if (size > MAX_HTML_BYTES) {
  console.error(`build-maibot-web: library.html is ${size} bytes, over the 2 MiB custom page limit`)
  process.exit(1)
}

mkdirSync(dirname(outfile), { recursive: true })
writeFileSync(outfile, html, 'utf8')
console.log(`built ${relative(root, outfile)}: ${size} bytes (JS ${Buffer.byteLength(code, 'utf8')} bytes)`)
