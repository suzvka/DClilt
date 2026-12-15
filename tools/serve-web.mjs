#!/usr/bin/env node
/**
 * Serve `web/` for manual component work: `node tools/serve-web.mjs [port]`.
 * The demo page uses an in-memory transport, so no backend is involved.
 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../web/', import.meta.url))
const port = Number(process.argv[2] ?? 4310)
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

const server = createServer((req, res) => {
  const raw = decodeURIComponent((req.url ?? '/').split('?')[0])
  const path = normalize(raw === '/' ? '/demo.html' : raw).replace(/^(\.\.[/\\])+/, '')
  if (path.includes('..')) {
    res.writeHead(403).end()
    return
  }
  try {
    const bytes = readFileSync(join(root, path))
    res.writeHead(200, {
      'content-type': TYPES[extname(path)] ?? 'application/octet-stream',
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
    })
    res.end(bytes)
  } catch {
    res.writeHead(404).end('not found')
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`svs web demo: http://127.0.0.1:${port}/`)
})
