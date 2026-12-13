/**
 * Translate a standard JSON Schema into the dialect `defineTool` accepts.
 *
 * The core writes portable schemas (`required: ["a", "b"]`). The tool SDK used
 * by DeepSeek Harness describes requiredness as a boolean on the property and
 * rejects the standard array outright:
 *
 * ```
 * defineTool({ output: { schema: { required: ['a'] } } })
 * → "unsupported JSON schema: schema.required is not supported by the value schema DSL"
 * ```
 *
 * So the adapter converts on the way out. `parameters` is a bare property map
 * there, which is why it gets its own helper.
 *
 * @module dsh-svs/dsh-schema
 */

/**
 * @param {any} node Standard JSON Schema node.
 * @returns {any} The same shape with per-property `required: true` flags.
 */
export function toDshSchema(node) {
  return convert(node)
}

/**
 * @param {any} schema Standard JSON Schema object.
 * @returns {Record<string, any>} The property map `defineTool` calls `parameters`.
 */
export function toDshParameters(schema) {
  if (schema === undefined || schema === null) return {}
  const converted = convert(schema)
  return converted.properties ?? {}
}

/**
 * @param {any} node
 * @returns {any}
 */
function convert(node) {
  if (Array.isArray(node)) return node.map(convert)
  if (node === null || typeof node !== 'object') return node

  /** @type {Record<string, any>} */
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'required' && Array.isArray(value)) {
      // Lifted onto the properties below; the array itself is not understood.
      continue
    }
    if (key === 'properties' && value !== null && typeof value === 'object') {
      /** @type {Record<string, any>} */
      const properties = {}
      for (const [name, property] of Object.entries(value)) properties[name] = convert(property)
      out.properties = properties
      continue
    }
    if (key === 'items') {
      out.items = Array.isArray(value) ? value.map(convert) : convert(value)
      continue
    }
    if (key === 'additionalProperties') {
      out.additionalProperties = value !== null && typeof value === 'object' ? convert(value) : value
      continue
    }
    if (key === 'oneOf' || key === 'anyOf' || key === 'allOf') {
      out[key] = Array.isArray(value) ? value.map(convert) : value
      continue
    }
    out[key] = value
  }

  const required = node.required
  if (Array.isArray(required) && out.properties !== undefined) {
    for (const name of required) {
      if (out.properties[name] === undefined) continue
      out.properties[name] = { ...out.properties[name], required: true }
    }
  }
  return out
}
