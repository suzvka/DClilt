/**
 * Cross-process synchronous write lock (lock file with exclusive create).
 *
 * Shared by song-manifest writes and per-canvas writes so a browser save, a bot
 * tool subprocess and a CLI invocation cannot overwrite each other's atomic
 * read-modify-write cycles. Re-entrant within one Node process for synchronous
 * callbacks: a caller holding `library.lock` may call `putSong`, which takes the
 * same lock again without deadlocking on its own lock file.
 *
 * @module svs/core/file-lock
 */

import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { ERROR_CODES, svsError } from './errors.js'

/** Lock paths already held by the current (single-threaded, sync-only) section. */
const heldInProcess = new Set()

/** @param {number} ms */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Run a synchronous mutation while holding `lockPath`.
 * Never `await` inside `fn`: process-local reentrancy relies on the section
 * completing synchronously.
 *
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @param {{ timeoutMs?: number, staleMs?: number }} [options]
 * @returns {T}
 */
export function withFileLock(lockPath, fn, { timeoutMs = 5_000, staleMs = 60_000 } = {}) {
  if (heldInProcess.has(lockPath)) return fn()

  mkdirSync(dirname(lockPath), { recursive: true })
  const token = randomBytes(8).toString('hex')
  const started = Date.now()
  let fd = null

  for (;;) {
    let created = false
    try {
      fd = openSync(lockPath, 'wx')
      created = true
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }), 'utf8')
      closeSync(fd)
      fd = null
      break
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd) } catch { /* already closed */ }
        fd = null
      }
      if (created) {
        // We created the lock file but failed to fill it: remove our own
        // partial file so other writers are not blocked until it goes stale.
        try { rmSync(lockPath, { force: true }) } catch { /* best effort */ }
        throw error
      }
      if (error?.code !== 'EEXIST') throw error
      try {
        const stat = statSync(lockPath)
        if (Date.now() - stat.mtimeMs > staleMs) rmSync(lockPath, { force: true })
      } catch {
        // The other holder just released its lock; retry immediately.
        continue
      }
      if (Date.now() - started >= timeoutMs) {
        throw svsError(ERROR_CODES.BUSY, '等待文件写锁超时，请稍后重试')
      }
      sleepSync(20)
    }
  }

  heldInProcess.add(lockPath)
  try {
    return fn()
  } finally {
    heldInProcess.delete(lockPath)
    try {
      const current = JSON.parse(readFileSync(lockPath, 'utf8'))
      if (current?.token === token) rmSync(lockPath, { force: true })
    } catch {
      // Best effort: lock file already removed or replaced by stale recovery.
    }
  }
}
