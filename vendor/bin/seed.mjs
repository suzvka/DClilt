#!/usr/bin/env node
// One-off startup script: install the bundled example songs into a fresh library.
// Run at adapter load (see adapters/astrbot/main.py); `svs` also seeds on start.
import { resolve } from 'node:path'
import { createSvs } from '../core/index.js'
import { seedExamples } from '../core/examples.js'
import { svsHome } from '../core/library.js'

const argv = process.argv.slice(2)
try {
  const dir = argv[0] === '--data-dir' ? argv[1] : svsHome()
  if (!dir) throw Error('Missing data directory')
  createSvs({ dataDir: resolve(dir) })
  console.log(JSON.stringify(seedExamples()))
} catch (error) {
  console.error('seed: ' + error.message)
  process.exitCode = 1
}
