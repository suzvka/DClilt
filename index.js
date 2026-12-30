/**
 * dclilt — the DeepSeek Harness adapter for the SVS core.
 *
 * The core (`./core`) owns the contracts, the library, the score math and the
 * tool catalog. This file is the only part that knows DSH exists:
 *
 * - every catalog entry becomes a `defineTool`, with its schema translated from
 *   standard JSON Schema into the dialect that SDK accepts (`./dsh-schema.js`);
 * - a render that outlives the tool call is announced later through the calling
 *   agent (`agent.steer`), which is DSH's way to wake an idle conversation;
 * - the settings panel is served from `/svs`, and rendered audio from
 *   `/svs/media/<file>`.
 *
 * A different bot base gets its own file like this one; nothing else changes.
 *
 * @module dclilt
 */

import { analyze, preview, learn, publicSong } from './core/ingest.js'
import { publicConfig, saveSettings } from './core/settings.js'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createSvs, editSong, seedExamples } from './core/index.js'
import { midiFileName, songMidi } from './core/export/midi-exporter.js'
import { clearMedia, getSong, listSongs, mediaPath, mediaUsage, readConfig, removeSong } from './core/library.js'
import { toDshParameters, toDshSchema } from './dsh-schema.js'
import { connectionOf } from './core/providers.js'
import { probeConnectionUsage } from './core/usage.js'
import { ERROR_CODES, svsError } from './core/errors.js'
import { listCanvases } from './core/canvas.js'
import {
  SONG_EDITOR_CAPS, editorSongView, loadCanvasDocument, saveCanvasDocument, saveSongScore,
} from './core/score-workspace.js'
import { predictEditorSegmentDurations, renderEditorSegment } from './core/segment-render.js'
import { editorLexicon } from './core/lexicon.js'

/** Stable Loader identity. */
export const name = 'dsh-dclilt'

/** Services used by the Host half. `webServer` is optional and read with `ctx.get`. */
export const inject = ['tools']

const MAX_BODY = 8 * 1024 * 1024

/** State-changing HTTP methods admitted only for a verified owner identity. */
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/** Core error codes are transport-neutral; this is the one HTTP mapping. */
const STATUS_BY_CODE = {
  invalid: 400,
  'not-found': 404,
  conflict: 409,
  'too-large': 413,
  busy: 503,
  upstream: 502,
}

/** Absolute base URL of the Web carrier, captured at mount for media links. */
let publicBase = ''

/**
 * Register the singing tools and, when a Web carrier exists, the panel API.
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context.
 */
export function apply(ctx) {
  publicBase = ''
  const svs = createSvs({
    dataDir: join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'svs'),
    mediaUrl: (name) => `${publicBase}/svs/media/${name}`,
    effect: (fn) => ctx.effect(fn, 'dclilt registration'),
  })
  seedExamples()

  ctx.provide('svs', svs.service)
  ctx.effect(() => () => svs.dispose(), 'dclilt: core lifetime')

  for (const tool of svs.tools) registerTool(ctx, tool)

  // The web carrier may not be up when this plugin mounts (and may never be, on
  // a headless host), so routes register when the service appears instead of
  // being skipped at mount time.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    publicBase = baseUrlOfWebServer(webServer)
    registerRoutes(webCtx, svs.service, webServer)
  })
}

/* -------------------------------------------------------------------- tools */

/**
 * Map one catalog entry onto `defineTool`.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} tool
 */
function registerTool(ctx, tool) {
  ctx.tools.register(defineTool({
    name: tool.name,
    description: tool.description,
    parameters: toDshParameters(tool.parameters),
    output: {
      schema: toDshSchema(tool.output),
      render: (_args, value) => [{ type: 'text', text: tool.render(value) }],
    },
    execute: (args, exec) => tool.execute(args, {
      ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      // Host-level session abstraction: one canvas per calling agent session.
      ...(exec?.agent?.id ? { session: String(exec.agent.id) } : {}),
      // `svs_sing` returns pending immediately; once settled (ready or failed),
      // wake the calling agent with the cache index / result so it decides how to reply.
      ...(exec?.agent === undefined ? {} : {
        onSettled: (value) => { void announce(exec.agent, tool.render(value)) },
      }),
    }),
  }))
}

/**
 * Deliver a finished render into the conversation that asked for it.
 *
 * `steer` starts a turn when the agent is idle and lands at the next step
 * boundary when it is busy, so the model sees the audio without polling.
 * @param {any} agent The calling agent from the tool run context.
 * @param {string} text What to say.
 */
async function announce(agent, text) {
  /** @type {any} */
  let message
  try {
    // Prefer the real factory: it stamps a stable id and freezes the message.
    const llm = await import('@deepseek-ai/dsh-llm')
    message = llm.createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'svs' } })
  } catch {
    // The factory is not resolvable (older install, or a test harness): the
    // shape below is what `steer` consumes. DSH 0.3 steering wants an
    // identified message, so the fallback carries its own id.
    message = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'svs' } }
  }
  try {
    agent.steer(message)
  } catch {
    // The agent may have gone away; the pending jobId path still works.
  }
}

/* ------------------------------------------------------------------ helpers */

/**
 * Absolute base URL for media links, from the Web carrier's own address.
 * DSH 0.3 can serve TLS, so the carrier's `protocol` is honoured when present.
 * @param {any} webServer
 * @returns {string}
 */
function baseUrlOfWebServer(webServer) {
  const host = webServer?.host === '0.0.0.0' || webServer?.host === undefined ? '127.0.0.1' : webServer.host
  const protocol = webServer?.protocol === 'https:' ? 'https:' : 'http:'
  const urlHost = String(host).includes(':') && !String(host).startsWith('[') ? `[${host}]` : host
  return typeof webServer?.port === 'number' ? `${protocol}//${urlHost}:${webServer.port}` : ''
}

function headerValue(headers, name) {
  const raw = typeof headers?.get === 'function' ? headers.get(name) : headers?.[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  return String(value ?? '').trim()
}

/** Read the Host header from Node or Fetch headers, lowercased. */
function hostHeader(req) {
  return headerValue(req?.headers, 'host').toLowerCase()
}

/** A live owner Peer fixed by in-process Host code (never trusted from wire fields). */
function isOwnerPeer(peer) {
  if (peer === null || typeof peer !== 'object') return false
  if (peer.principal === null || typeof peer.principal !== 'object' || peer.principal.kind !== 'owner') return false
  return peer.signal?.aborted !== true
}

/**
 * CSRF guard for state-changing requests: reject cross-site Origin/Referer or
 * `Sec-Fetch-Site: cross-site` even if a cookie ever became ambient on a write.
 */
function isSameOriginWrite(req) {
  const site = headerValue(req?.headers, 'sec-fetch-site').toLowerCase()
  if (site !== '' && site !== 'same-origin' && site !== 'none') return false
  const host = hostHeader(req)
  const origin = headerValue(req?.headers, 'origin')
  const referer = headerValue(req?.headers, 'referer')
  const candidate = origin !== '' ? origin : referer
  if (candidate === '') return true
  try {
    const parsed = new URL(candidate)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && host !== '' && parsed.host.toLowerCase() === host
  } catch {
    return false
  }
}

/**
 * Confirm the caller identity before any panel operation runs.
 * DSH 0.3 WebServer admits `auth: 'required'` routes and passes the selected
 * owner Peer; only when a carrier hands over no Peer do we fall back to the
 * host connection service (0.2 `requestRejection`, else 0.3 `admit`). Every
 * missing, throwing or malformed host decision fails closed — never a
 * Host-header or loopback-only fallback.
 *
 * @param {any} ctx
 * @param {any} req
 * @param {any} peer
 * @returns {{ status: 'admitted' } | { status: 'rejected', code: number }}
 */
function callerAdmission(ctx, req, peer) {
  if (peer !== undefined && peer !== null) {
    return isOwnerPeer(peer) ? { status: 'admitted' } : { status: 'rejected', code: 403 }
  }
  try {
    const connection = ctx.get('connection')
    if (connection !== null && typeof connection === 'object') {
      if (typeof connection.requestRejection === 'function') {
        const rejected = connection.requestRejection({ headers: req.headers })
        if (rejected === undefined) return { status: 'admitted' }
        return { status: 'rejected', code: typeof rejected === 'number' ? rejected : 403 }
      }
      if (typeof connection.admit === 'function') {
        const admission = connection.admit({ headers: req.headers })
        if (admission?.peer !== undefined) {
          return isOwnerPeer(admission.peer) ? { status: 'admitted' } : { status: 'rejected', code: 403 }
        }
        if (typeof admission?.rejection === 'number') {
          return { status: 'rejected', code: admission.rejection }
        }
      }
    }
  } catch {
    // A throwing fence must never become an open door.
  }
  return { status: 'rejected', code: 403 }
}

/* ------------------------------------------------------------------- routes */

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./core/service.js').SvsService} service
 * @param {any} webServer
 */
function registerRoutes(ctx, service, webServer) {
  ctx.effect(() => webServer.register({
    kind: 'prefix',
    path: '/svs',
    // DSH 0.3 WebServer admits `required` through `webserver/authorize` before
    // dispatch and passes the verified Peer as the third handler argument;
    // anonymous and non-owner callers never reach config or data mutations.
    auth: 'required',
    handler: async (req, res, peer) => {
      const admission = callerAdmission(ctx, req, peer)
      if (admission.status !== 'admitted') {
        sendJson(res, admission.code, {
          error: admission.code === 401 ? '需要有效的宿主会话凭据' : '调用者身份未核验，拒绝访问此接口',
          code: 'HOST_IDENTITY_UNVERIFIED',
        })
        return
      }
      if (WRITE_METHODS.has(String(req.method ?? '').toUpperCase()) && !isSameOriginWrite(req)) {
        sendJson(res, 403, { error: '拒绝跨站写入请求', code: 'CROSS_ORIGIN_BLOCKED' })
        return
      }
      try {
        await route(service, req, res)
      } catch (error) {
        sendJson(res, STATUS_BY_CODE[error?.code] ?? 400, {
          error: messageOf(error),
          ...(typeof error?.code === 'string' ? { code: error.code } : {}),
          ...(error?.song ? { song: error.song } : {}),
          ...(error?.currentUpdatedAt ? { currentUpdatedAt: error.currentUpdatedAt } : {}),
        })
      }
    },
  }), 'dclilt: /svs route')
}

/**
 * @param {import('./core/service.js').SvsService} service
 * @param {any} req
 * @param {any} res
 */
async function route(service, req, res) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const path = url.pathname.startsWith('/svs') ? url.pathname.slice('/svs'.length) : url.pathname

  if (path.startsWith('/web/') && req.method === 'GET') {
    serveWebFile(res, path.slice('/web/'.length))
    return
  }

  if (path.startsWith('/media/') && req.method === 'GET') {
    serveMedia(res, path.slice('/media/'.length))
    return
  }

  if (path === '/api/capabilities' && req.method === 'GET') {
    sendJson(res, 200, { ...service.capabilities(readConfig().synthProvider), songEditor: { ...SONG_EDITOR_CAPS } })
    return
  }

  if (path === '/api/config') {
    if (req.method === 'GET') { sendJson(res, 200, publicConfig(readConfig())); return }
    if (req.method === 'POST') {
      const body = await readJson(req)
      sendJson(res, 200, saveSettings(body))
      return
    }
  }

  if (path === '/api/media') {
    if (req.method === 'GET') { sendJson(res, 200, mediaUsage()); return }
    if (req.method === 'DELETE') { sendJson(res, 200, clearMedia()); return }
  }

  if (path === '/api/dcsynth/voicebanks' && req.method === 'GET') {
    const config = readConfig()
    const providerId = url.searchParams.get('providerId') ?? undefined
    const connection = connectionOf(config, providerId)
    const base = String(connection.baseUrl || '').replace(/\/+$/, '')
    if (base === '') {
      sendJson(res, 400, { error: `服务商「${connection.name}」还没有填写 API 基础地址` })
      return
    }
    const response = await fetch(`${base}/v1/voicebanks`, { signal: AbortSignal.timeout(10_000) })
    if (!response.ok) { sendJson(res, 502, { error: `DCsynth voicebank catalog returned HTTP ${response.status}` }); return }
    const body = await response.json()
    sendJson(res, 200, { voicebanks: Array.isArray(body.voicebanks) ? body.voicebanks : [] })
    return
  }

  if (path === '/api/lexicon' && req.method === 'GET') {
    const language = url.searchParams.get('lang') ?? url.searchParams.get('language') ?? 'zh'
    sendJson(res, 200, await editorLexicon({ language }))
    return
  }

  if (path === '/api/usage' && req.method === 'GET') {
    const providerId = url.searchParams.get('providerId') ?? undefined
    sendJson(res, 200, await probeConnectionUsage(service, readConfig, providerId))
    return
  }

  if (path === '/api/analyze' && req.method === 'POST') {
    const config = readConfig()
    const bytes = await readBody(req, config.maxMidiBytes)
    const name = url.searchParams.get('name') ?? 'upload'
    const importerId = url.searchParams.get('importer') ?? undefined
    sendJson(res, 200, analyze(service, bytes, name, importerId))
    return
  }

  if (path === '/api/preview' && req.method === 'POST') {
    const body = await readJson(req)
    return sendJson(res, 200, preview(service, body))
  }

  if (path === '/api/canvases') {
    const key = url.searchParams.get('key')
    if (req.method === 'GET' && key === null) {
      sendJson(res, 200, { canvases: listCanvases() })
      return
    }
    if (req.method === 'GET') {
      sendJson(res, 200, loadCanvasDocument(key))
      return
    }
    if (req.method === 'PUT') {
      const body = await readJson(req)
      sendJson(res, 200, saveCanvasDocument(key ?? '', body))
      return
    }
  }

  if (path === '/api/songs/score' && (req.method === 'PUT' || req.method === 'PATCH')) {
    const body = await readJson(req)
    sendJson(res, 200, saveSongScore(url.searchParams.get('id') ?? '', body))
    return
  }

  if (path === '/api/editor/render' && req.method === 'POST') {
    const body = await readJson(req)
    const controller = new AbortController()
    const onResponseClose = () => {
      if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    }
    res.on?.('close', onResponseClose)
    try {
      const rendered = await renderEditorSegment(service, body, { signal: controller.signal })
      const bytes = Buffer.from(rendered.wav.buffer, rendered.wav.byteOffset, rendered.wav.byteLength)
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(bytes.byteLength),
        'cache-control': 'no-store',
        'x-segment-offset-sec': String(rendered.offsetSec ?? 0),
      })
      res.end(bytes)
    } finally {
      res.off?.('close', onResponseClose)
    }
    return
  }

  if (path === '/api/editor/predict' && req.method === 'POST') {
    const body = await readJson(req)
    const controller = new AbortController()
    const onResponseClose = () => {
      if (!res.writableEnded) controller.abort(new Error('client disconnected'))
    }
    res.on?.('close', onResponseClose)
    try {
      sendJson(res, 200, await predictEditorSegmentDurations(service, body, { signal: controller.signal }))
    } finally {
      res.off?.('close', onResponseClose)
    }
    return
  }

  if (path === '/api/songs/midi' && req.method === 'GET') {
    const song = getSong(url.searchParams.get('id') ?? '')
    if (song === undefined) { sendJson(res, 404, { error: 'no such song' }); return }
    const bytes = songMidi(song)
    const name = encodeRfc5987(midiFileName(song.title))
    res.writeHead(200, {
      'content-type': 'audio/midi',
      'content-length': String(bytes.byteLength),
      'content-disposition': `attachment; filename="song.mid"; filename*=UTF-8''${name}`,
      'cache-control': 'no-store',
    })
    res.end(bytes)
    return
  }

  if (path === '/api/songs') {
    if (req.method === 'GET' && url.searchParams.get('id') === null) {
      sendJson(res, 200, { songs: listSongs().map(publicSong) })
      return
    }
    if (req.method === 'GET') {
      const song = getSong(url.searchParams.get('id') ?? '')
      if (song === undefined) { sendJson(res, 404, { error: 'no such song' }); return }
      sendJson(res, 200, { song: editorSongView(song) })
      return
    }
    if (req.method === 'POST') {
      const body = await readJson(req)
      sendJson(res, 200, learn(service, body))
      return
    }
    if (req.method === 'PATCH') {
      const body = await readJson(req)
      sendJson(res, 200, { song: editSong(url.searchParams.get('id') ?? '', body) })
      return
    }
    if (req.method === 'DELETE') {
      const removed = removeSong(url.searchParams.get('id') ?? '')
      sendJson(res, removed ? 200 : 404, { removed })
      return
    }
  }

  sendJson(res, 404, { error: `no route for ${req.method} ${path}` })
}

/**
 * The browser half is a plain static module, so the same file can be served by
 * any base. Only this package's own assets are reachable.
 *
 * @param {any} res
 * @param {string} name
 */
const WEB_ASSETS = new Set(['svs-panel.js', 'score-editor.js'])

function serveWebFile(res, name) {
  if (!WEB_ASSETS.has(name)) {
    sendJson(res, 404, { error: 'no such asset' })
    return
  }
  let bytes
  try {
    bytes = readFileSync(new URL(`./web/${name}`, import.meta.url))
  } catch {
    sendJson(res, 404, { error: 'no such asset' })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
  })
  res.end(bytes)
}

/**
 * @param {any} res
 * @param {string} name
 */
function serveMedia(res, name) {
  let path
  try {
    path = mediaPath(name)
  } catch {
    sendJson(res, 400, { error: 'invalid media name' })
    return
  }
  let bytes
  try {
    bytes = readFileSync(path)
  } catch {
    sendJson(res, 404, { error: 'no such media' })
    return
  }
  const type = name.endsWith('.wav') ? 'audio/wav'
    : name.endsWith('.ogg') ? 'audio/ogg'
      : name.endsWith('.flac') ? 'audio/flac'
        : 'audio/mpeg'
  res.writeHead(200, { 'content-type': type, 'content-length': String(bytes.byteLength), 'cache-control': 'private, max-age=300' })
  res.end(bytes)
}

/**
 * @param {any} req
 * @param {number} limit
 * @returns {Promise<Uint8Array>}
 */
async function readBody(req, limit) {
  /** @type {Buffer[]} */
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > limit) throw svsError(ERROR_CODES.TOO_LARGE, `upload is larger than the configured ${limit} byte limit`)
    chunks.push(chunk)
  }
  if (total === 0) throw new Error('the request body is empty')
  return new Uint8Array(Buffer.concat(chunks))
}

/**
 * Percent-encode a header parameter value per RFC 5987 (encodeURIComponent
 * leaves `'()*` bare, which the header grammar does not allow).
 * @param {string} value
 * @returns {string}
 */
function encodeRfc5987(value) {
  return encodeURIComponent(value).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/**
 * @param {any} req
 * @returns {Promise<any>}
 */
async function readJson(req) {
  const bytes = await readBody(req, MAX_BODY)
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new Error('the request body is not valid JSON')
  }
}

/**
 * @param {any} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), 'cache-control': 'no-store' })
  res.end(text)
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
