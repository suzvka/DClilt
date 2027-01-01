/**
 * Named registry with loud duplicates and idempotent disposal.
 *
 * Small on purpose: the three seams need "exactly one entry per id, removed when
 * its owner unloads" and nothing else. Duplicate ids are rejected instead of
 * shadowed, because two importers or two synths claiming one id is a
 * composition bug the operator has to see.
 *
 * @module svs/core/registry
 */

/**
 * @template {{ id: string }} T
 * @param {{ label: string, validate: (entry: T) => void, keyOf?: (entry: T) => string }} options
 * @returns {{
 *   register: (entry: T) => () => void,
 *   get: (id: string) => T | undefined,
 *   require: (id: string) => T,
 *   list: () => T[],
 *   ids: () => string[],
 *   size: () => number,
 * }}
 */
export function createRegistry({ label, validate, keyOf = (entry) => entry.id }) {
  /** @type {Map<string, T>} */
  const entries = new Map()

  return {
    register(entry) {
      validate(entry)
      const key = keyOf(entry)
      if (entries.has(key)) {
        throw new Error(`${label} "${key}" is already registered; keys must be unique per process`)
      }
      entries.set(key, entry)
      return () => {
        // Only remove the exact entry this disposer installed, so a replace
        // followed by the old disposer cannot delete the new registration.
        if (entries.get(key) === entry) entries.delete(key)
      }
    },
    get(id) {
      return entries.get(id)
    },
    require(id) {
      const entry = entries.get(id)
      if (entry === undefined) {
        const known = [...entries.keys()].join(', ') || 'none'
        throw new Error(`no ${label} "${id}" is registered (registered: ${known})`)
      }
      return entry
    },
    list() {
      return [...entries.values()]
    },
    ids() {
      return [...entries.keys()]
    },
    size() {
      return entries.size
    },
  }
}