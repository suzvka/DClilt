#!/usr/bin/env node
/**
 * JSON bridge for hosts that cannot import the core themselves.
 *
 * One request on stdin, one response on stdout:
 *
 *   node bin/svs-api.mjs --data-dir DIR <<'JSON'
 *   {"op":"songs"}
 *   JSON
 *
 * Every op returns `{ ok: true, value }` or `{ ok: false, error: { code, message } }`
 * and exits 0 for handled failures, so a chat-side adapter (AstrBot's Python
 * plugin, a shell script) can map the code instead of parsing stderr.
 *
 * Ops: capabilities, songs, song, edit, score.save, canvases, canvas.get, canvas.save,
 * segment.render, segment.predict, delete, analyze, preview, create, export.midi, config.get, config.save,
 * voicebanks, lexicon, usage, media.usage, media.clear.
 */
import { readFileSync } from 'node:fs'
import { analyze, learn, preview, publicSong } from '../core/ingest.js'
import { createSvs } from '../core/index.js'
import { seedExamples } from '../core/examples.js'
import { editSong } from '../core/editing.js'
import { midiFileName, songMidi } from '../core/export/midi-exporter.js'
import { ERROR_CODES, svsError } from '../core/errors.js'
import { clearMedia, getSong, listSongs, mediaUsage, readConfig, removeSong } from '../core/library.js'
import { publicConfig, saveSettings } from '../core/settings.js'
import { connectionOf } from '../core/providers.js'
import { probeConnectionUsage } from '../core/usage.js'
import { listCanvases } from '../core/canvas.js'
import {
  SONG_EDITOR_CAPS, editorSongView, loadCanvasDocument, saveCanvasDocument, saveSongScore,
} from '../core/score-workspace.js'
import { predictEditorSegmentDurations, renderEditorSegment } from '../core/segment-render.js'
import { editorLexicon } from '../core/lexicon.js'

async function stdinText() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
}

function requireString(value, name) {
  if (typeof value !== 'string' || value === '') {
    throw svsError(ERROR_CODES.INVALID, `${name} must be a non-empty string`)
  }
  return value
}

/** Overall bound for one segment render / prediction through the stateless bridge (Python waits 120s). */
const SEGMENT_RENDER_TIMEOUT_MS = 100_000

async function runSegmentTimeout(run, label) {
  try {
    return await run()
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR') {
      throw svsError(ERROR_CODES.UPSTREAM, `${label}超时（超过 ${Math.round(SEGMENT_RENDER_TIMEOUT_MS / 1000)} 秒），请稍后重试。`)
    }
    throw error
  }
}

async function dispatch(svs, request) {
  switch (request.op) {
    case 'capabilities': {
      return {
        ...svs.service.capabilities(readConfig().synthProvider),
        songEditor: { ...SONG_EDITOR_CAPS },
      }
    }
    case 'songs':
      return { songs: listSongs().map(publicSong) }
    case 'song': {
      const song = getSong(requireString(request.id, 'id'))
      if (song === undefined) throw svsError(ERROR_CODES.NOT_FOUND, 'no such song')
      return { song: editorSongView(song) }
    }
    case 'edit':
      return { song: editSong(requireString(request.id, 'id'), request.patch ?? {}) }
    case 'delete': {
      const id = requireString(request.id, 'id')
      if (!removeSong(id)) throw svsError(ERROR_CODES.NOT_FOUND, `no song has id ${JSON.stringify(id)}`)
      return { removed: true }
    }
    case 'analyze': {
      const file = requireString(request.file, 'file')
      const name = typeof request.name === 'string' && request.name !== '' ? request.name : 'upload'
      return analyze(svs.service, readFileSync(file), name)
    }
    case 'preview':
      return preview(svs.service, request.body ?? {})
    case 'canvases':
      return { canvases: listCanvases() }
    case 'canvas.get':
      return loadCanvasDocument(requireString(request.key, 'key'))
    case 'canvas.save':
      return saveCanvasDocument(requireString(request.key, 'key'), request.patch ?? {})
    case 'score.save':
      return saveSongScore(requireString(request.id, 'id'), request.patch ?? {})
    case 'segment.render': {
      const rendered = await runSegmentTimeout(() => renderEditorSegment(svs.service, request.body ?? {}, {
        signal: AbortSignal.timeout(SEGMENT_RENDER_TIMEOUT_MS),
      }), '单段合成')
      return {
        base64: Buffer.from(rendered.wav.buffer, rendered.wav.byteOffset, rendered.wav.byteLength).toString('base64'),
        sampleRate: rendered.sampleRate,
        seconds: rendered.seconds,
        offsetSec: rendered.offsetSec ?? 0,
      }
    }
    case 'segment.predict':
      return runSegmentTimeout(() => predictEditorSegmentDurations(svs.service, request.body ?? {}, {
        signal: AbortSignal.timeout(SEGMENT_RENDER_TIMEOUT_MS),
      }), '音素时长预测')
    case 'create':
      return learn(svs.service, request.body ?? {})
    case 'export.midi': {
      const song = getSong(requireString(request.id, 'id'))
      if (song === undefined) throw svsError(ERROR_CODES.NOT_FOUND, 'no such song')
      return { name: midiFileName(song.title), base64: Buffer.from(songMidi(song)).toString('base64') }
    }
    case 'config.get':
      return publicConfig(readConfig())
    case 'config.save':
      return saveSettings(request.patch ?? {})
    case 'voicebanks': {
      const config = readConfig()
      const providerId = typeof request.providerId === 'string' && request.providerId !== '' ? request.providerId : undefined
      const connection = connectionOf(config, providerId)
      const base = String(connection.baseUrl || '').replace(/\/+$/, '')
      if (base === '') {
        throw svsError(ERROR_CODES.INVALID, `服务商「${connection.name}」还没有填写 API 基础地址`)
      }
      const response = await fetch(`${base}/v1/voicebanks`, { signal: AbortSignal.timeout(10_000) })
      if (!response.ok) {
        throw svsError(ERROR_CODES.UPSTREAM, `DCsynth voicebank catalog returned HTTP ${response.status}`)
      }
      const body = await response.json()
      return { voicebanks: Array.isArray(body.voicebanks) ? body.voicebanks : [] }
    }
    case 'lexicon':
      return editorLexicon({
        language: typeof request.language === 'string' ? request.language : '',
        force: request.force === true,
      })
    case 'usage': {
      const providerId = typeof request.providerId === 'string' && request.providerId !== '' ? request.providerId : undefined
      return probeConnectionUsage(svs.service, readConfig, providerId)
    }
    case 'media.usage':
      return mediaUsage()
    case 'media.clear':
      return clearMedia()
    default:
      throw svsError(ERROR_CODES.INVALID, `unknown api op ${JSON.stringify(request.op)}`)
  }
}

const argv = process.argv.slice(2)
let dataDir
for (let index = 0; index < argv.length; index++) {
  if (argv[index] === '--data-dir') {
    dataDir = argv[index + 1]
    index++
  }
}

/** Ops that only read state: they skip quarantine retries at startup. */
const READ_ONLY_OPS = new Set(['capabilities', 'songs', 'song', 'export.midi', 'config.get', 'voicebanks', 'lexicon', 'usage', 'media.usage', 'canvases', 'canvas.get', 'segment.render', 'segment.predict'])

let svs
try {
  const input = await stdinText()
  let request
  try {
    request = JSON.parse(input === '' ? '{}' : input)
  } catch {
    throw svsError(ERROR_CODES.INVALID, 'the request body is not valid JSON')
  }
  svs = createSvs({
    ...(dataDir === undefined ? {} : { dataDir }),
    retryQuarantine: !READ_ONLY_OPS.has(request?.op),
  })
  seedExamples()
  const value = await dispatch(svs, request)
  process.stdout.write(JSON.stringify({ ok: true, value }))
} catch (error) {
  process.stdout.write(JSON.stringify({
    ok: false,
    error: {
      code: typeof error?.code === 'string' ? error.code : 'internal',
      message: error instanceof Error ? error.message : String(error),
    },
  }))
} finally {
  svs?.dispose()
}
