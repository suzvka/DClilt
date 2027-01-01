/**
 * MaiBot WebUI host for the shared `<svs-panel>` and its score editor.
 *
 * Mirrors the AstrBot and DSH adapters: the panel stays untouched and receives
 * a `transport` object. Every call goes through the injected `window.maibot`
 * bridge (`query('q', ...)` / `action('a', ...)`), which the dashboard starts
 * with its own token bucket and a hard client-side limit of two pending calls.
 * A small FIFO queue keeps at most two bridge calls in flight so the dashboard
 * never rejects a call for concurrency; long renders and large payloads use
 * the ticket / chunk protocol implemented by dclilt_bridge.py.
 */
import '../../../web/svs-panel.js'

/* global __SVS_SCORE_EDITOR_SOURCE__ */

const MAX_INFLIGHT = 2
const MAX_PAYLOAD_JSON_BYTES = 44000
const UPLOAD_CHUNK_BYTES = 24000
const JOB_POLL_MS = 600

const queue = []
let inflight = 0

function pump() {
  while (inflight < MAX_INFLIGHT && queue.length > 0) {
    const item = queue.shift()
    inflight += 1
    Promise.resolve()
      .then(() => item.task())
      .then(
        (value) => {
          inflight -= 1
          item.resolve(value)
          pump()
        },
        (error) => {
          inflight -= 1
          item.reject(error)
          pump()
        },
      )
  }
}

function schedule(task) {
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject })
    pump()
  })
}

function bytesToBase64(bytes) {
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

function base64Bytes(value) {
  const binary = atob(value ?? '')
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

async function transmit(op, payload, kind) {
  const bridge = window.maibot
  if (bridge === undefined) throw new Error('MaiBot 没有注入插件页面的 maibot 桥接')
  const args = { op, payload }
  const call = () => (kind === 'query' ? bridge.query('q', args) : bridge.action('a', args))
  const result = await schedule(call)
  if (result !== null && typeof result === 'object' && result.__dcliltError) {
    const detail = result.__dcliltError
    throw new Error(typeof detail?.message === 'string' && detail.message !== '' ? detail.message : '请求失败')
  }
  if (result !== null && typeof result === 'object' && typeof result.__chunked === 'string') {
    const parts = []
    let cursor = 0
    for (;;) {
      const slice = await rpc('result.chunk', { id: result.__chunked, start: cursor }, 'query')
      parts.push(typeof slice?.text === 'string' ? slice.text : '')
      if (slice?.done === true) break
      const next = Number(slice?.next)
      if (!Number.isFinite(next) || next <= cursor) throw new Error('分块结果读取异常')
      cursor = next
    }
    return JSON.parse(parts.join(''))
  }
  return result
}

async function rpc(op, fields = {}, kind = 'action') {
  const bytes = new TextEncoder().encode(JSON.stringify(fields ?? {}))
  if (bytes.length <= MAX_PAYLOAD_JSON_BYTES) return transmit(op, bytesToBase64(bytes), kind)
  // Large bodies exceed the host's per-call argument cap; stage them in the
  // bridge in chunks and send a short reference with the real op.
  const started = await rpc('payload.begin', {}, 'action')
  const id = started?.id
  if (typeof id !== 'string' || id === '') throw new Error('大请求初始化失败')
  try {
    for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK_BYTES) {
      const part = bytes.subarray(offset, Math.min(bytes.length, offset + UPLOAD_CHUNK_BYTES))
      await rpc('payload.chunk', { id, data: bytesToBase64(part) }, 'action')
    }
    const ref = bytesToBase64(new TextEncoder().encode(JSON.stringify({ __payloadRef: id })))
    return await transmit(op, ref, kind)
  } catch (error) {
    try {
      await rpc('payload.cancel', { id }, 'action')
    } catch {
      // best-effort cleanup
    }
    throw error
  }
}

async function pollTicket(ticket, signal) {
  let stopped = false
  const onAbort = () => {
    stopped = true
    void rpc('job.cancel', { ticket }, 'action').catch(() => {})
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    for (;;) {
      if (signal?.aborted || stopped) throw abortError(signal)
      await new Promise((resolve) => setTimeout(resolve, JOB_POLL_MS))
      if (signal?.aborted || stopped) throw abortError(signal)
      const state = await rpc('job.poll', { ticket }, 'query')
      if (state?.state === 'done') return state.value
      if (state?.state === 'failed') throw new Error(state.error || '任务失败')
      if (state?.state === 'cancelled') throw abortError(signal)
    }
  } finally {
    signal?.removeEventListener?.('abort', onAbort)
  }
}

async function callSlow(op, fields = {}, signal) {
  if (signal?.aborted) throw abortError(signal)
  const started = await rpc('job.start', { op, fields }, 'action')
  const ticket = started?.ticket
  if (typeof ticket !== 'string' || ticket === '') throw new Error('后台任务未返回任务凭证')
  return pollTicket(ticket, signal)
}

async function uploadScore(file, name) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new Error('缺少曲谱文件')
  const fileName = String(name || file.name || 'upload.mid')
  const bytes = new Uint8Array(await file.arrayBuffer())
  const started = await rpc('upload.begin', { name: fileName }, 'action')
  const id = started?.id
  if (typeof id !== 'string' || id === '') throw new Error('上传初始化失败')
  try {
    for (let offset = 0; offset < bytes.length; offset += UPLOAD_CHUNK_BYTES) {
      const part = bytes.subarray(offset, Math.min(bytes.length, offset + UPLOAD_CHUNK_BYTES))
      await rpc('upload.chunk', { id, data: bytesToBase64(part) }, 'action')
    }
    const startedAnalysis = await rpc('upload.finish', { id }, 'action')
    const ticket = startedAnalysis?.ticket
    if (typeof ticket !== 'string' || ticket === '') throw new Error('曲谱分析任务未返回任务凭证')
    return await pollTicket(ticket)
  } catch (error) {
    try {
      await rpc('upload.abort', { id }, 'action')
    } catch {
      // best-effort cleanup
    }
    throw error
  }
}

const transport = {
  capabilities: () => rpc('capabilities', {}, 'query'),
  listSongs: () => rpc('songs', {}, 'query'),
  getSong: (id) => rpc('song', { id }, 'query'),
  analyze: (file, name) => uploadScore(file, name),
  preview: (body) => callSlow('preview', { body }),
  createSong: (body) => callSlow('create', { body }),
  updateSong: (id, patch) => rpc('edit', { id, patch }, 'action'),
  deleteSong: (id) => rpc('delete', { id }, 'action'),
  exportSong: async (id) => {
    const value = await rpc('export.midi', { id }, 'query')
    return base64Bytes(value?.base64)
  },
  listCanvases: () => rpc('canvases', {}, 'query'),
  getCanvas: (key) => rpc('canvas.get', { key }, 'query'),
  saveCanvas: (key, patch) => rpc('canvas.save', { key, patch }, 'action'),
  saveSongScore: (id, patch) => rpc('score.save', { id, patch }, 'action'),
  renderSegment: async (body, options = {}) => {
    const value = await callSlow('segment.render', { body }, options?.signal)
    return { bytes: base64Bytes(value?.base64), offsetSec: Number(value?.offsetSec) || 0 }
  },
  predictDurations: async (body, options = {}) => {
    const value = await callSlow('segment.predict', { body }, options?.signal)
    return Array.isArray(value?.durations) ? value.durations : null
  },
  getConfig: () => rpc('config.get', {}, 'query'),
  saveConfig: (patch) => rpc('config.save', { patch }, 'action'),
  listVoicebanks: (providerId) => callSlow('voicebanks', providerId ? { providerId } : {}),
  getLexicon: (language) => callSlow('lexicon', language ? { language } : {}),
  providerUsage: (providerId) => callSlow('usage', providerId ? { providerId } : {}),
  mediaUsage: () => rpc('media.usage', {}, 'query'),
  clearMediaCache: () => rpc('media.clear', {}, 'action'),
  runtimeStatus: () => rpc('runtime.status', {}, 'query'),
  ensureRuntime: () => callSlow('runtime.ensure', {}),
}

const panel = document.getElementById('panel')
const status = document.getElementById('status')
const notice = document.getElementById('notice')

// The shared panel normally loads `score-editor.js` relative to its own module
// URL. Inside MaiBot's single-file sandboxed page there is no module URL and no
// network access, so the build step embeds the prebundled editor source here
// and we load it as a Blob module (CSP explicitly allows `blob:` scripts).
function installScoreEditorLoader() {
  const panelClass = customElements.get('svs-panel')
  if (panelClass === undefined) return
  if (typeof __SVS_SCORE_EDITOR_SOURCE__ !== 'string' || __SVS_SCORE_EDITOR_SOURCE__ === '') {
    throw new Error('乐谱编辑器资源缺失，请重新构建 MaiBot 插件包（npm run build:maibot）')
  }
  const moduleUrl = URL.createObjectURL(new Blob([__SVS_SCORE_EDITOR_SOURCE__], { type: 'text/javascript' }))
  panelClass.prototype._loadScoreEditorModule = () => import(moduleUrl)
}

installScoreEditorLoader()

function applyTheme() {
  const root = document.documentElement
  const styles = window.maibot?.context?.styles
  if (typeof styles === 'string' && styles !== '') {
    const style = document.getElementById('maibot-context-style') ?? document.createElement('style')
    style.id = 'maibot-context-style'
    if (style.textContent !== styles) style.textContent = styles
    if (!style.isConnected) document.head.append(style)
  }
  const theme = window.maibot?.context?.theme
  if (theme === 'dark' || theme === 'light') {
    root.classList.toggle('dark', theme === 'dark')
    root.style.colorScheme = theme
  }
  if (root.style.colorScheme === '') {
    const dark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches
    root.style.colorScheme = dark ? 'dark' : 'light'
    if (dark) root.classList.add('dark')
  }
}

async function main() {
  const bridge = window.maibot
  if (bridge === undefined) {
    status.textContent = 'MaiBot 没有注入插件页面桥接，无法读取曲库。'
    return
  }
  try {
    await bridge.ready
    applyTheme()
    window.addEventListener('maibot:context', (event) => {
      if (event?.detail && bridge.context === undefined) bridge.context = event.detail
      applyTheme()
    })
    panel.transport = transport
    panel.hidden = false
    status.remove()
    const caps = await transport.capabilities()
    if (caps?.writable === false) {
      notice.hidden = false
      notice.textContent = '当前为只读模式：无法修改曲库。'
    }
  } catch (error) {
    status.textContent = `曲库页面加载失败：${error?.message ?? error}`
  }
}

void main()
