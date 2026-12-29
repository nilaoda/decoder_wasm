// Minimal MPEG-TS demuxer for AC-3/E-AC-3 elementary streams.
//
// This handles just enough of ISO/IEC 13818 transport streams to pull audio ES
// frames out of broadcast/IPTV streams: PAT/PMT parsing, PES reassembly across
// TS packets, and AC-3/E-AC-3 frame splitting. Video and other PIDs are skipped.
//
// The output frames are plain ES access units ready for the corresponding decoder.
// mpegts.js has an internal TSDemuxer with similar logic, but it is not part of
// its public API; this file keeps the pipeline dependency-free and small.

import { parseAudioFrameHeader } from './audio-frames.js'

const TS_PACKET_SIZE = 188
const STREAM_TYPE_PRIVATE_DATA = 0x06
const STREAM_TYPE_AC3 = 0x81
const STREAM_TYPE_EAC3 = 0x87
const EMPTY_BYTES = new Uint8Array(0)

function concatBytes(chunks, totalLength) {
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

export function readPesTimestamp(bytes, offset) {
  const b0 = bytes[offset]
  const b1 = bytes[offset + 1]
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  const b4 = bytes[offset + 4]
  return (
    (b0 & 0x0e) * 536870912 +
    b1 * 4194304 +
    (b2 & 0xfe) * 16384 +
    b3 * 128 +
    (b4 >> 1)
  )
}

export function detectCodecFromDescriptors(descriptors) {
  let offset = 0
  while (offset + 2 <= descriptors.length) {
    const tag = descriptors[offset]
    const length = descriptors[offset + 1]
    const bodyStart = offset + 2
    const bodyEnd = bodyStart + length
    if (bodyEnd > descriptors.length) {
      break
    }
    if (tag === 0x6a) {
      return 'ac3'
    }
    if (tag === 0x7a) {
      return 'eac3'
    }
    if (tag === 0x05 && length >= 4) {
      const tagText = String.fromCharCode(
        descriptors[bodyStart],
        descriptors[bodyStart + 1],
        descriptors[bodyStart + 2],
        descriptors[bodyStart + 3],
      )
      if (tagText === 'AC-3') {
        return 'ac3'
      }
      if (tagText === 'EAC3' || tagText === 'EC-3') {
        return 'eac3'
      }
      if (tagText === 'DRA1') {
        return 'dra'
      }
    }
    offset = bodyEnd
  }
  return null
}

export class SectionAssembler {
  constructor(onSection) {
    this.onSection = onSection
    this.pending = null
    this.expectedLength = 0
  }

  reset() {
    this.pending = null
    this.expectedLength = 0
  }

  push(payload, payloadUnitStart) {
    if (payloadUnitStart) {
      const pointer = payload[0]
      let offset = 1
      if (pointer > 0) {
        const before = payload.subarray(1, Math.min(payload.length, 1 + pointer))
        if (this.pending) {
          this.#appendPending(before)
        }
        this.reset()
        offset += pointer
      } else {
        this.reset()
      }

      while (offset < payload.length) {
        const tableId = payload[offset]
        if (tableId === 0xff) {
          break
        }
        if (offset + 3 > payload.length) {
          this.pending = payload.slice(offset)
          this.expectedLength = 0
          break
        }
        const sectionLength = ((payload[offset + 1] & 0x0f) << 8) | payload[offset + 2]
        const totalLength = 3 + sectionLength
        if (offset + totalLength <= payload.length) {
          this.onSection(payload.subarray(offset, offset + totalLength))
          offset += totalLength
          continue
        }
        this.pending = payload.slice(offset)
        this.expectedLength = totalLength
        break
      }
      return
    }

    if (!this.pending) {
      return
    }
    this.#appendPending(payload)
  }

  #appendPending(slice) {
    if (!this.pending) {
      return
    }
    const pending = this.pending
    const combined = new Uint8Array(pending.length + slice.length)
    combined.set(pending, 0)
    combined.set(slice, pending.length)
    this.pending = combined

    if (this.expectedLength === 0 && combined.length >= 3) {
      if (combined[0] === 0xff) {
        this.reset()
        return
      }
      this.expectedLength = 3 + (((combined[1] & 0x0f) << 8) | combined[2])
    }
    if (this.expectedLength > 0 && combined.length >= this.expectedLength) {
      const section = combined.slice(0, this.expectedLength)
      const remainder = combined.subarray(this.expectedLength)
      this.reset()
      this.onSection(section)
      if (remainder.length > 0 && remainder[0] !== 0xff) {
        this.pending = remainder.slice(0)
        this.expectedLength = 0
        if (this.pending.length >= 3) {
          this.#appendPending(EMPTY_BYTES)
        }
      }
    }
  }
}

export class AudioFrameSplitter {
  constructor(codec, onFrame) {
    this.codec = codec
    const dolby = codec === 'ac3' || codec === 'eac3'
    this.syncByte = dolby ? 0x0b : (codec === 'aac-latm' ? 0x56 : 0xff)
    this.headerBytes = dolby ? 6 : ({ aac: 7, 'aac-latm': 3 }[codec] ?? 4)
    this.onFrame = onFrame
    this.leftover = EMPTY_BYTES
    this.currentPts = null
    this.pendingPts = null
  }

  push(payload, pts) {
    if (payload.length === 0) {
      if (pts !== null && pts !== undefined && this.leftover.length === 0) {
        this.currentPts = pts
      }
      return
    }

    const hasLeftover = this.leftover.length > 0
    let bytes = payload
    if (hasLeftover) {
      bytes = new Uint8Array(this.leftover.length + payload.length)
      bytes.set(this.leftover, 0)
      bytes.set(payload, this.leftover.length)
    }

    if (pts !== null && pts !== undefined) {
      if (hasLeftover) {
        this.pendingPts = pts
      } else {
        this.currentPts = pts
      }
    }

    let offset = 0
    while (offset < bytes.length) {
      if (bytes[offset] !== this.syncByte) {
        offset++
        continue
      }
      if (offset + this.headerBytes > bytes.length) break
      const header = parseAudioFrameHeader(bytes, offset, this.codec)
      if (!header) {
        offset += 1
        continue
      }
      if (offset + header.size > bytes.length) {
        break
      }

      this.onFrame({
        data: bytes.slice(offset, offset + header.size),
        pts: this.currentPts,
      })
      if (this.currentPts !== null) {
        this.currentPts = header.sampleRate
          ? this.currentPts + (header.samplesPerFrame * 90000) / header.sampleRate
          : null
      }
      offset += header.size

      if (this.pendingPts !== null) {
        this.currentPts = this.pendingPts
        this.pendingPts = null
      }
    }

    this.leftover = offset < bytes.length ? bytes.slice(offset) : EMPTY_BYTES
  }

  flush() {
    this.leftover = EMPTY_BYTES
  }
}

class PidPesAssembler {
  constructor(codec, onFrame) {
    this.es = new AudioFrameSplitter(codec, onFrame)
    this.active = null
  }

  push(payload, payloadUnitStart) {
    if (payloadUnitStart) {
      this.#finishActive()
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
    // Copy out of the caller's chunk: callers may reuse their input buffer
    // before this PES finishes assembling across later pushes.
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

    if (state.expectedLength != null && state.totalLength >= state.expectedLength) {
      this.#finishActive()
    }
  }

  flush() {
    this.#finishActive()
  }

  #finishActive() {
    const state = this.active
    this.active = null
    if (!state || !state.headerParsed) {
      return
    }
    const end = state.expectedLength != null
      ? Math.min(state.expectedLength, state.totalLength)
      : state.totalLength
    if (end <= state.payloadStart) {
      return
    }
    const bytes = concatBytes(state.chunks, state.totalLength)
    const payload = bytes.subarray(state.payloadStart, end)
    this.es.push(payload, state.pts)
  }
}

export class TsAudioDemuxer {
  constructor() {
    this.buffer = EMPTY_BYTES
    this.aligned = false
    this.pmtPids = new Set()
    this.tracks = new Map()
    this.sectionAssemblers = new Map()
    this.pesAssemblers = new Map()
    this.output = []
  }

  /**
   * Feed MPEG-TS bytes (any chunk size). Returns AC-3/E-AC-3 ES frames
   * completed by this chunk.
   */
  push(chunk) {
    this.output = []
    // Normalize to a plain Uint8Array: Node's Buffer overrides .slice() to
    // return a view, while the parser relies on .slice() making a copy.
    let bytes
    if (chunk instanceof Uint8Array) {
      bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    } else if (ArrayBuffer.isView(chunk)) {
      bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    } else if (chunk instanceof ArrayBuffer) {
      bytes = new Uint8Array(chunk)
    } else {
      throw new TypeError('TS chunk must be an ArrayBuffer or ArrayBufferView')
    }
    if (bytes.length === 0) {
      return []
    }

    let data
    if (this.buffer.length === 0) {
      data = bytes
    } else {
      data = new Uint8Array(this.buffer.length + bytes.length)
      data.set(this.buffer, 0)
      data.set(bytes, this.buffer.length)
    }

    let offset = 0
    if (!this.aligned) {
      offset = this.#findSync(data, 0)
      if (offset < 0) {
        // Keep enough tail bytes to find a sync offset when the next chunk
        // arrives; never discard an entire small chunk.
        const keep = Math.min(data.length, TS_PACKET_SIZE * 2)
        this.buffer = data.slice(data.length - keep)
        return this.output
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
          return this.output
        }
        offset = nextSync
        this.aligned = true
        continue
      }
      this.#processPacket(data.subarray(offset, offset + TS_PACKET_SIZE))
      offset += TS_PACKET_SIZE
    }

    this.buffer = offset < data.length ? data.slice(offset) : EMPTY_BYTES
    return this.output
  }

  /** Flush any PES data still buffered and return remaining complete ES frames. */
  flush() {
    this.output = []
    for (const assembler of this.pesAssemblers.values()) {
      assembler.flush()
    }
    return this.output
  }

  trackList() {
    return [...this.tracks.entries()].map(([pid, codec]) => ({ pid, codec }))
  }

  #findSync(data, start) {
    const limit = data.length - TS_PACKET_SIZE
    for (let i = start; i <= limit; i++) {
      if (data[i] === 0x47 && (i + TS_PACKET_SIZE >= data.length || data[i + TS_PACKET_SIZE] === 0x47)) {
        if (data.length >= i + 2 * TS_PACKET_SIZE + 1) {
          if (data[i + 2 * TS_PACKET_SIZE] !== 0x47) {
            continue
          }
        }
        return i
      }
    }
    return -1
  }

  #processPacket(packet) {
    const payloadUnitStart = (packet[1] & 0x40) !== 0
    const pid = ((packet[1] & 0x1f) << 8) | packet[2]
    const adaptationFieldControl = (packet[3] >> 4) & 0x03
    if (adaptationFieldControl === 0) {
      return
    }

    let payloadStart = 4
    if (adaptationFieldControl === 2 || adaptationFieldControl === 3) {
      const adaptationLength = packet[4]
      payloadStart = 5 + adaptationLength
    }
    if (adaptationFieldControl === 2 || payloadStart >= TS_PACKET_SIZE) {
      return
    }
    const payload = packet.subarray(payloadStart)

    if (pid === 0x0000 || this.pmtPids.has(pid)) {
      let assembler = this.sectionAssemblers.get(pid)
      if (!assembler) {
        assembler = new SectionAssembler((section) => {
          if (pid === 0x0000) {
            this.#parsePat(section)
          } else {
            this.#parsePmt(section)
          }
        })
        this.sectionAssemblers.set(pid, assembler)
      }
      assembler.push(payload, payloadUnitStart)
      return
    }

    const pesAssembler = this.pesAssemblers.get(pid)
    if (pesAssembler) {
      pesAssembler.push(payload, payloadUnitStart)
    }
  }

  #parsePat(section) {
    if (section.length < 12 || section[0] !== 0x00) {
      return
    }
    const entriesEnd = section.length - 4
    for (let offset = 8; offset + 4 <= entriesEnd; offset += 4) {
      const programNumber = (section[offset] << 8) | section[offset + 1]
      const pmtPid = ((section[offset + 2] & 0x1f) << 8) | section[offset + 3]
      if (programNumber !== 0 && !this.pmtPids.has(pmtPid)) {
        this.pmtPids.add(pmtPid)
      }
    }
  }

  #parsePmt(section) {
    if (section.length < 16 || section[0] !== 0x02) {
      return
    }
    const sectionLength = ((section[1] & 0x0f) << 8) | section[2]
    const sectionEnd = Math.min(section.length, 3 + sectionLength - 4)
    const programInfoLength = ((section[10] & 0x0f) << 8) | section[11]
    let offset = 12 + programInfoLength
    while (offset + 5 <= sectionEnd) {
      const streamType = section[offset]
      const pid = ((section[offset + 1] & 0x1f) << 8) | section[offset + 2]
      const esInfoLength = ((section[offset + 3] & 0x0f) << 8) | section[offset + 4]
      const descriptorsStart = offset + 5
      const descriptorsEnd = Math.min(sectionEnd, descriptorsStart + esInfoLength)

      let codec = null
      if (streamType === STREAM_TYPE_AC3) {
        codec = 'ac3'
      } else if (streamType === STREAM_TYPE_EAC3) {
        codec = 'eac3'
      } else if (streamType === STREAM_TYPE_PRIVATE_DATA) {
        codec = detectCodecFromDescriptors(section.subarray(descriptorsStart, descriptorsEnd))
      }

      if ((codec === 'ac3' || codec === 'eac3') && !this.tracks.has(pid)) {
        this.tracks.set(pid, codec)
        this.pesAssemblers.set(pid, new PidPesAssembler(codec, ({ pts, data }) => {
          this.output.push({ pid, codec, pts, data })
        }))
      }
      offset = descriptorsEnd
    }
  }
}
