/**
 * Mock synth provider for development and tests.
 *
 * It renders silence as a real WAV file, which exercises the whole inline-audio
 * path (storage, media route, URL building) without a singing service. It is
 * registered only when `config.enableMockSynth` is true, so a production
 * deployment cannot accidentally sing silence.
 *
 * @module svs/core/synth/mock
 */

/**
 * @typedef {import('../contracts.js').SynthProvider} SynthProvider
 */

/**
 * @param {() => number} sampleRate
 * @returns {SynthProvider}
 */
export function createMockSynth() {
  return {
    id: 'mock',
    label: 'Mock (silent WAV)',

    capabilities() {
      return { acceptsLyrics: true, pcm: true, notes: 'renders silence; for development only' }
    },

    /**
     * @param {import('../contracts.js').SynthesisRequest} request
     * @returns {Promise<import('../contracts.js').SynthesisResult>}
     */
    async synthesize(request) {
      const bpm = Math.max(1, request.bpm)
      const end = request.notes.reduce((max, note) => Math.max(max, note.start + note.dur), 0)
      const seconds = Math.max(0.25, (end * 60) / bpm)
      return { bytes: silenceWav(seconds), format: 'wav', seconds: Math.round(seconds * 10) / 10 }
    },

    /**
     * A canned account so `svs usage` can be exercised without a service: no
     * plan, no cap, nothing spent. It reports the same shape `/v1/usage` does.
     * @returns {Promise<object>}
     */
    async usage() {
      const now = Date.now()
      return {
        plan: null,
        subscription: null,
        period: { start: new Date(now - 30 * 24 * 3600_000).toISOString(), end: new Date(now).toISOString() },
        quota: {
          unit: 'credit', unlimited: true, window: null, credits: null,
          resetHour: null, resetUtcOffsetMinutes: null, usedCredits: 0, remainingCredits: null,
          grantCredits: 0, grantExpiresAt: null,
        },
        usage: { calls: 0, ok: 0, failed: 0, cancelled: 0, credits: 0, taskSec: 0, audioMs: 0, gpuMs: 0 },
      }
    },
  }
}

/**
 * 16-bit mono PCM WAV of silence.
 * @param {number} seconds Duration.
 * @param {number} [rate] Sample rate.
 * @returns {Uint8Array}
 */
export function silenceWav(seconds, rate = 8000) {
  const samples = Math.max(1, Math.round(seconds * rate))
  const buffer = new ArrayBuffer(44 + samples * 2)
  const view = new DataView(buffer)
  const writeText = (offset, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeText(0, 'RIFF')
  view.setUint32(4, 36 + samples * 2, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, samples * 2, true)
  return new Uint8Array(buffer)
}