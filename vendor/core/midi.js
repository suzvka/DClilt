/**
 * Minimal Standard MIDI File reader and writer (zero dependencies).
 *
 * Reads format 0/1/2 files into flat, tick-based facts: per (track, channel)
 * note lists, the tempo map, meter changes, track names, GM program changes and
 * lyric/text meta events. Everything is objective measurement — this module
 * never guesses which track "is" the melody. The writer is the counterpart:
 * tick-based notes in, one format-0 file out.
 *
 * @module svs/core/midi
 */

const META = 0xff
const SYSEX = [0xf0, 0xf7]

/** Thrown for bytes that are not a readable Standard MIDI File. */
export class MidiParseError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message)
    this.name = 'MidiParseError'
  }
}

/**
 * @typedef {object} MidiNote
 * @property {number} pitch MIDI note number 0-127.
 * @property {number} start Start tick.
 * @property {number} end End tick (exclusive).
 * @property {number} velocity Note-on velocity.
 * @property {number} program GM program in effect when the note started (or -1).
 */

/**
 * @typedef {object} MidiChannel
 * @property {number} channel 0-15.
 * @property {number} program GM program, or -1 when the file never set one.
 * @property {MidiNote[]} notes Notes sorted by start tick.
 * @property {number} nameHint 1 when the track name looks melodic, else 0.
 */

/**
 * @typedef {object} MidiTrack
 * @property {number} index Track index in file order.
 * @property {string} name Track name meta text, if any.
 * @property {MidiChannel[]} channels One entry per channel that carries notes.
 * @property {{ tick: number, text: string, kind: 'lyric' | 'text' }[]} lyrics Lyric and text meta events.
 */

/**
 * @typedef {object} MidiFile
 * @property {number} format 0, 1 or 2.
 * @property {number} ppq Ticks per quarter note.
 * @property {number} durationTicks Last event tick.
 * @property {number} durationSec Length derived from the tempo map.
 * @property {{ tick: number, bpm: number, usPerQuarter: number }[]} tempo Tempo map, ascending.
 * @property {{ tick: number, numerator: number, denominator: number }[]} meters Meter changes.
 * @property {MidiTrack[]} tracks
 */

const MELODIC_NAME = /vocal|voice|melod|lead|sing|主旋|旋律|人声|唱|lead\s*vox/i

/**
 * Read a Standard MIDI File from bytes.
 *
 * @param {Uint8Array} bytes File contents.
 * @returns {MidiFile} Parsed facts.
 * @throws {MidiParseError} When the header or a chunk is unreadable.
 */
export function parseMidi(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0

  /** @param {number} count */
  const need = (count) => {
    if (offset + count > bytes.byteLength) throw new MidiParseError('file is truncated')
  }
  const u16 = () => { need(2); const v = view.getUint16(offset); offset += 2; return v }
  const u32 = () => { need(4); const v = view.getUint32(offset); offset += 4; return v }

  const magic = () => {
    need(4)
    const id = String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
    offset += 4
    return id
  }

  if (magic() !== 'MThd') throw new MidiParseError('not a Standard MIDI File (missing MThd)')
  const headerLength = u32()
  if (headerLength < 6) throw new MidiParseError('header chunk is too short')
  const headerEnd = offset + headerLength
  const format = u16()
  const trackCount = u16()
  const division = u16()
  offset = headerEnd

  if (division & 0x8000) throw new MidiParseError('SMPTE time division is not supported')
  if (division === 0) throw new MidiParseError('ticks-per-quarter is zero')
  const ppq = division

  /** @type {MidiTrack[]} */
  const tracks = []
  /**
   * Real tempo events only. Seeding a tick-0 120 here would shadow the file's
   * own tempo whenever that event also sits at tick 0 (it usually does), and a
   * stable sort keeps the seed first — which is how a 54 BPM file played at 120.
   * @type {{ tick: number, bpm: number, usPerQuarter: number }[]}
   */
  const tempo = []
  /** @type {{ tick: number, numerator: number, denominator: number }[]} */
  const meters = []
  let durationTicks = 0

  for (let index = 0; index < trackCount; index++) {
    const id = magic()
    if (id !== 'MTrk') throw new MidiParseError(`chunk ${index} is ${JSON.stringify(id)}, expected MTrk`)
    const length = u32()
    const end = offset + length
    if (end > bytes.byteLength) throw new MidiParseError('track chunk runs past end of file')

    const track = readTrack({ bytes, view, offset, end, ppq, index })
    offset = end
    tracks.push(track.track)
    for (const entry of track.tempo) tempo.push(entry)
    for (const entry of track.meters) meters.push(entry)
    durationTicks = Math.max(durationTicks, track.track.durationTicks ?? 0)
  }

  const tempoMap = lastPerTick(tempo)
  meters.sort((a, b) => a.tick - b.tick)

  return {
    format,
    ppq,
    durationTicks,
    durationSec: ticksToSeconds(durationTicks, tempoMap, ppq),
    tempo: tempoMap,
    meters,
    tracks,
  }
}

/**
 * Sort a tempo list and keep the last event written at each tick: two tempo
 * events on the same tick mean the later one takes effect.
 * @param {{ tick: number, bpm: number, usPerQuarter: number }[]} entries
 * @returns {{ tick: number, bpm: number, usPerQuarter: number }[]} Ascending, one per tick.
 */
function lastPerTick(entries) {
  const byTick = new Map()
  for (const entry of entries) byTick.set(entry.tick, entry)
  return [...byTick.values()].sort((a, b) => a.tick - b.tick)
}

/**
 * Tempo in effect at one tick: 120 BPM until the first tempo event, as MIDI
 * defines it.
 * @param {{ tick: number, usPerQuarter: number }[]} tempo Ascending tempo map.
 * @param {number} tick
 * @returns {number} Beats per minute.
 */
export function tempoAt(tempo, tick) {
  let usPerQuarter = 500000
  for (const entry of tempo) {
    if (entry.tick > tick) break
    usPerQuarter = entry.usPerQuarter
  }
  return 60_000_000 / usPerQuarter
}

const textDecoder = new TextDecoder('utf-8', { fatal: false })

/**
 * Read one MTrk chunk body.
 * @param {{ bytes: Uint8Array, view: DataView, offset: number, end: number, ppq: number, index: number }} input
 * @returns {{ track: MidiTrack & { durationTicks: number }, tempo: { tick: number, bpm: number, usPerQuarter: number }[], meters: { tick: number, numerator: number, denominator: number }[] }}
 */
function readTrack({ bytes, view, offset, end, index }) {
  let tick = 0
  let running = 0
  let name = ''
  /** @type {Map<number, number>} */
  const program = new Map()
  /** @type {Map<number, MidiNote[]>} */
  const notesByChannel = new Map()
  /** @type {Map<number, { pitch: number, start: number, velocity: number, program: number }[]>} */
  const pending = new Map()
  /** @type {{ tick: number, text: string }[]} */
  const lyrics = []
  /** @type {{ tick: number, bpm: number, usPerQuarter: number }[]} */
  const tempo = []
  /** @type {{ tick: number, numerator: number, denominator: number }[]} */
  const meters = []
  let lastTick = 0

  const byteAt = () => {
    if (offset >= end) throw new MidiParseError('track data is truncated')
    return bytes[offset++]
  }

  const data = (count) => {
    if (offset + count > end) throw new MidiParseError('track data is truncated')
    const slice = bytes.subarray(offset, offset + count)
    offset += count
    return slice
  }

  /** Variable-length quantity. */
  const vlq = () => {
    let value = 0
    for (let i = 0; i < 4; i++) {
      const b = byteAt()
      value = (value << 7) | (b & 0x7f)
      if ((b & 0x80) === 0) return value
    }
    throw new MidiParseError('variable-length quantity is too long')
  }

  /** @param {number} channel @param {number} pitch @param {number} at */
  const close = (channel, pitch, at) => {
    const stack = pending.get(channel * 128 + pitch)
    if (stack === undefined || stack.length === 0) return
    const open = stack.pop()
    const list = notesByChannel.get(channel) ?? []
    list.push({ pitch, start: open.start, end: Math.max(at, open.start + 1), velocity: open.velocity, program: open.program })
    notesByChannel.set(channel, list)
  }

  while (offset < end) {
    tick += vlq()
    lastTick = Math.max(lastTick, tick)

    let status = bytes[offset] ?? 0
    if (status < 0x80) {
      if (running === 0) throw new MidiParseError('running status without a status byte')
      status = running
    } else {
      offset++
      if (status < 0xf0) running = status
    }

    if (status === META) {
      const type = byteAt()
      const length = vlq()
      const body = data(length)
      if (type === 0x2f) break
      if (type === 0x51 && length >= 3) {
        const usPerQuarter = (body[0] << 16) | (body[1] << 8) | body[2]
        if (usPerQuarter > 0) tempo.push({ tick, usPerQuarter, bpm: 60_000_000 / usPerQuarter })
      } else if (type === 0x58 && length >= 2) {
        meters.push({ tick, numerator: body[0], denominator: 2 ** body[1] })
      } else if (type === 0x03 && name === '') {
        name = textDecoder.decode(body).trim()
      } else if (type === 0x05 || type === 0x01) {
        const text = textDecoder.decode(body).trim()
        if (text.length > 0) lyrics.push({ tick, text, kind: type === 0x05 ? 'lyric' : 'text' })
      }
      continue
    }

    if (SYSEX.includes(status)) {
      const length = vlq()
      data(length)
      continue
    }

    const kind = status & 0xf0
    const channel = status & 0x0f
    if (kind === 0xc0) {
      program.set(channel, byteAt())
      continue
    }
    if (kind === 0xd0) { byteAt(); continue }

    const first = byteAt()
    const second = kind === 0x80 || kind === 0x90 || kind === 0xa0 || kind === 0xb0 || kind === 0xe0 ? byteAt() : 0
    if (kind === 0x90 && second > 0) {
      const key = channel * 128 + first
      const stack = pending.get(key) ?? []
      stack.push({ start: tick, velocity: second, program: program.get(channel) ?? -1 })
      pending.set(key, stack)
    } else if (kind === 0x80 || (kind === 0x90 && second === 0)) {
      close(channel, first, tick)
    }
  }

  /** @type {MidiChannel[]} */
  const channels = []
  for (const [channel, notes] of notesByChannel) {
    notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)
    channels.push({
      channel,
      program: program.get(channel) ?? -1,
      notes,
      nameHint: MELODIC_NAME.test(name) ? 1 : 0,
    })
  }
  channels.sort((a, b) => a.channel - b.channel)

  return {
    track: {
      index,
      name,
      channels,
      lyrics: lyrics.map(({ tick: at, text: value, kind }) => ({ tick: at, text: value, kind })),
      durationTicks: lastTick,
    },
    tempo,
    meters,
  }
}

/**
 * Convert ticks to wall-clock seconds through the tempo map.
 * @param {number} ticks Target tick.
 * @param {{ tick: number, usPerQuarter: number }[]} tempo Ascending tempo map.
 * @param {number} ppq Ticks per quarter note.
 * @returns {number} Seconds.
 */
export function ticksToSeconds(ticks, tempo, ppq) {
  let seconds = 0
  let cursor = 0
  let usPerQuarter = 500000
  for (const entry of tempo) {
    if (entry.tick >= ticks) break
    seconds += ((entry.tick - cursor) / ppq) * (usPerQuarter / 1_000_000)
    cursor = entry.tick
    usPerQuarter = entry.usPerQuarter
  }
  seconds += ((ticks - cursor) / ppq) * (usPerQuarter / 1_000_000)
  return seconds
}

const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

/**
 * Scientific pitch name for a MIDI note number (60 → "C4").
 * @param {number} midi MIDI note number.
 * @returns {string} Pitch name.
 */
export function pitchName(midi) {
  return `${PITCH_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
}

/**
 * MIDI note number for a scientific pitch name ("C#4" → 61).
 * @param {string} name Pitch name.
 * @returns {number | undefined} Note number, or undefined when unreadable.
 */
export function pitchNumber(name) {
  const match = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(name.trim())
  if (match === null) return undefined
  const base = PITCH_NAMES.indexOf(match[1].toUpperCase())
  if (base < 0) return undefined
  const accidental = match[2] === '#' ? 1 : match[2] === 'b' ? -1 : 0
  return (Number(match[3]) + 1) * 12 + base + accidental
}

/**
 * Write a Standard MIDI File (format 0, one track) from tick-based notes.
 *
 * The output is the counterpart of {@link parseMidi}: a track name, a tick-0
 * tempo, a 4/4 meter, one melodic channel, and each note's lyric written as a
 * lyric meta event on the same track right before its note-on, so a reader that
 * attaches lyric events per track (including DClilt's own importer) recovers
 * the syllables. At the same tick note-offs sort before lyric events and
 * note-ons, so back-to-back notes of one pitch never steal each other's end.
 *
 * @param {{
 *   title?: string,
 *   tempo?: number,
 *   ppq?: number,
 *   channel?: number,
 *   program?: number,
 *   velocity?: number,
 *   notes?: { midi: number, start: number, length: number, lyric?: string }[],
 * }} [input] Notes use ticks in the file's own PPQ; `length` is tick duration.
 * @returns {Uint8Array} File bytes.
 */
export function writeMidi({ title = '', tempo = 120, ppq = 480, channel = 0, program = 0, velocity = 96, notes = [] } = {}) {
  const division = clampInt(ppq, 1, 0x7fff)
  const usPerQuarter = clampInt(Math.round(60_000_000 / positiveNumber(tempo, 120)), 1, 0xffffff)
  const ch = clampInt(channel, 0, 15)
  const programNumber = clampInt(program, 0, 127)
  const noteVelocity = clampInt(velocity, 1, 127)

  /** @type {{ tick: number, order: number, bytes: number[] }[]} */
  const events = [
    { tick: 0, order: 0, bytes: metaEvent(0x51, [usPerQuarter >> 16 & 0xff, usPerQuarter >> 8 & 0xff, usPerQuarter & 0xff]) },
    { tick: 0, order: 0, bytes: metaEvent(0x58, [4, 2, 24, 8]) },
    { tick: 0, order: 0, bytes: [0xc0 | ch, programNumber] },
  ]
  if (String(title).trim() !== '') events.unshift({ tick: 0, order: 0, bytes: metaEvent(0x03, utf8(String(title).trim())) })
  for (const note of notes) {
    const pitch = clampInt(note?.midi, 0, 127)
    const start = Math.max(0, Math.round(Number(note?.start) || 0))
    const end = Math.max(start + 1, Math.round(start + (Number(note?.length) || 0)))
    const text = typeof note?.lyric === 'string' ? note.lyric.trim() : ''
    if (text !== '') events.push({ tick: start, order: 1, bytes: metaEvent(0x05, utf8(text)) })
    events.push({ tick: start, order: 2, bytes: [0x90 | ch, pitch, noteVelocity] })
    events.push({ tick: end, order: 0, bytes: [0x80 | ch, pitch, 0] })
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order)

  const body = []
  let cursor = 0
  for (const event of events) {
    body.push(...vlqBytes(event.tick - cursor), ...event.bytes)
    cursor = event.tick
  }
  body.push(0x00, 0xff, 0x2f, 0x00)

  return Uint8Array.from([
    ...utf8('MThd'), 0, 0, 0, 6,
    0, 0, // format 0 (single track)
    0, 1, // one track
    division >> 8 & 0xff, division & 0xff,
    ...utf8('MTrk'),
    body.length >>> 24 & 0xff, body.length >>> 16 & 0xff, body.length >>> 8 & 0xff, body.length & 0xff,
    ...body,
  ])
}

/** @param {number} value @param {number} min @param {number} max @returns {number} */
function clampInt(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, Math.round(number)))
}

/** @param {unknown} value @param {number} fallback @returns {number} */
function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

/** @param {string} text @returns {number[]} UTF-8 bytes. */
function utf8(text) {
  return [...new TextEncoder().encode(text)]
}

/** @param {number} type @param {number[]} payload @returns {number[]} */
function metaEvent(type, payload) {
  return [0xff, type, ...vlqBytes(payload.length), ...payload]
}

/** @param {number} value @returns {number[]} Variable-length quantity bytes. */
function vlqBytes(value) {
  let rest = Math.max(0, Math.trunc(value))
  const out = [rest & 0x7f]
  rest = Math.floor(rest / 128)
  while (rest > 0) {
    out.unshift((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 128)
  }
  return out
}