/**
 * The running DClilt version.
 *
 * Read from the nearest package.json: the repo root when run from source, or
 * `vendor/package.json` inside the AstrBot plugin ZIP. tools/sync-version.mjs
 * keeps that field equal to `adapters/astrbot/metadata.yaml` and CHANGELOG.
 *
 * @module svs/core/version
 */

import { readFileSync } from 'node:fs'

const PACKAGE_JSON = new URL('../package.json', import.meta.url)

/** @type {string | undefined} */
let cached

/**
 * @returns {string} The release version, or "unknown" when package.json is missing or malformed.
 */
export function pluginVersion() {
  if (cached === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8'))
      cached = typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : 'unknown'
    } catch {
      cached = 'unknown'
    }
  }
  return cached
}
