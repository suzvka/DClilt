/**
 * DSPX container codec (browser- and Node-safe, zero `node:*` imports).
 *
 * A `.dspx` file is UTF-8 JSON, optionally zstd-compressed (magic `28 B5 2F FD`).
 * Decompression uses pure-JS `fzstd` with a streaming byte ceiling so hostile
 * frames cannot allocate unbounded memory. `fzstd@0.1.1` only decompresses, so
 * compression is either left as plain JSON (DiffScope reads both transparently)
 * or delegated to a caller-injected `zstdCompress` (e.g. Node `zstdCompressSync`).
 *
 * @module svs/core/dspx/codec
 */

import { Decompress as FzDecompress } from 'fzstd'

export const DSPX_VERSION = '1.0.0'
export const DSPX_TPQN = 480
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd]
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8')

/** @param {Uint8Array} bytes */
export function isZstdFrame(bytes) {
  return bytes.byteLength >= 4
    && bytes[0] === ZSTD_MAGIC[0] && bytes[1] === ZSTD_MAGIC[1]
    && bytes[2] === ZSTD_MAGIC[2] && bytes[3] === ZSTD_MAGIC[3]
}

/**
 * Stream-decompress zstd bytes with an output byte ceiling.
 *
 * @param {Uint8Array} bytes
 * @param {number} maxBytes
 * @returns {Uint8Array}
 */
export function decompressZstd(bytes, maxBytes = MAX_DECOMPRESSED_BYTES) {
  const chunks = []
  let total = 0
  let overflow = false
  const stream = new FzDecompress((chunk) => {
    if (overflow) return
    total += chunk.byteLength
    if (total > maxBytes) {
      overflow = true
      chunks.length = 0
      throw new Error(`dspx: 解压后内容超过 ${maxBytes} 字节上限`)
    }
    chunks.push(chunk.slice())
  })
  stream.push(bytes, true)
  if (overflow) throw new Error(`dspx: 解压后内容超过 ${maxBytes} 字节上限`)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function parseRoot(text) {
  let root
  try {
    root = JSON.parse(text)
  } catch (error) {
    throw new Error(`不是有效的 JSON 文本（${error instanceof Error ? error.message : String(error)}）`)
  }
  if (root === null || typeof root !== 'object' || Array.isArray(root)) {
    throw new Error('根节点不是 JSON 对象')
  }
  if (root.version !== DSPX_VERSION) {
    throw new Error(`不支持的 DSPX 版本 ${JSON.stringify(root.version)}（当前支持 ${DSPX_VERSION}）`)
  }
  const content = root.content
  if (content === null || typeof content !== 'object' || !Array.isArray(content.tracks)) {
    throw new Error('缺少有效的 content.tracks 数组')
  }
  return root
}

/**
 * Decode a `.dspx` upload (plain JSON or zstd) into its validated root object.
 *
 * @param {Uint8Array} bytes
 * @returns {{ root: object, compressed: boolean }}
 */
export function decodeDspxJson(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new Error('DSPX 输入必须是 Uint8Array')
  const compressed = isZstdFrame(bytes)
  let raw
  try {
    raw = compressed ? decompressZstd(bytes, MAX_DECOMPRESSED_BYTES) : bytes
  } catch (error) {
    throw new Error(`DSPX zstd 解压失败：${error instanceof Error ? error.message : String(error)}`)
  }
  if (raw.byteLength > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`dspx: 解压后内容超过 ${MAX_DECOMPRESSED_BYTES} 字节上限`)
  }
  const text = textDecoder.decode(raw).replace(/^\uFEFF/, '')
  try {
    return { root: parseRoot(text), compressed }
  } catch (error) {
    throw new Error(`DSPX 文件内容无效：${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Whether the bytes form a valid DSPX 1.0.0 container (plain JSON or zstd).
 * Key-order independent, so files whose root keys place `version` last also match.
 *
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function sniffDspx(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 2) return false
  try {
    decodeDspxJson(bytes)
    return true
  } catch {
    return false
  }
}

/**
 * Encode a DSPX root object to `.dspx` bytes (plain JSON by default, or zstd via injected compressor).
 *
 * @param {object} root
 * @param {{ compress?: boolean, zstdCompress?: (bytes: Uint8Array) => Uint8Array }} [options]
 * @returns {Uint8Array}
 */
export function encodeDspxJson(root, { compress = false, zstdCompress } = {}) {
  const raw = textEncoder.encode(JSON.stringify(root))
  if (!compress) return raw
  if (typeof zstdCompress !== 'function') {
    throw new Error('未注入 zstd 压缩器：请使用 compress: false 导出纯 JSON .dspx，或注入 node:zlib 的 zstdCompressSync')
  }
  const compressed = zstdCompress(raw)
  return compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed)
}
