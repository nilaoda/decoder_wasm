// Streaming MPEG-TS probing and ES extraction for the browser demo.
// Reuses the core demuxer's PAT/PMT section assembler, PES timestamp parser,
// AC-3/E-AC-3 frame header parser and descriptor detection.

import { audioCodecs } from '../src/audio-frames.js'
import {
  AudioFrameSplitter,
  SectionAssembler,
  detectCodecFromDescriptors,
  readPesTimestamp,
} from '../src/ts-demuxer.js'

const TS_PACKET_SIZE = 188
const EMPTY_BYTES = new Uint8Array(0)

const VIDEO_CODECS = new Map([
  [0x01, 'mpeg1video'],
  [0x02, 'mpeg2video'],
  [0x10, 'mpeg4'],
  [0x1b, 'h264'],
  [0x24, 'hevc'],
  [0x42, 'avs+'],
  [0xd2, 'avs2'],
  [0xd4, 'avs3'],
  [0xea, 'vc1'],
])

const AUDIO_CODECS = new Map([
  [0x03, 'mpeg-audio'],
  [0x04, 'mpeg-audio'],
  [0x0f, 'aac'],
  [0x11, 'aac-latm'],
  [0x81, 'ac3'],
  [0x87, 'eac3'],
])

const PREFIX_CODES = new Set([0xb0, 0xb1, 0xb2, 0xb5, 0xb7])
const PICTURE_CODES = new Set([0xb3, 0xb6])

export const TRACK_KIND_LABELS = {
  video: '视频',
  audio: '音频',
  data: '数据',
}

export const CODEC_LABELS = {
  'avs+': 'AVS+',
  avs2: 'AVS2',
  h264: 'H.264',
  hevc: 'H.265/HEVC',
  mpeg2video: 'MPEG-2',
  mpeg2: 'MPEG-2',
  mpeg1video: 'MPEG-1',
  mpeg4: 'MPEG-4',
  avs3: 'AVS3',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  aac: 'AAC',
  'aac-latm': 'AAC-LATM',
  'mpeg-audio': 'MPEG Audio',
  dra: 'DRA（不支持解码）',
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data)
  }
  throw new TypeError('TS data must be an ArrayBuffer or ArrayBufferView')
}

function concatChunks(chunks, totalLength) {
  if (chunks.length === 1) {
    return chunks[0]
  }
  const result = new Uint8Array(totalLength)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function peekChunks(chunks, totalLength, count) {
  const wanted = Math.min(totalLength, count)
  const result = new Uint8Array(wanted)
  let offset = 0
  for (const chunk of chunks) {
    if (offset >= wanted) break
    const take = Math.min(chunk.byteLength, wanted - offset)
    result.set(chunk.subarray(0, take), offset)
    offset += take
  }
  return result
}

export class TsPacketReader {
  constructor(onPacket, onRawPacket) {
    this.onRawPacket = onRawPacket
    this.received = 0
    this.onPacket = onPacket
    this.buffer = EMPTY_BYTES
    this.aligned = false
  }

  push(chunk) {
    const bytes = toUint8Array(chunk)
    if (bytes.length === 0) {
      return
    }

    let data
    if (this.buffer.length === 0) {
      data = bytes
    } else {
      data = new Uint8Array(this.buffer.length + bytes.length)
      data.set(this.buffer, 0)
      data.set(bytes, this.buffer.length)
    }

    this.received += bytes.length
    const start = this.received - data.length
    let offset = 0
    if (!this.aligned) {
      offset = this.#findSync(data, 0)
      if (offset < 0) {
        const keep = Math.min(data.length, TS_PACKET_SIZE * 2)
        this.buffer = data.slice(data.length - keep)
        return
      }
      this.aligned = true
    }

    while (offset + TS_PACKET_SIZE <= data.length) {
      if (data[offset] !== 0x47) {
        this.aligned = false
        const nextSync = this.#findSync(data, offset + 1)
        if (nextSync < 0) {
          const keep = Math.min(data.length - offset, TS_PACKET_SIZE * 2)
          this.buffer = data.slice(data.length - keep)
          return
        }
        offset = nextSync
        this.aligned = true
        continue
      }
      this.#processPacket(data.subarray(offset, offset + TS_PACKET_SIZE), start + offset)
      offset += TS_PACKET_SIZE
    }

    this.buffer = offset < data.length ? data.slice(offset) : EMPTY_BYTES
  }

  #findSync(data, start) {
    const limit = data.length - TS_PACKET_SIZE
    for (let i = start; i <= limit; i++) {
      if (data[i] !== 0x47) {
        continue
      }
      if (i + TS_PACKET_SIZE < data.length) {
        if (data[i + TS_PACKET_SIZE] !== 0x47) {
          continue
        }
        if (
          i + TS_PACKET_SIZE * 2 < data.length
          && data[i + TS_PACKET_SIZE * 2] !== 0x47
        ) {
          continue
        }
      }
      return i
    }
    return -1
  }

  #processPacket(packet, offset) {
    if (packet[0] !== 0x47 || (packet[1] & 0x80) !== 0) {
      return
    }
    const payloadUnitStart = (packet[1] & 0x40) !== 0
    const pid = ((packet[1] & 0x1f) << 8) | packet[2]
    const adaptationFieldControl = (packet[3] >> 4) & 0x03
    this.onRawPacket?.(packet, pid)
    if (adaptationFieldControl === 0 || adaptationFieldControl === 2) {
      return
    }
    let payloadStart = 4
    if (adaptationFieldControl === 3) {
      const adaptationLength = packet[4]
      payloadStart = 5 + adaptationLength
      if (payloadStart >= TS_PACKET_SIZE) {
        return
      }
    }
    this.onPacket({
      offset,
      pid,
      payloadUnitStart,
      payload: packet.subarray(payloadStart),
      counter: packet[3] & 15,
      discontinuity: adaptationFieldControl === 3 && packet[4] > 0 && Boolean(packet[5] & 0x80),
    })
  }
}

export class TsProbe {
  constructor() {
    this.tracks = new Map()
    this.pmtPids = new Set()
    this.seenPmts = new Set()
    this.sections = new Map()
    this.reader = new TsPacketReader((packet) => this.#processPacket(packet))
  }

  push(chunk) {
    this.reader.push(chunk)
  }

  get complete() {
    return this.pmtPids.size > 0 && [...this.pmtPids].every(pid => this.seenPmts.has(pid))
  }

  getTracks() {
    return [...this.tracks.values()].sort((a, b) => {
      if (a.programNumber !== b.programNumber) {
        return a.programNumber - b.programNumber
      }
      if (a.kind !== b.kind) {
        return a.kind === 'video' ? -1 : 1
      }
      return a.pid - b.pid
    })
  }

  #processPacket({ pid, payloadUnitStart, payload }) {
    if (pid !== 0 && !this.pmtPids.has(pid)) {
      return
    }
    let assembler = this.sections.get(pid)
    if (!assembler) {
      assembler = new SectionAssembler((section) => {
        if (pid === 0) {
          this.#parsePat(section)
        } else {
          this.#parsePmt(section, pid)
        }
      })
      this.sections.set(pid, assembler)
    }
    assembler.push(payload, payloadUnitStart)
  }

  #parsePat(section) {
    if (section.length < 12 || section[0] !== 0x00) {
      return
    }
    const entriesEnd = section.length - 4
    for (let offset = 8; offset + 4 <= entriesEnd; offset += 4) {
      const programNumber = (section[offset] << 8) | section[offset + 1]
      const pmtPid = ((section[offset + 2] & 0x1f) << 8) | section[offset + 3]
      if (programNumber !== 0) {
        this.pmtPids.add(pmtPid)
      }
    }
  }

  #parsePmt(section, pmtPid) {
    if (section.length < 16 || section[0] !== 0x02) {
      return
    }
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2]
    const sectionEnd = Math.min(section.length, 3 + sectionLength - 4)
    const programNumber = (section[3] << 8) | section[4]
    this.seenPmts.add(pmtPid)
    const pcrPid = ((section[8] & 0x1f) << 8) | section[9]
    const programInfoLength = ((section[10] & 0x0f) << 8) | section[11]
    let offset = 12 + programInfoLength

    while (offset + 5 <= sectionEnd) {
      const streamType = section[offset]
      const pid = ((section[offset + 1] & 0x1f) << 8) | section[offset + 2]
      const esInfoLength = ((section[offset + 3] & 0x0f) << 8) | section[offset + 4]
      const descriptorsStart = offset + 5
      const descriptorsEnd = Math.min(sectionEnd, descriptorsStart + esInfoLength)
      const descriptors = section.subarray(descriptorsStart, descriptorsEnd)

      let kind = 'data'
      let codec = `0x${streamType.toString(16).padStart(2, '0')}`
      if (VIDEO_CODECS.has(streamType)) {
        kind = 'video'
        codec = VIDEO_CODECS.get(streamType)
      } else if (AUDIO_CODECS.has(streamType)) {
        kind = 'audio'
        codec = AUDIO_CODECS.get(streamType)
      } else if (streamType === 0x06) {
        const descriptorCodec = detectCodecFromDescriptors(descriptors)
        if (descriptorCodec) {
          kind = 'audio'
          codec = descriptorCodec
        }
      }

      if (!this.tracks.has(pid)) {
        this.tracks.set(pid, {
          pid,
          programNumber,
          streamType,
          pcrPid,
          kind,
          codec,
        })
      }
      offset = descriptorsEnd
    }
  }
}

export async function probeTsFile(file, { maxBytes = 16 * 1024 * 1024, onProgress } = {}) {
  const probe = new TsProbe()
  const chunkSize = 512 * 1024
  let position = 0
  while (position < file.size && position < maxBytes) {
    const end = Math.min(position + chunkSize, file.size, maxBytes)
    const buffer = await file.slice(position, end).arrayBuffer()
    probe.push(new Uint8Array(buffer))
    position = end
    if (probe.getTracks().length > 0) {
      break
    }
    onProgress?.(position)
  }
  return {
    tracks: probe.getTracks(),
    bytesRead: position,
  }
}

function createPesTimingParser(pid, onTiming) {
  let pending = null

  const appendHeader = (payload) => {
    if (!pending || pending.length >= 19) return
    const take = Math.min(19 - pending.length, payload.length)
    if (take <= 0) return
    const combined = new Uint8Array(pending.length + take)
    combined.set(pending, 0)
    combined.set(payload.subarray(0, take), pending.length)
    pending = combined
  }

  return ({ pid: packetPid, payloadUnitStart, payload }) => {
    if (packetPid !== pid) return
    if (payloadUnitStart) {
      pending = payload.slice(0, 19)
    } else if (pending && pending.length < 19) {
      appendHeader(payload)
    } else {
      return
    }
    if (!pending || pending.length < 9) return
    if (pending[0] !== 0x00 || pending[1] !== 0x00 || pending[2] !== 0x01) {
      pending = null
      return
    }
    const flags = pending[7]
    const headerDataLength = pending[8]
    const ptsDtsFlags = flags >> 6
    if (ptsDtsFlags === 0x02 || ptsDtsFlags === 0x03) {
      if (headerDataLength < 5 || pending.length < 14) return
      const pts = readPesTimestamp(pending, 9)
      if (ptsDtsFlags === 0x03) {
        if (headerDataLength < 10 || pending.length < 19) return
        onTiming({ pts, dts: readPesTimestamp(pending, 14) })
      } else {
        onTiming({ pts, dts: null })
      }
      pending = null
    } else {
      pending = null
    }
  }
}

export async function readFirstPesTiming(file, pid, { maxBytes = 4 * 1024 * 1024, signal } = {}) {
  let result = null
  const reader = new TsPacketReader(createPesTimingParser(pid, (timing) => {
    if (!result) result = timing
  }))

  let position = 0
  while (!result && position < file.size && position < maxBytes) {
    const end = Math.min(file.size, position + 512 * 1024, maxBytes)
    const buffer = await file.slice(position, end).arrayBuffer(signal)
    reader.push(new Uint8Array(buffer))
    position = end
  }
  return result
}

export async function readLastPesTiming(file, pid, { maxBytes = 4 * 1024 * 1024, signal } = {}) {
  let result = null
  const reader = new TsPacketReader(createPesTimingParser(pid, (timing) => {
    result = timing
  }))

  let position = Math.max(0, file.size - maxBytes)
  while (position < file.size) {
    const end = Math.min(file.size, position + 512 * 1024)
    const buffer = await file.slice(position, end).arrayBuffer(signal)
    reader.push(new Uint8Array(buffer))
    position = end
  }
  return result
}

class PesAssembler {
  constructor(onPayload) {
    this.onPayload = onPayload
    this.active = null
  }

  push(payload, payloadUnitStart) {
    if (payloadUnitStart) {
      this.#finish()
      this.active = {
        chunks: [],
        totalLength: 0,
        headerParsed: false,
        payloadStart: 0,
        expectedLength: null,
        pts: null,
      }
    }
    if (!this.active) {
      return
    }

    const state = this.active
    if (state.totalLength + payload.length > 16 * 1024 * 1024) {
      this.active = null
      return
    }
    state.chunks.push(payload.slice())
    state.totalLength += payload.length

    if (!state.headerParsed) {
      if (state.totalLength < 9) {
        return
      }
      const head = peekChunks(state.chunks, state.totalLength, 19)
      if (head[0] !== 0x00 || head[1] !== 0x00 || head[2] !== 0x01) {
        this.active = null
        return
      }
      const pesPacketLength = (head[4] << 8) | head[5]
      const flags = head[7]
      const headerDataLength = head[8]
      state.payloadStart = 9 + headerDataLength
      state.expectedLength = pesPacketLength > 0 ? 6 + pesPacketLength : null
      if (state.totalLength < state.payloadStart) {
        return
      }
      const ptsDtsFlags = flags >> 6
      if ((ptsDtsFlags === 0x02 || ptsDtsFlags === 0x03) && headerDataLength >= 5 && head.length >= 14) {
        state.pts = readPesTimestamp(head, 9)
      }
      state.headerParsed = true
    }

    if (state.expectedLength !== null && state.totalLength >= state.expectedLength) {
      this.#finish()
    }
  }

  flush() {
    this.#finish()
  }

  #finish() {
    const state = this.active
    this.active = null
    if (!state || !state.headerParsed) {
      return
    }
    const end = state.expectedLength !== null
      ? Math.min(state.expectedLength, state.totalLength)
      : state.totalLength
    if (end <= state.payloadStart) {
      return
    }
    const bytes = concatChunks(state.chunks, state.totalLength)
    this.onPayload(bytes.subarray(state.payloadStart, end), state.pts)
  }
}

class EsBuffer {
  constructor() {
    this.data = EMPTY_BYTES
    this.markers = []
  }

  append(chunk, pts) {
    if (chunk.length === 0) {
      return
    }
    const offset = this.data.length
    if (offset + chunk.length > 32 * 1024 * 1024) throw new Error('Video access unit exceeds 32 MiB')
    const next = new Uint8Array(offset + chunk.length)
    next.set(this.data, 0)
    next.set(chunk, offset)
    this.data = next
    this.markers.push({ offset, pts: pts ?? null })
  }

  compact(consumed) {
    if (consumed <= 0) {
      return
    }
    this.data = this.data.slice(consumed)
    // A PES can start with the preceding sequence end (AVS2 0xb1).
    // Keep the marker covering the first retained byte, even mid-payload.
    const first = this.markers.findLastIndex(marker => marker.offset <= consumed)
    this.markers = this.markers.slice(Math.max(0, first))
      .map(marker => ({ offset: Math.max(0, marker.offset - consumed), pts: marker.pts }))
  }

  ptsForFrame(start, end, lastPts) {
    let chosen = null
    for (const marker of this.markers) {
      if (marker.offset > start) break
      if (marker.pts !== null) {
        chosen = marker.pts
      }
    }
    if (chosen === null) {
      for (const marker of this.markers) {
        if (marker.offset >= end) break
        if (marker.offset >= start && marker.pts !== null) {
          chosen = marker.pts
          break
        }
      }
    }
    return chosen ?? lastPts
  }
}

const H264_VCL_TYPES = new Set([1, 2, 3, 4, 5])
const H264_PREFIX_TYPES = new Set([6, 7, 8, 13, 14, 15])

export class H264FrameSplitter {
  constructor(onFrame) {
    this.onFrame = onFrame
    this.buffer = new EsBuffer()
    this.frameStart = 0
    this.hasVcl = false
    this.pendingPrefix = -1
    this.seenSps = false
    this.seenPps = false
    this.scanFrom = 0
    this.lastPts = null
  }

  push(payload, pts) {
    if (pts !== null && pts !== undefined) {
      this.lastPts = pts
    }
    this.buffer.append(payload, pts)
    this.#scan()
  }

  flush() {
    if (
      this.hasVcl
      && this.seenSps
      && this.seenPps
      && this.frameStart < this.buffer.data.length
    ) {
      this.#emit(this.frameStart, this.buffer.data.length)
    }
  }

  #scan() {
    const data = this.buffer.data
    let i = this.scanFrom
    while (i + 3 < data.length) {
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
        const nalHeader = i + 3
        if (nalHeader >= data.length) {
          break
        }
        const prefixStart = i > 0 && data[i - 1] === 0 ? i - 1 : i
        const nalType = data[nalHeader] & 0x1f
        this.#handleNal(prefixStart, nalHeader, nalType, data)
        i = nalHeader + 1
      } else {
        i += 1
      }
    }
    this.scanFrom = Math.max(0, data.length - 3)
    this.#compactConsumed()
  }

  #handleNal(prefixStart, nalHeader, nalType, data) {
    if (nalType === 7) {
      this.seenSps = true
    } else if (nalType === 8) {
      this.seenPps = true
    }

    if (nalType === 9) {
      if (this.hasVcl) {
        const boundary = this.pendingPrefix >= 0 ? this.pendingPrefix : prefixStart
        if (boundary > this.frameStart) {
          this.#emit(this.frameStart, boundary)
        }
        this.frameStart = boundary
        this.pendingPrefix = -1
        this.hasVcl = false
      }
      return
    }

    if (H264_PREFIX_TYPES.has(nalType)) {
      if (this.hasVcl && this.pendingPrefix < 0 && prefixStart > this.frameStart) {
        this.pendingPrefix = prefixStart
      }
      return
    }

    if (!H264_VCL_TYPES.has(nalType)) {
      return
    }

    // first_mb_in_slice is the first ue(v) in the slice header: 0 encodes as
    // a single leading 1 bit, so a new picture's first slice has the MSB set.
    const payloadByte = nalHeader + 1 < data.length ? data[nalHeader + 1] : 0x80
    const firstSlice = (payloadByte & 0x80) !== 0
    if (this.hasVcl && firstSlice) {
      const boundary = this.pendingPrefix >= 0 ? this.pendingPrefix : prefixStart
      if (boundary > this.frameStart) {
        this.#emit(this.frameStart, boundary)
      }
      this.frameStart = boundary
      this.pendingPrefix = -1
      this.hasVcl = false
    }
    this.hasVcl = true
  }

  #compactConsumed() {
    if (this.frameStart <= 0) {
      return
    }
    const consumed = this.frameStart
    this.buffer.compact(consumed)
    if (this.pendingPrefix >= 0) {
      this.pendingPrefix = Math.max(0, this.pendingPrefix - consumed)
    }
    this.scanFrom = Math.max(0, this.scanFrom - consumed)
    this.frameStart = 0
  }

  #emit(start, end) {
    if (end <= start || !this.seenSps || !this.seenPps) {
      return
    }
    const pts = this.buffer.ptsForFrame(start, end, this.lastPts)
    this.onFrame({
      data: this.buffer.data.slice(start, end),
      pts,
    })
  }
}

class AvsPlusFrameSplitter {
  constructor(onFrame) {
    this.onFrame = onFrame
    this.buffer = new EsBuffer()
    this.frameStart = 0
    this.hasPicture = false
    this.pendingPrefix = -1
    this.scanFrom = 0
    this.lastPts = null
  }

  push(payload, pts) {
    if (pts !== null && pts !== undefined) {
      this.lastPts = pts
    }
    this.buffer.append(payload, pts)
    this.#scan()
  }

  flush() {
    if (!this.hasPicture) {
      return
    }
    const end = this.pendingPrefix >= 0 ? this.pendingPrefix : this.buffer.data.length
    if (end > this.frameStart) {
      this.#emit(this.frameStart, end)
    }
  }

  #scan() {
    const data = this.buffer.data
    let i = this.scanFrom
    while (i + 3 < data.length) {
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
        const code = data[i + 3]
        const offset = i
        if (PREFIX_CODES.has(code)) {
          if (this.hasPicture && this.pendingPrefix < 0 && offset > this.frameStart) {
            this.pendingPrefix = offset
          }
        } else if (PICTURE_CODES.has(code)) {
          if (this.hasPicture) {
            const boundary = this.pendingPrefix >= 0 ? this.pendingPrefix : offset
            if (boundary > this.frameStart) {
              this.#emit(this.frameStart, boundary)
            }
            this.frameStart = boundary
            this.pendingPrefix = -1
          }
          this.hasPicture = true
        }
        i += 4
      } else {
        i += 1
      }
    }
    this.scanFrom = Math.max(0, data.length - 3)
    this.#compactConsumed()
  }

  #compactConsumed() {
    if (this.frameStart <= 0) {
      return
    }
    const consumed = this.frameStart
    this.buffer.compact(consumed)
    if (this.pendingPrefix >= 0) {
      this.pendingPrefix = Math.max(0, this.pendingPrefix - consumed)
    }
    this.scanFrom = Math.max(0, this.scanFrom - consumed)
    this.frameStart = 0
  }

  #emit(start, end) {
    if (end <= start) {
      return
    }
    const pts = this.buffer.ptsForFrame(start, end, this.lastPts)
    this.onFrame({
      data: this.buffer.data.slice(start, end),
      pts,
    })
  }
}

function isMpeg2SliceStartCode(code) {
  return code >= 0x01 && code <= 0xaf
}

class Mpeg2FrameSplitter {
  constructor(onFrame) {
    this.onFrame = onFrame
    this.buffer = new EsBuffer()
    this.frameStart = 0
    this.inPicture = false
    this.hasSlice = false
    this.seenSequenceHeader = false
    this.scanFrom = 0
    this.lastPts = null
  }

  push(payload, pts) {
    if (pts !== null && pts !== undefined) {
      this.lastPts = pts
    }
    this.buffer.append(payload, pts)
    this.#scan()
  }

  flush() {
    if (
      this.inPicture
      && this.hasSlice
      && this.frameStart < this.buffer.data.length
    ) {
      this.#emit(this.frameStart, this.buffer.data.length)
    }
  }

  #scan() {
    const data = this.buffer.data
    let i = this.scanFrom
    while (i + 3 < data.length) {
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
        const code = data[i + 3]
        const offset = i
        if (isMpeg2SliceStartCode(code)) {
          if (this.inPicture) {
            this.hasSlice = true
          }
        } else {
          if (this.inPicture && this.hasSlice) {
            if (offset > this.frameStart) {
              this.#emit(this.frameStart, offset)
            }
            this.frameStart = offset
            this.inPicture = false
            this.hasSlice = false
          }
          if (code === 0xb3) {
            this.seenSequenceHeader = true
          } else if (code === 0x00) {
            this.inPicture = true
            this.hasSlice = false
          }
        }
        i += 4
      } else {
        i += 1
      }
    }
    this.scanFrom = Math.max(0, data.length - 3)
    if (this.frameStart > 0) {
      const consumed = this.frameStart
      this.buffer.compact(consumed)
      this.scanFrom = Math.max(0, this.scanFrom - consumed)
      this.frameStart = 0
    }
  }

  #emit(start, end) {
    if (!this.seenSequenceHeader || end <= start) {
      return
    }
    const pts = this.buffer.ptsForFrame(start, end, this.lastPts)
    this.onFrame({
      data: this.buffer.data.slice(start, end),
      pts,
    })
  }
}

class Avs2FrameSplitter {
  constructor(onFrame) {
    this.onFrame = onFrame
    this.buffer = new EsBuffer()
    this.frameStart = 0
    this.hasPicture = false
    this.scanFrom = 0
    this.lastPts = null
  }

  push(payload, pts) {
    if (pts !== null && pts !== undefined) {
      this.lastPts = pts
    }
    this.buffer.append(payload, pts)
    this.#scan()
  }

  flush() {
    if (this.hasPicture && this.frameStart < this.buffer.data.length) {
      this.#emit(this.frameStart, this.buffer.data.length)
    }
  }

  #scan() {
    const data = this.buffer.data
    let i = this.scanFrom
    while (i + 3 < data.length) {
      if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
        const code = data[i + 3]
        const offset = i
        const isPicture = code === 0xb3 || code === 0xb6
        if ((code === 0xb0 || isPicture) && this.hasPicture) {
          if (offset > this.frameStart) {
            this.#emit(this.frameStart, offset)
          }
          this.frameStart = offset
          this.hasPicture = isPicture
        } else if (isPicture) {
          this.hasPicture = true
        }
        i += 4
      } else {
        i += 1
      }
    }
    this.scanFrom = Math.max(0, data.length - 3)
    this.#compactConsumed()
  }

  #compactConsumed() {
    if (this.frameStart <= 0) {
      return
    }
    const consumed = this.frameStart
    this.buffer.compact(consumed)
    this.scanFrom = Math.max(0, this.scanFrom - consumed)
    this.frameStart = 0
  }

  #emit(start, end) {
    if (end <= start) {
      return
    }
    const pts = this.buffer.ptsForFrame(start, end, this.lastPts)
    this.onFrame({
      data: this.buffer.data.slice(start, end),
      pts,
    })
  }
}

/**
 * Streaming parser for one selected video track and one selected audio track.
 * Frames are emitted as plain ES access units with PTS in 90 kHz ticks.
 */
export class TsStreamParser {
  constructor({
    videoPid = null,
    videoCodec = null,
    audioPid = null,
    audioCodec = null,
    onVideo = () => {},
    onAudio = () => {},
    onPacket,
    onDiscontinuity,
    initialPts = null,
  } = {}) {
    this.lastPts = initialPts
    this.onDiscontinuity = onDiscontinuity
    this.counters = new Map()
    this.videoPid = videoPid
    this.pesAssemblers = new Map()
    this.videoSplitter = null
    this.audioSplitter = null

    if (videoPid !== null && videoPid !== undefined) {
      let videoSplitter
      if (videoCodec === 'avs2') {
        videoSplitter = new Avs2FrameSplitter(onVideo)
      } else if (videoCodec === 'mpeg2' || videoCodec === 'mpeg2video') {
        videoSplitter = new Mpeg2FrameSplitter(onVideo)
      } else if (videoCodec === 'h264') {
        videoSplitter = new H264FrameSplitter(onVideo)
      } else {
        videoSplitter = new AvsPlusFrameSplitter(onVideo)
      }
      this.videoSplitter = videoSplitter
      this.pesAssemblers.set(
        videoPid,
        new PesAssembler((payload, pts) => this.videoSplitter.push(payload, this.#unwrap(pts))),
      )
    }

    if (audioPid !== null && audioPid !== undefined) {
      if (!audioCodecs.includes(audioCodec)) {
        throw new Error(`Unsupported audio codec for TS extraction: ${audioCodec}`)
      }
      const audioSplitter = new AudioFrameSplitter(audioCodec, onAudio)
      this.audioSplitter = audioSplitter
      this.pesAssemblers.set(
        audioPid,
        new PesAssembler((payload, pts) => this.audioSplitter.push(payload, this.#unwrap(pts))),
      )
    }

    this.reader = new TsPacketReader(packet => this.#processPacket(packet), onPacket)
  }

  #unwrap(pts) {
    if (pts === null) return null
    if (this.lastPts !== null) pts += Math.round((this.lastPts - pts) / 2 ** 33) * 2 ** 33
    this.lastPts = pts
    return pts
  }

  push(chunk) {
    this.reader.push(chunk)
  }

  flush() {
    for (const assembler of this.pesAssemblers.values()) {
      assembler.flush()
    }
    this.videoSplitter?.flush()
    this.audioSplitter?.flush()
  }

  #resetPid(pid, assembler) {
    assembler.active = null
    if (pid === this.videoPid) {
      this.videoSplitter = new this.videoSplitter.constructor(this.videoSplitter.onFrame)
    } else {
      this.audioSplitter = new AudioFrameSplitter(this.audioSplitter.codec, this.audioSplitter.onFrame)
    }
  }

  reset() {
    for (const [pid, assembler] of this.pesAssemblers) this.#resetPid(pid, assembler)
    this.reader.buffer = EMPTY_BYTES
    this.reader.aligned = false
    this.counters.clear()
    this.lastPts = null
  }

  #processPacket({ pid, payloadUnitStart, payload, counter, discontinuity }) {
    const assembler = this.pesAssemblers.get(pid)
    if (!assembler) return
    if (this.onDiscontinuity) {
      const previous = this.counters.get(pid)
      this.counters.set(pid, counter)
      if (!discontinuity && counter === previous) return
      if (discontinuity || (previous !== undefined && counter !== ((previous + 1) & 15))) {
        this.#resetPid(pid, assembler)
        this.onDiscontinuity(pid)
      }
    }
    assembler.push(payload, payloadUnitStart)
  }
}

export function estimateFrameDurationTicks(ptsSamples, fallbackTicks) {
  const unique = [...new Set(ptsSamples.filter((pts) => Number.isFinite(pts)))].sort((a, b) => a - b)
  let best = null
  for (let i = 1; i < unique.length; i++) {
    const delta = unique[i] - unique[i - 1]
    if (delta > 0 && delta <= 45000 && (best === null || delta < best)) {
      best = delta
    }
  }
  return best ?? fallbackTicks
}
