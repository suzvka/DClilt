/**
 * Host-neutral error codes.
 *
 * Core functions describe *what* went wrong; each adapter decides how to say
 * it. An HTTP adapter maps a code onto a status, a chat adapter onto a
 * sentence, a CLI onto a printed line. Nothing in `core/` writes a response.
 *
 * @module svs/core/errors
 */

export const ERROR_CODES = Object.freeze({
  /** The caller sent something the contract cannot accept. */
  INVALID: 'invalid',
  /** The document, source or media does not exist. */
  NOT_FOUND: 'not-found',
  /** The document changed since the caller read it. */
  CONFLICT: 'conflict',
  /** The payload exceeds a configured limit. */
  TOO_LARGE: 'too-large',
  /** A remote service answered badly. */
  UPSTREAM: 'upstream',
})

/**
 * Build an error with a machine-readable code and optional structured details.
 *
 * @param {string} code One of {@link ERROR_CODES}.
 * @param {string} message Human-readable, free of transport details.
 * @param {Record<string, unknown>} [details] Extra fields for the adapter (e.g. `song`).
 * @returns {Error & { code: string }}
 */
export function svsError(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  return Object.assign(error, details)
}
