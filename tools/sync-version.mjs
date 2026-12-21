#!/usr/bin/env node
/**
 * Keep the DSH package version in sync with the project release version.
 *
 * `adapters/astrbot/metadata.yaml` is the version that the AstrBot automation
 * already bumps on every release; `CHANGELOG.md` must document that release.
 * This script copies that version into package.json (or only checks it with
 * `--check`, for local/CI verification).
 *
 * Run: node tools/sync-version.mjs [--check]
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const checkOnly = process.argv.includes('--check')
const metadataPath = join(root, 'adapters', 'astrbot', 'metadata.yaml')
const changelogPath = join(root, 'CHANGELOG.md')
const packagePath = join(root, 'package.json')

const metadata = readFileSync(metadataPath, 'utf8')
const match = metadata.match(/^version:\s*["']?([^"'\s#]+)["']?\s*$/m)
if (!match) {
  console.error(`sync-version: no top-level version in ${metadataPath}`)
  process.exit(1)
}
const version = match[1]
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`sync-version: invalid release version "${version}" in ${metadataPath}`)
  process.exit(1)
}

const changelog = readFileSync(changelogPath, 'utf8')
const latest = changelog.match(/^##\s+\[([^\]]+)\]/m)
if (!latest || latest[1] !== version) {
  console.error(
    `sync-version: latest CHANGELOG entry is ${latest ? latest[1] : '(none)'}, but metadata.yaml is ${version}`,
  )
  process.exit(1)
}

const packageText = readFileSync(packagePath, 'utf8')
const pkg = JSON.parse(packageText)
if (pkg.version === version) {
  console.log(`dsh-dclilt version ${version} is in sync`)
  process.exit(0)
}

if (checkOnly) {
  console.error(`sync-version: package.json is ${pkg.version}, expected ${version}; run \`npm run sync:version\``)
  process.exit(1)
}

// Replace only the top-level version token so the rest of the hand-formatted
// package.json stays byte-for-byte identical.
const updated = packageText.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`)
if (JSON.parse(updated).version !== version) {
  console.error('sync-version: could not update the top-level package.json version')
  process.exit(1)
}
writeFileSync(packagePath, updated)
console.log(`package.json version ${pkg.version} -> ${version}`)
