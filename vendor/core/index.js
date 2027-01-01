/**
 * The SVS core: contracts, storage, score math, jobs and the tool catalog.
 *
 * Nothing in this directory imports a host SDK. An adapter supplies three
 * things — where the library lives, how a rendered file becomes something the
 * base can deliver, and how to tie a registration to the base's lifecycle — and
 * gets back the service, the jobs and one `invoke()` entry point.
 *
 * @module svs/core
 */

import { midiImporter } from './import/midi-importer.js'
import { dspxImporter } from './import/dspx-importer.js'
import { createJobs } from './jobs.js'
import { configure, readConfig } from './library.js'
import { runStartupMigrations } from './migrations.js'
import { builtinOperations } from './ops.js'
import { SvsService } from './service.js'
import { createDcsynthSynth } from './synth/dcsynth.js'
import { createHttpSynth } from './synth/http.js'
import { createMockSynth } from './synth/mock.js'
import { createTools, dispatch } from './tools.js'

// The document edit and the settings file are core capabilities, not adapter
// concerns: a base that offers a panel reuses these rather than reimplementing
// the rules. Re-exported here so an adapter needs one import.
export { applyEdit, editSong } from './editing.js'
export { publicConfig, saveSettings } from './settings.js'
export { listSkills, readSkill } from './skills.js'
export { seedExamples } from './examples.js'
export { ERROR_CODES, svsError } from './errors.js'

/**
 * Build one installation.
 *
 * @param {{
 *   dataDir?: string,
 *   mediaUrl?: (name: string) => string,
 *   effect?: (fn: () => any) => () => void,
 *   jobs?: ReturnType<typeof createJobs>,
 *   retryQuarantine?: boolean,
 * }} [options]
 *   `dataDir` overrides the library location, `mediaUrl` turns a stored file
 *   name into a URL the base can serve, `effect` ties each registration to the
 *   host's lifecycle (the default runs it immediately and keeps the disposer),
 *   `retryQuarantine: false` (read-only process starts) skips retrying
 *   quarantined songs so reads never take the migration lock or rewrite files.
 * @returns {{
 *   service: SvsService,
 *   jobs: ReturnType<typeof createJobs>,
 *   tools: object[],
 *   invoke: (name: string, args: object, context?: object) => Promise<any>,
 *   dispose: () => void,
 * }}
 */
export function createSvs({ dataDir, mediaUrl, effect, jobs, retryQuarantine = true } = {}) {
  if (dataDir !== undefined) configure({ dataDir })
  // Convert legacy libraries/canvases once before any tool or route is served.
  runStartupMigrations({ retryQuarantine })

  /** @type {Array<() => void>} */
  const disposers = []
  const track = effect ?? ((fn) => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  })

  const service = new SvsService()
  const own = (fn) => {
    const dispose = track(fn)
    if (typeof dispose === 'function') disposers.push(dispose)
  }

  own(() => service.registerImporter(midiImporter))
  own(() => service.registerImporter(dspxImporter))
  own(() => service.registerSynth(createHttpSynth(readConfig)))
  own(() => service.registerSynth(createDcsynthSynth(readConfig)))
  if (readConfig().enableMockSynth) own(() => service.registerSynth(createMockSynth()))
  for (const operation of builtinOperations) own(() => service.registerOperation(operation))

  const jobRegistry = jobs ?? createJobs()
  const tools = createTools({ service, jobs: jobRegistry, mediaUrl })

  return {
    service,
    jobs: jobRegistry,
    tools,
    /**
     * One entry point for every calling convention: a model tool call, a slash
     * command, an HTTP request.
     * @param {string} name
     * @param {object} args
     * @param {{ signal?: AbortSignal, onSettled?: (value: object) => void }} [context]
     */
    async invoke(name, args, context) {
      return dispatch(tools, name, args, context)
    },
    dispose() {
      jobRegistry.dispose()
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}
