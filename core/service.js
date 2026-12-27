/**
 * The `svs` service: the three operation surfaces, plus resolution.
 *
 * This is the only object other plugins, the tools and the panel talk to. It
 * owns the registries and two resolution rules:
 *
 * - **Import** picks the first registered importer whose `sniff()` claims the
 *   bytes, in registration order, so a specific format registers before a
 *   generic one.
 * - **Synthesis** picks the provider named by `config.synthProvider`, or the
 *   only registered one. A missing or ambiguous choice fails loud with the
 *   registered ids instead of silently picking a default.
 *
 * @module svs/core/service
 */

import { assertImporter, assertImported, assertOperation, assertSynth } from './contracts.js'
import { readMigrationStatus } from './migrations.js'
import { createRegistry } from './registry.js'
import { pluginVersion } from './version.js'

export class SvsService {
  constructor() {
    this.importers = createRegistry({ label: 'score importer', validate: assertImporter })
    this.operations = createRegistry({ label: 'edit operation', validate: assertOperation, keyOf: (operation) => operation.kind })
    this.synths = createRegistry({ label: 'synth provider', validate: assertSynth })
  }

  /* ------------------------------------------------------------ import seam */

  /**
   * Register a score importer.
   * @param {import('./contracts.js').ScoreImporter} importer
   * @returns {() => void} Disposer.
   */
  registerImporter(importer) {
    return this.importers.register(importer)
  }

  /**
   * Import bytes with the first importer that claims them.
   * @param {Uint8Array} bytes Raw upload.
   * @param {{ name?: string, importerId?: string }} options `importerId` forces one importer (the panel passes the id it rendered).
   * @returns {{ importer: import('./contracts.js').ScoreImporter, imported: import('./contracts.js').ImportedScore }}
   * @throws {Error} When no importer claims the bytes or the chosen one rejects them.
   */
  import(bytes, options = {}) {
    const importer = options.importerId === undefined
      ? this.detectImporter(bytes)
      : this.importers.require(options.importerId)
    if (options.importerId !== undefined && !importer.sniff(bytes)) {
      throw new Error(`${importer.label} does not recognize this file`)
    }
    const imported = importer.import(bytes, { name: options.name })
    assertImported(imported, importer.id)
    return { importer, imported }
  }

  /**
   * @param {Uint8Array} bytes
   * @returns {import('./contracts.js').ScoreImporter}
   * @throws {Error} When every registered importer declines the bytes.
   */
  detectImporter(bytes) {
    for (const importer of this.importers.list()) {
      if (importer.sniff(bytes)) return importer
    }
    const known = this.importers.list().map((importer) => `${importer.label} [${importer.id}: ${importer.extensions.join(', ')}]`).join(', ') || 'none'
    throw new Error(`no registered importer can parse this file as a score (unrecognized or corrupt format; supported formats: ${known})`)
  }

  /* ----------------------------------------------------------- edit seam */

  /**
   * Register one edit operation.
   * @param {import('./contracts.js').EditOperation} operation
   * @returns {() => void} Disposer.
   */
  registerOperation(operation) {
    return this.operations.register(operation)
  }

  /**
   * @param {string} kind
   * @returns {import('./contracts.js').EditOperation}
   * @throws {Error} With the registered kinds when the operation is unknown.
   */
  operation(kind) {
    try {
      return this.operations.require(kind)
    } catch {
      const known = this.operations.list().map((operation) => operation.kind).join(', ')
      throw new Error(`unknown operation ${JSON.stringify(kind)} (available: ${known})`)
    }
  }

  /* ---------------------------------------------------------- synth seam */

  /**
   * Register one singing service.
   * @param {import('./contracts.js').SynthProvider} provider
   * @returns {() => void} Disposer.
   */
  registerSynth(provider) {
    return this.synths.register(provider)
  }

  /**
   * Resolve the provider this deployment will sing through.
   * @param {string} [configuredId] `config.synthProvider`.
   * @returns {import('./contracts.js').SynthProvider}
   * @throws {Error} When nothing is registered, the configured id is missing, or
   *   more than one provider is registered without a selection.
   */
  resolveSynth(configuredId) {
    const all = this.synths.list()
    if (configuredId !== undefined && configuredId !== '') return this.synths.require(configuredId)
    if (all.length === 0) {
      throw new Error('no synth provider is registered, so nothing can be sung yet')
    }
    if (all.length > 1) {
      throw new Error(`several synth providers are registered (${all.map((provider) => provider.id).join(', ')}); set synthProvider in the SVS settings`)
    }
    return all[0]
  }

  /* -------------------------------------------------------- introspection */

  /**
   * What this deployment can do, as plain data for tools and the panel.
   * @param {string} [configuredId] `config.synthProvider`.
   * @returns {object} Capabilities.
   */
  capabilities(configuredId) {
    const synths = this.synths.list().map((provider) => ({
      id: provider.id,
      label: provider.label,
      selected: configuredId === undefined || configuredId === '' ? this.synths.size() === 1 && provider === this.synths.list()[0] : provider.id === configuredId,
      ...(provider.capabilities === undefined ? {} : provider.capabilities()),
    }))
    return {
      version: pluginVersion(),
      importers: this.importers.list().map((importer) => ({
        id: importer.id,
        label: importer.label,
        extensions: importer.extensions,
      })),
      operations: this.operations.list().map((operation) => ({
        kind: operation.kind,
        summary: operation.summary,
        fields: operation.fields,
      })),
      synths,
      migration: readMigrationStatus(),
    }
  }
}