/**
 * DClilt `EditorBackend` for omni-score's `useScoreEditor` (syllable-level).
 *
 * DClilt does NOT run G2P: each singing unit's `tokens` is its single DCsynth
 * syllable (pinyin without tones / en syllable / SP). This keeps omni-score's
 * unknown-lyric highlight identical to what the server will accept, and yields
 * exactly one block per syllable (no fake phoneme boundaries to drag).
 */

import { defaultFingerprint } from '@yungui/omni-score'
import { decodeWav } from '../../core/wav.js'

const HANZI_RE = /[\u3400-\u9fff\uf900-\ufaff]/

function isZh(language) {
  const code = typeof language === 'string' ? language.trim().toLowerCase() : ''
  return code === '' || code === 'zh'
}

export function resolveDcliltSyllable(lyric, pinyin, language = 'zh') {
  const candidates = [lyric, pinyin].map((value) => String(value ?? '').trim())
  const valid = (token) => token !== ''
    && token !== '-'
    && !/[\s\r\n]/.test(token)
    && !(isZh(language) && HANZI_RE.test(token))
  // Written Hanzi lyrics keep the confirmed syllable in `pinyin` (confirmed
  // line cache / canvas notes); prefer whichever field is a valid syllable.
  const token = candidates.find(valid) ?? candidates.find((value) => value !== '') ?? ''
  return {
    pinyin: token,
    tokens: valid(token) ? [token] : [],
    unknown: !valid(token),
  }
}

/**
 * Trim omni-score's segment/payload to what the server-side segment renderer
 * reads, so big curve sample arrays never travel in every POST body.
 */
function wireSegment(segment) {
  return {
    startSec: segment.startSec,
    endSec: segment.endSec,
    startTick: segment.startTick,
    notes: (segment.notes ?? []).map((note) => ({
      id: note.id,
      startTick: note.startTick,
      endTick: note.endTick,
      midi: note.midi,
      lyric: note.lyric,
      pinyin: note.pinyin,
      rest: note.rest === true,
      synthetic: note.synthetic === true,
      groupId: note.groupId,
    })),
  }
}

function wirePayload(payload) {
  return {
    members: payload?.members ?? [],
    syllables: payload?.syllables ?? [],
  }
}

/**
 * @param {object} transport Host transport with `renderSegment(body, { signal }) -> Uint8Array` (WAV).
 * @param {{ getLanguage?: () => string, canRender?: (config?: unknown) => boolean, renderDisabledReason?: string }} [options]
 */
export function createEditorBackend(transport, options = {}) {
  const getLanguage = options.getLanguage ?? (() => 'zh')
  const backend = {
    resolveSyllable(lyric, pinyin) {
      return resolveDcliltSyllable(lyric, pinyin, getLanguage())
    },
    canRender(config) {
      if (config !== null && typeof config === 'object' && config.singerConfigured === false) return false
      return options.canRender ? options.canRender(config) : true
    },
    renderDisabledReason() {
      return options.renderDisabledReason ?? '请先在「设置」配置声库与 Token；未登录只读模式不能发起合成试听'
    },
    fingerprint({ payload, config }) {
      const relevantLanguages = {}
      const map = config?.noteLanguages ?? {}
      for (const ids of payload?.members ?? []) {
        for (const id of ids) {
          if (typeof map[id] === 'string' && map[id] !== '') relevantLanguages[id] = map[id]
        }
      }
      return defaultFingerprint(payload, {
        bpm: config?.bpm,
        ticksPerBeat: config?.ticksPerBeat,
        language: config?.language,
        meter: config?.meter,
        noteLanguages: relevantLanguages,
      })
    },
  }
  if (typeof transport?.renderSegment === 'function') {
    backend.renderSegment = async ({ segment, payload, config, signal }) => {
      const bytes = await transport.renderSegment({
        segment: wireSegment(segment),
        payload: wirePayload(payload),
        config: {
          bpm: config?.bpm,
          ticksPerBeat: config?.ticksPerBeat,
          language: config?.language,
          meter: config?.meter,
          noteLanguages: config?.noteLanguages ?? {},
          ...(typeof config?.voice === 'string' && config.voice !== '' ? { voice: config.voice } : {}),
        },
      }, { signal })
      const { samples, sampleRate } = decodeWav(bytes)
      return { samples, sampleRate }
    }
  }
  return backend
}
