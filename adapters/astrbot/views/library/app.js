/**
 * AstrBot page host for the shared `<svs-panel>`.
 *
 * The iframe cannot read dashboard cookies, so every call goes through the
 * injected `window.AstrBotPluginView` bridge: `apiPost('rpc', …)` for JSON and
 * `upload('analyze', file)` for the score bytes. The Python handler behind
 * `rpc` validates the logged-in user for writes and forwards the request to
 * `vendor/bin/svs-api.mjs`.
 */
import './svs-panel.js'

const bridge = window.AstrBotPluginView ?? window.AstrBotPluginPage
const panel = document.getElementById('panel')
const status = document.getElementById('status')
const notice = document.getElementById('notice')

/** Both a success envelope and a plain value are accepted. */
function unwrap(result) {
  if (result !== null && typeof result === 'object' && 'ok' in result) {
    if (result.ok !== true) {
      const error = result.error ?? {}
      const failure = new Error(error.message || 'SVS 请求失败')
      failure.code = typeof error.code === 'string' ? error.code : 'internal'
      throw failure
    }
    return result.value
  }
  return result
}

const rpc = (op, fields = {}) => bridge.apiPost('rpc', { op, ...fields }).then(unwrap)

function base64Bytes(value) {
  const binary = atob(value ?? '')
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

/**
 * `apiPost` cannot abort the underlying HTTP request, but resolving the
 * caller as soon as omni-score aborts lets the render queue (and duration
 * prediction) discard stale work immediately instead of keeping the lane busy.
 */
function withAbort(pending, signal) {
  if (!signal) return pending
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (result) => {
        signal.removeEventListener('abort', onAbort)
        resolve(result)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function showReadOnly(writable) {
  if (writable) {
    notice.hidden = true
    return
  }
  notice.hidden = false
  notice.textContent = '当前未登录 AstrBot WebUI：曲库页面只读；登录后刷新即可编辑。'
}

const transport = {
  capabilities: async () => {
    const caps = await rpc('capabilities')
    showReadOnly(caps.writable === true)
    return caps
  },
  listSongs: () => rpc('songs'),
  getSong: (id) => rpc('song', { id }),
  analyze: (file) => bridge.upload('analyze', file).then(unwrap),
  preview: (body) => rpc('preview', { body }),
  createSong: (body) => rpc('create', { body }),
  updateSong: (id, patch) => rpc('edit', { id, patch }),
  deleteSong: (id) => rpc('delete', { id }),
  exportSong: async (id) => {
    const value = await rpc('export.midi', { id })
    return base64Bytes(value?.base64)
  },
  listCanvases: () => rpc('canvases'),
  getCanvas: (key) => rpc('canvas.get', { key }),
  saveCanvas: (key, patch) => rpc('canvas.save', { key, patch }),
  saveSongScore: (id, patch) => rpc('score.save', { id, patch }),
  renderSegment: async (body, options = {}) => {
    const signal = options?.signal
    if (signal?.aborted) throw abortError(signal)
    const value = await withAbort(rpc('segment.render', { body }), signal)
    return { bytes: base64Bytes(value?.base64), offsetSec: Number(value?.offsetSec) || 0 }
  },
  predictDurations: async (body, options = {}) => {
    const signal = options?.signal
    if (signal?.aborted) throw abortError(signal)
    const value = await withAbort(rpc('segment.predict', { body }), signal)
    return Array.isArray(value?.durations) ? value.durations : null
  },
  getConfig: () => rpc('config.get'),
  saveConfig: (patch) => rpc('config.save', { patch }),
  listVoicebanks: (providerId) => rpc('voicebanks', providerId ? { providerId } : {}),
  getLexicon: (language) => rpc('lexicon', { language }),
  providerUsage: (providerId) => rpc('usage', providerId ? { providerId } : {}),
  mediaUsage: () => rpc('media.usage'),
  clearMediaCache: () => rpc('media.clear'),
  runtimeStatus: () => rpc('runtime.status'),
  ensureRuntime: () => rpc('runtime.ensure'),
}

const darkQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null
let lastContext = {}

function applyTheme(context) {
  lastContext = context ?? {}
  const colors = lastContext.themeColors ?? {}
  const set = (name, value) => {
    if (typeof value === 'string' && value !== '') document.documentElement.style.setProperty(name, value)
  }
  set('--svs-fg', colors.primaryText || colors['on-surface'])
  set('--svs-muted', colors.secondaryText)
  set('--svs-layer', colors.surface || colors.background)
  set('--svs-layer2', colors.background || colors.surface)
  set('--svs-border', colors.border)
  const dark = typeof lastContext.isDark === 'boolean' ? lastContext.isDark : Boolean(darkQuery?.matches)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
}

darkQuery?.addEventListener?.('change', () => applyTheme(lastContext))

if (bridge === undefined) {
  status.textContent = 'AstrBot 没有注入插件页面 SDK，无法读取曲库。'
} else {
  try {
    const context = await bridge.ready()
    applyTheme(context)
    panel.transport = transport
    panel.hidden = false
    status.remove()
  } catch (error) {
    status.textContent = `曲库页面加载失败：${error?.message ?? error}`
  }
}
