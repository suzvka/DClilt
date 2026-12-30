/**
 * DClilt `EditorBackend` for omni-score's `useScoreEditor`.
 *
 * When the host transport exposes `getLexicon(language)` (the voicebank's
 * grapheme → phoneme dictionary), `prepareVoice` loads it and `resolveSyllable`
 * returns real phoneme tokens (Hanzi → pinyin via pinyin-pro → lexicon lookup),
 * mirroring DCsynth Studio. Hosts without `getLexicon` keep the legacy
 * syllable-level resolver (one token per syllable) so mock/demo transports and
 * old servers keep working.
 */

import { defaultFingerprint } from '@yungui/omni-score'
import { decodeWav } from '../../core/wav.js'
import {
  HANZI, createLexiconResolver, createPinyinCandidates, createPinyinConverter, parsePhonemeTokens, restTokenOf,
} from './lexicon.js'

function isZh(language) {
  const code = typeof language === 'string' ? language.trim().toLowerCase() : ''
  return code === '' || code === 'zh'
}

function cleanLanguage(language) {
  return typeof language === 'string' ? language.trim().toLowerCase() : ''
}

/**
 * Legacy syllable-level resolver: each singing unit's token is its single
 * DCsynth syllable (pinyin without tones / en syllable / SP / AP).
 */
export function resolveDcliltSyllable(lyric, pinyin, language = 'zh') {
  const candidates = [lyric, pinyin].map((value) => String(value ?? '').trim())
  const valid = (token) => token !== ''
    && token !== '-'
    && !/[\s\r\n]/.test(token)
    && !(isZh(language) && HANZI.test(token))
  // Written Hanzi lyrics keep the confirmed syllable in `pinyin` (confirmed
  // line cache / canvas notes); prefer whichever field is a valid syllable.
  const token = candidates.find(valid) ?? candidates.find((value) => value !== '') ?? ''
  const rest = restTokenOf(token)
  const normalized = rest ?? token
  return {
    pinyin: normalized,
    tokens: valid(normalized) ? [normalized] : [],
    unknown: !valid(normalized),
  }
}

let pinyinModulePromise = null

function loadPinyinPro() {
  if (!pinyinModulePromise) pinyinModulePromise = import('pinyin-pro')
  return pinyinModulePromise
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
    ...(Number.isFinite(segment.headPadSeconds) ? { headPadSeconds: segment.headPadSeconds } : {}),
    ...(Number.isFinite(segment.tailPadSeconds) ? { tailPadSeconds: segment.tailPadSeconds } : {}),
    notes: (segment.notes ?? []).map((note) => ({
      id: note.id,
      startTick: note.startTick,
      endTick: note.endTick,
      startSec: note.startSec,
      durSec: note.durSec,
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
    // Per-phoneme seconds planned by omni-score; the server turns them into
    // DCsynth RenderState `phonemeDurations` so boundary edits affect audio.
    ...(Array.isArray(payload?.effective) ? { effective: payload.effective } : {}),
    // 扁平 DS 时间线用户偏移基线与稀疏键值：渲染端 buildPhrasePhonemeLayout 复算同一份 phonemeDurations
    ...(Array.isArray(payload?.baseEffective) ? { baseEffective: payload.baseEffective } : {}),
    ...(Array.isArray(payload?.userOffsets) ? { userOffsets: payload.userOffsets } : {}),
    ...(Number.isFinite(payload?.headPadSeconds) ? { headPadSeconds: payload.headPadSeconds } : {}),
    ...(Number.isFinite(payload?.tailPadSeconds) ? { tailPadSeconds: payload.tailPadSeconds } : {}),
  }
}

function wireConfig(config) {
  return {
    bpm: config?.bpm,
    ticksPerBeat: config?.ticksPerBeat,
    language: config?.language,
    meter: config?.meter,
    noteLanguages: config?.noteLanguages ?? {},
    ...(typeof config?.voice === 'string' && config.voice !== '' ? { voice: config.voice } : {}),
  }
}

/**
 * @param {object} transport Host transport with `renderSegment(body, { signal }) -> Uint8Array | { bytes: Uint8Array, offsetSec?: number }` (WAV),
 *   optionally `predictDurations(body, { signal }) -> Promise<number[] | null>` (per-phoneme seconds)
 *   and optionally `getLexicon(language) -> Promise<{ table, tokens, entries }>`.
 * @param {{
 *   getLanguage?: () => string,
 *   canRender?: (config?: unknown) => boolean,
 *   renderDisabledReason?: string,
 *   predictDisabledReason?: string,
 *   onVoicePrepared?: () => void,
 * }} [options]
 */
export function createEditorBackend(transport, options = {}) {
  const getLanguage = options.getLanguage ?? (() => 'zh')
  const canFetchLexicon = typeof transport?.getLexicon === 'function'

  /** @type {{ language: string, table: Record<string, string[]>, tokens: string[], resolver: Function, entries: number } | null} */
  let lexicon = null
  let prepared = !canFetchLexicon
  let preparedLanguage = ''
  let toPinyin = null
  let candidates = null
  let generation = 0

  const currentLanguage = () => cleanLanguage(getLanguage()) || 'zh'

  const backend = {
    resolveSyllable(lyric, pinyin) {
      const lang = currentLanguage()
      if (lexicon !== null && lexicon.language === lang && preparedLanguage === lang) {
        return lexicon.resolver(lyric, pinyin)
      }
      if (!prepared || preparedLanguage !== lang) {
        // Lexicon still loading for this language: let omni-score mark the
        // lyric unresolved instead of materializing a syllable-only spec.
        return { pinyin: String(pinyin ?? '').trim(), tokens: [], unknown: true }
      }
      if (lang === 'zh' && String(pinyin ?? '').trim() === '' && HANZI.test(String(lyric ?? '')) && typeof toPinyin === 'function') {
        // Degraded syllable path without a loaded lexicon: still convert Hanzi
        // to pinyin (notes wire resolves pinyin server-side) instead of
        // reporting every unprefixed Hanzi lyric as an unknown syllable.
        const derived = String(toPinyin(lyric) ?? '').trim()
        if (derived !== '' && !/\s/.test(derived)) return resolveDcliltSyllable(lyric, derived, lang)
      }
      return resolveDcliltSyllable(lyric, pinyin, lang)
    },
    parsePhonemes(text, language) {
      const lang = cleanLanguage(language) || currentLanguage()
      const vocab = lexicon !== null && lexicon.language === lang ? lexicon.tokens : null
      return parsePhonemeTokens(text, lang, vocab)
    },
    canRender(config) {
      if (config !== null && typeof config === 'object' && config.singerConfigured === false) return false
      return options.canRender ? options.canRender(config) : true
    },
    renderDisabledReason(_config, kind) {
      if (kind === 'predict') {
        return options.predictDisabledReason ?? '请先在「设置」配置声库与 Token；未登录只读模式不能发起时长预测'
      }
      return options.renderDisabledReason ?? '请先在「设置」配置声库与 Token；未登录只读模式不能发起合成试听'
    },
    fingerprint({ segment, payload, config }) {
      const relevantLanguages = {}
      const map = config?.noteLanguages ?? {}
      for (const ids of payload?.members ?? []) {
        for (const id of ids) {
          if (typeof map[id] === 'string' && map[id] !== '') relevantLanguages[id] = map[id]
        }
      }
      // `payload` only carries syllables/members/durations; pitch (`midi`) and
      // note tick positions live on `segment`. Omitting `segment` keeps stale
      // audio cached after a pitch or timing edit.
      return defaultFingerprint({ segment: segment ? wireSegment(segment) : null, payload }, {
        bpm: config?.bpm,
        ticksPerBeat: config?.ticksPerBeat,
        language: config?.language,
        meter: config?.meter,
        noteLanguages: relevantLanguages,
      })
    },
  }

  if (canFetchLexicon) {
    backend.pinyinCandidates = (lyric) => (
      currentLanguage() === 'zh' && typeof candidates === 'function' ? candidates(lyric) : []
    )
    backend.prepareVoice = async (voiceId, language, report) => {
      generation += 1
      const current = generation
      const lang = cleanLanguage(language) || 'zh'
      prepared = false
      preparedLanguage = lang
      lexicon = null
      const send = (status) => {
        if (current !== generation) return
        try { report?.(status) } catch { /* progress callbacks must not break loading */ }
      }
      send({ busy: true, text: '词典加载中…', error: '', entries: 0, ready: false })
      try {
        // pinyin-pro is only needed for zh (en lyrics are dictionary keys).
        if (lang === 'zh' && toPinyin === null) {
          try {
            const mod = await loadPinyinPro()
            if (current !== generation) return
            toPinyin = createPinyinConverter(mod)
            candidates = createPinyinCandidates(mod)
          } catch {
            // Without pinyin-pro, Hanzi lyrics rely on the pinyin override.
          }
        }
        const response = await transport.getLexicon(lang)
        if (current !== generation) return
        const table = response !== null && typeof response === 'object' && response.table !== null
          && typeof response.table === 'object'
          ? response.table
          : null
        const entries = table === null ? 0 : Object.keys(table).length
        if (entries === 0) throw new Error(`声库没有返回 ${lang} 词典`)
        const tokens = Array.isArray(response.tokens)
          ? response.tokens.filter((token) => typeof token === 'string' && token !== '')
          : []
        const resolver = createLexiconResolver(table, toPinyin ?? ((text) => text), lang)
        lexicon = { language: lang, table, tokens, resolver, entries }
        prepared = true
        preparedLanguage = lang
        send({ busy: false, text: `词典 ${entries} 条`, error: '', entries, ready: true })
        options.onVoicePrepared?.()
      } catch (error) {
        if (current !== generation) return
        // Degrade to the syllable-level pathway so editing/playback still work.
        lexicon = null
        prepared = true
        preparedLanguage = lang
        const reason = error instanceof Error ? error.message : String(error)
        send({ busy: false, text: `词典不可用，已退回音节解析（${reason}）`, error: '', entries: 0, ready: true })
        options.onVoicePrepared?.()
      }
    }
  }

  if (typeof transport?.renderSegment === 'function') {
    backend.renderSegment = async ({ segment, payload, config, signal }) => {
      const result = await transport.renderSegment({
        segment: wireSegment(segment),
        payload: wirePayload(payload),
        config: wireConfig(config),
      }, { signal })
      // transport 可返回 Uint8Array（段体起点即 samples[0]）或 { bytes, offsetSec }（保留头边距时 offsetSec < 0）
      const bytes = result instanceof Uint8Array ? result : result?.bytes
      const offsetSec = result instanceof Uint8Array || !Number.isFinite(Number(result?.offsetSec))
        ? 0
        : Number(result.offsetSec)
      const { samples, sampleRate } = decodeWav(bytes)
      return { samples, sampleRate, ...(offsetSec !== 0 ? { offsetSec } : {}) }
    }
  }

  if (typeof transport?.predictDurations === 'function') {
    backend.predictDurations = async ({ segment, payload, config, signal }) => {
      const durations = await transport.predictDurations({
        segment: wireSegment(segment),
        payload: wirePayload(payload),
        config: wireConfig(config),
      }, { signal })
      return Array.isArray(durations) ? durations : null
    }
  }
  return backend
}
