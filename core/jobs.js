/**
 * Background rendering jobs.
 *
 * A synth request outlives the tool call that started it. The job owns its own
 * `AbortController`, so cancelling a *wait* (a tool timeout, a user interrupt)
 * never cancels the render: that separation is the whole point of this module.
 *
 * Two rules keep it honest:
 *
 * - `wait()` resolves `true` when the job settled and `false` when the caller's
 *   deadline or abort won the race. It never rejects and never aborts the job.
 * - one `key` maps to one live job, so a model that retries a call gets the
 *   first job back instead of paying for a second render.
 *
 * @module svs/core/jobs
 */

import { randomBytes } from 'node:crypto'

/** Safe job identifier used as a media cache key and file stem. */
export const JOB_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/i

/** @returns {string} Globally unique, filesystem-safe render job id. */
export function newJobId(now = () => Date.now()) {
  const stamp = Math.max(0, Math.floor(now())).toString(36)
  return `j_${stamp}_${randomBytes(4).toString('hex')}`
}

/**
 * @typedef {{ id: string, key?: string, settled: 'running' | 'ready' | 'failed', createdAt: number, settledAt?: number, value?: any, error?: Error }} Job
 */

/**
 * @param {{ max?: number, ttlMs?: number, now?: () => number }} [options]
 *   `max` caps retained jobs, `ttlMs` is how long a finished job stays reusable.
 */
export function createJobs({ max = 64, ttlMs = 10 * 60_000, now = () => Date.now() } = {}) {
  /** @type {Map<string, any>} */
  const byId = new Map()
  /** @type {Map<string, any>} */
  const byKey = new Map()

  /**
   * Start (or reuse) one job. `run` receives the job's own signal and id.
   * @param {{ id?: string, key?: string, run: (signal: AbortSignal, id: string) => Promise<any> }} options
   * @returns {any} The job handle.
   */
  function start({ id, key, run }) {
    if (key !== undefined) {
      const existing = byKey.get(key)
      if (existing !== undefined && reusable(existing)) return handle(existing)
    }

    let jobId = id
    if (jobId !== undefined) {
      if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
        throw new Error(`invalid job id ${JSON.stringify(jobId)}`)
      }
      if (byId.has(jobId)) throw new Error(`job id ${JSON.stringify(jobId)} already exists`)
    } else {
      do {
        jobId = newJobId(now)
      } while (byId.has(jobId))
    }

    const job = {
      id: jobId,
      key,
      settled: 'running',
      createdAt: now(),
      controller: new AbortController(),
      value: undefined,
      error: undefined,
      /** @type {Set<(settled: boolean) => void>} */
      waiters: new Set(),
    }
    byId.set(job.id, job)
    if (key !== undefined) byKey.set(key, job)

    const settle = (ok, payload) => {
      if (job.settled !== 'running') return
      job.settled = ok ? 'ready' : 'failed'
      job.settledAt = now()
      if (ok) job.value = payload
      else job.error = payload instanceof Error ? payload : new Error(String(payload))
      for (const waiter of job.waiters) waiter(true)
      job.waiters.clear()
      evict()
    }

    Promise.resolve()
      .then(() => run(job.controller.signal, job.id))
      .then((value) => settle(true, value), (error) => settle(false, error))

    return handle(job)
  }

  /**
   * @param {any} job
   * @returns {any}
   */
  function handle(job) {
    return {
      id: job.id,
      key: job.key,
      get status() { return job.settled },
      get value() { return job.value },
      get error() { return job.error },
      /** Epoch ms when the job was started. */
      get createdAt() { return job.createdAt },
      /** Epoch ms when it finished, or `undefined` while running. */
      get settledAt() { return job.settledAt },
      /**
       * Block until the job settles, or until the deadline/abort wins.
       * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
       * @returns {Promise<boolean>} `true` when settled, `false` when still running.
       */
      wait({ timeoutMs = 0, signal } = {}) {
        if (job.settled !== 'running') return Promise.resolve(true)
        return new Promise((resolve) => {
          let done = false
          /** @type {any} */
          let timer
          const finish = (settled) => {
            if (done) return
            done = true
            if (timer !== undefined) clearTimeout(timer)
            if (signal !== undefined) signal.removeEventListener('abort', onAbort)
            job.waiters.delete(waiter)
            resolve(settled)
          }
          const waiter = (settled) => finish(settled)
          const onAbort = () => finish(false)
          if (signal !== undefined && signal.aborted) { finish(false); return }
          job.waiters.add(waiter)
          if (timeoutMs > 0) timer = setTimeout(() => finish(false), timeoutMs)
          if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
        })
      },
      /** Ask the provider to stop. The job settles as failed with this reason. */
      cancel(reason = 'cancelled') {
        if (job.settled === 'running') job.controller.abort(reason)
      },
    }
  }

  /** @param {any} job */
  function reusable(job) {
    if (job.settled === 'running') return true
    if (job.settled === 'ready') return now() - (job.settledAt ?? job.createdAt) < ttlMs
    return false
  }

  function evict() {
    if (byId.size <= max) return
    const settled = [...byId.values()]
      .filter((job) => job.settled !== 'running')
      .sort((a, b) => (a.settledAt ?? 0) - (b.settledAt ?? 0))
    for (const job of settled) {
      if (byId.size <= max) break
      byId.delete(job.id)
      if (job.key !== undefined && byKey.get(job.key) === job) byKey.delete(job.key)
    }
  }

  return {
    start,
    /** @param {string} id @returns {any} The handle, or `undefined`. */
    get(id) {
      const job = byId.get(id)
      return job === undefined ? undefined : handle(job)
    },
    /** @returns {number} Retained job count. */
    size() {
      return byId.size
    },
    /** Every retained job id, oldest first. */
    ids() {
      return [...byId.keys()]
    },
    /** Abort every running job. Called on adapter unload. */
    dispose() {
      for (const job of byId.values()) {
        if (job.settled === 'running') job.controller.abort('disposed')
      }
      byId.clear()
      byKey.clear()
    },
  }
}
