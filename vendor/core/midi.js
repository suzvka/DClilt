/**
 * Minimal Standard MIDI File reader (zero dependencies).
 *
 * Reads format 0/1/2 files into flat, tick-based facts: per (track, channel)
 * note lists, the tempo map, meter changes, track names, GM program changes and
 * lyric/text meta events. Everything is objective measurement — this module
 * never guesses which track "is" the melody.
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