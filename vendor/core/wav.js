/**
 * The one audio format the core handles itself: mono 16-bit PCM WAV.
 *
 * A provider that returns raw samples encodes them here, and the timeline
 * renderer decodes them here to lay one segment after another. Nothing else in
 * the core knows what a WAV header looks like.
 *
 * @module svs/core/wav
 */

/**
 * Encode mono float samples as 16-bit PCM WAV.
 * @param {ArrayLike<number>} samples Values in [-1, 1].
 * @param {number} sampleRate
 * @returns {Uint8Array}
 */
export function encodeWav(samples, sampleRate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2)
  const view = new DataView(buffer)
  const text = (offset, value) => { for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i)) }
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVE')
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
  text(36, 'data'); view.setUint32(40, samples.length * 2, true)
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, Math.round(value < 0 ? value * 32768 : value * 32767), true)
  }
  return new Uint8Array(buffer)
}

/**
 * Decode mono 16-bit PCM WAV, whatever order its chunks come in.
 * @param {Uint8Array} bytes
 * @returns {{ sampleRate: number, samples: Float32Array }} Samples in [-1, 1].
 * @throws {Error} For anything that is not mono 16-bit PCM in a RIFF/WAVE container.
 */
export function decodeWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const text = (offset) => String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
  if (bytes.byteLength < 12 || text(0) !== 'RIFF' || text(8) !== 'WAVE') throw new Error('the audio is not a RIFF/WAVE file')
  /** @type {{ audioFormat: number, channels: number, sampleRate: number, bitsPerSample: number } | undefined} */
  let format
  /** @type {{ start: number, size: number } | undefined} */
  let data
  for (let offset = 12; offset + 8 <= bytes.byteLength;) {
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (text(offset) === 'fmt ' && size >= 16) {
      format = { audioFormat: view.getUint16(body, true), channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bitsPerSample: view.getUint16(body + 14, true) }
    } else if (text(offset) === 'data') {
      data = { start: body, size: Math.min(size, bytes.byteLength - body) }
    }
    offset = body + size + (size % 2)
    if (format !== undefined && data !== undefined) break
  }
  if (format === undefined || data === undefined) throw new Error('the WAV data has no fmt or data chunk')
  if (format.audioFormat !== 1 || format.channels !== 1 || format.bitsPerSample !== 16) {
    throw new Error(`the audio is ${format.channels} channel(s) of ${format.bitsPerSample}-bit format ${format.audioFormat}, not mono 16-bit PCM`)
  }
  const count = Math.floor(data.size / 2)
  const samples = new Float32Array(count)
  for (let i = 0; i < count; i++) samples[i] = view.getInt16(data.start + i * 2, true) / 32768
  return { sampleRate: format.sampleRate, samples }
}
