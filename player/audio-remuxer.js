import { loadDecoder } from '../src/decoder.js'
import { waitForResult } from './source.js'
import { TsPacketReader, TsStreamParser } from './ts-utils.js'

const TS_PACKET_SIZE = 188
const TS_TIMESTAMP_MOD = 1n << 33n

function crc32Mpeg2(bytes) {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 24
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) : (crc << 1)
    }
  }
  return crc >>> 0
}

function buildPsiPacket(pid, cc, sectionBody) {
  const section = new Uint8Array(3 + sectionBody.bytes.length + 4)
  let pos = 0
  section[pos++] = sectionBody.tableId
  const sectionLength = sectionBody.bytes.length + 4
  section[pos++] = 0xb0 | ((sectionLength >> 8) & 0x0f)
  section[pos++] = sectionLength & 0xff
  section.set(sectionBody.bytes, pos)
  pos += sectionBody.bytes.length
  const crc = crc32Mpeg2(section.subarray(0, pos))
  section[pos++] = (crc >>> 24) & 0xff
  section[pos++] = (crc >>> 16) & 0xff
  section[pos++] = (crc >>> 8) & 0xff
  section[pos++] = crc & 0xff

  const packet = new Uint8Array(TS_PACKET_SIZE)
  packet.fill(0xff)
  packet[0] = 0x47
  packet[1] = 0x40 | ((pid >> 8) & 0x1f)
  packet[2] = pid & 0xff
  packet[3] = 0x10 | (cc & 0x0f)
  packet[4] = 0 // pointer_field
  packet.set(section, 5)
  return packet
}

function buildPatPacket(programNumber, pmtPid, cc = 0) {
  const body = [
    0x00, 0x01, // transport_stream_id
    0xc1, // reserved(11) + version(0) + current_next(1)
    0x00, 0x00, // section number, last section number
    (programNumber >> 8) & 0xff, programNumber & 0xff,
    0xe0 | ((pmtPid >> 8) & 0x1f), pmtPid & 0xff,
  ]
  return buildPsiPacket(0, cc, { tableId: 0x00, bytes: Uint8Array.from(body) })
}

function buildPmtPacket(programNumber, pmtPid, pcrPid, streams, cc = 0) {
  const body = [
    (programNumber >> 8) & 0xff, programNumber & 0xff,
    0xc1,
    0x00, 0x00,
    0xe0 | ((pcrPid >> 8) & 0x1f), pcrPid & 0xff,
    0xf0, 0x00, // program_info_length = 0
  ]
  for (const stream of streams) {
    body.push(
      stream.streamType & 0xff,
      0xe0 | ((stream.pid >> 8) & 0x1f), stream.pid & 0xff,
      0xf0, 0x00,
    )
  }
  return buildPsiPacket(pmtPid, cc, { tableId: 0x02, bytes: Uint8Array.from(body) })
}

function writePts(bytes, offset, ptsTicks) {
  const pts = BigInt(Math.trunc(ptsTicks)) & (TS_TIMESTAMP_MOD - 1n)
  bytes[offset] = 0x21 | Number((pts >> 29n) & 0x0en)
  bytes[offset + 1] = Number((pts >> 22n) & 0xffn)
  bytes[offset + 2] = 0x01 | Number((pts >> 14n) & 0xfen)
  bytes[offset + 3] = Number((pts >> 7n) & 0xffn)
  bytes[offset + 4] = 0x01 | Number((pts << 1n) & 0xfen)
}

function buildAudioPesPackets(pid, ccState, adtsFrame, ptsTicks) {
  const pesLength = 8 + adtsFrame.length // flags+header len + PTS + payload
  const pes = new Uint8Array(6 + pesLength)
  pes[0] = 0x00
  pes[1] = 0x00
  pes[2] = 0x01
  pes[3] = 0xc0 // audio stream_id
  pes[4] = (pesLength >> 8) & 0xff
  pes[5] = pesLength & 0xff
  pes[6] = 0x80 // '10' + no flags
  pes[7] = 0x80 // PTS only
  pes[8] = 0x05
  writePts(pes, 9, ptsTicks)
  pes.set(adtsFrame, 14)

  const packetCount = Math.ceil(pes.length / 184)
  const packets = new Uint8Array(packetCount * TS_PACKET_SIZE)
  let srcOffset = 0
  for (let i = 0; i < packetCount; i++) {
    const remaining = pes.length - srcOffset
    const payloadLength = Math.min(184, remaining)
    const packetOffset = i * TS_PACKET_SIZE
    packets[packetOffset] = 0x47
    const pusi = i === 0 ? 0x40 : 0x00
    packets[packetOffset + 1] = pusi | ((pid >> 8) & 0x1f)
    packets[packetOffset + 2] = pid & 0xff
    if (payloadLength < 184) {
      const adaptationLength = 183 - payloadLength
      packets[packetOffset + 3] = 0x30 | (ccState.cc & 0x0f)
      packets[packetOffset + 4] = adaptationLength
      if (adaptationLength > 0) {
        packets[packetOffset + 5] = 0x00
        packets.fill(0xff, packetOffset + 6, packetOffset + 4 + 1 + adaptationLength)
      }
      packets.set(pes.subarray(srcOffset, srcOffset + payloadLength), packetOffset + 5 + adaptationLength)
    } else {
      packets[packetOffset + 3] = 0x10 | (ccState.cc & 0x0f)
      packets.set(pes.subarray(srcOffset, srcOffset + payloadLength), packetOffset + 4)
    }
    ccState.cc = (ccState.cc + 1) & 0x0f
    srcOffset += payloadLength
  }
  return packets
}

function splitAdtsFrames(bytes) {
  const frames = []
  let offset = 0
  while (offset + 7 <= bytes.length) {
    if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xf0) !== 0xf0) {
      break
    }
    const frameLength = ((bytes[offset + 3] & 0x03) << 11)
      | (bytes[offset + 4] << 3)
      | ((bytes[offset + 5] & 0xe0) >> 5)
    if (frameLength < 7 || offset + frameLength > bytes.length) {
      break
    }
    frames.push(bytes.subarray(offset, offset + frameLength))
    offset += frameLength
  }
  if (frames.length === 0 && bytes.length > 0) {
    frames.push(bytes)
  }
  return frames
}

async function loadAacEncoder(options) {
  const { loadAacEncoder: load } = await import('../src/aac-encoder.js')
  return load(options)
}

let aacEncoderModulePromise = null

function loadAacEncoderModule() {
  if (!aacEncoderModulePromise) {
    aacEncoderModulePromise = loadAacEncoder().catch((error) => {
      aacEncoderModulePromise = null
      throw error
    })
  }
  return aacEncoderModulePromise
}

export async function isAacTranscodeSupported() {
  try {
    await loadAacEncoderModule()
    return true
  } catch {
    return false
  }
}

class AacTranscoder {
  constructor(sampleRate, encoder) {
    this.sampleRate = sampleRate
    this.encoder = encoder
    this.chunks = []
    this.nextChunkIndex = 0
    this.closed = false
    // FFmpeg's native AAC encoder emits one initial priming frame (containing
    // bitstream info) before the packet that represents the first 1024 PTS
    // samples. Keeping the offset separate lets the remuxer skip that frame
    // and align the following packets with the source timeline.
    this.delayFrames = 1
    this.left = new Float32Array(1024)
    this.right = new Float32Array(1024)
    this.fill = 0
    this.basePts = null
  }

  static create(module, sampleRate, bitrate) {
    let encoder
    try {
      encoder = module.createEncoder({
        sampleRate,
        channels: 2,
        bitrate,
      })
    } catch (error) {
      throw new Error(`当前浏览器或环境无法创建 AAC 编码器：${error instanceof Error ? error.message : String(error)}`)
    }
    return new AacTranscoder(sampleRate, encoder)
  }

  setBasePts(pts) {
    if (this.basePts === null) {
      this.basePts = pts
    }
  }

  pushAudio(audio) {
    if (this.closed) return
    const { sampleRate, channels, samples } = audio
    if (sampleRate && sampleRate !== this.sampleRate) {
      return
    }
    const pcm = audio.pcm
    for (let i = 0; i < samples; i++) {
      let left
      let right
      if (channels === 1) {
        left = right = pcm[i]
      } else if (channels === 2) {
        left = pcm[i * 2]
        right = pcm[i * 2 + 1]
      } else if (channels >= 6) {
        const fl = pcm[i * channels]
        const fr = pcm[i * channels + 1]
        const fc = pcm[i * channels + 2]
        const lfe = pcm[i * channels + 3]
        const bl = pcm[i * channels + 4]
        const br = pcm[i * channels + 5]
        left = fl + 0.7071 * (fc + bl) + 0.35 * lfe
        right = fr + 0.7071 * (fc + br) + 0.35 * lfe
      } else if (channels === 3) {
        const fl = pcm[i * 3]
        const fr = pcm[i * 3 + 1]
        const fc = pcm[i * 3 + 2]
        left = fl + 0.7071 * fc
        right = fr + 0.7071 * fc
      } else {
        left = pcm[i * channels]
        right = pcm[i * channels + 1]
      }
      this.left[this.fill] = Math.max(-1, Math.min(1, left))
      this.right[this.fill] = Math.max(-1, Math.min(1, right))
      this.fill += 1
      if (this.fill === 1024) {
        this.#encodeBufferedFrame()
      }
    }
  }

  #encodeBufferedFrame() {
    if (this.closed) return
    const planar = new Float32Array(2048)
    planar.set(this.left, 0)
    planar.set(this.right, 1024)
    const frames = this.encoder.encode(planar, 1024)
    for (const data of frames) {
      this.chunks.push({ index: this.nextChunkIndex++, data })
    }
    this.fill = 0
  }

  flush() {
    if (this.closed) return
    if (this.fill > 0) {
      this.left.fill(0, this.fill)
      this.right.fill(0, this.fill)
      this.#encodeBufferedFrame()
    }
    const frames = this.encoder.flush()
    for (const data of frames) {
      this.chunks.push({ index: this.nextChunkIndex++, data })
    }
  }

  takeReadyChunks() {
    const ready = this.chunks
    this.chunks = []
    return ready
  }

  chunkPts(chunkIndex) {
    const ticksPerFrame = (1024 * 90000) / this.sampleRate
    return Math.round(this.basePts + (chunkIndex - this.delayFrames) * ticksPerFrame)
  }

  close() {
    this.closed = true
    try {
      this.encoder.close()
    } catch {
      // Ignore close failures.
    }
  }
}

// Copy only the adaptation field when PCR lives on a PID other than video.
// In particular, never forward the original AC-3 payload on the new AAC PID.
function clockPacket(packet, counter) {
  if (!(packet[3] & 0x20) || packet[4] < 7 || !(packet[5] & 0x10)) return null
  const clock = new Uint8Array(188).fill(0xff)
  clock.set(packet.subarray(0, 12))
  clock[1] &= 0x1f
  clock[3] = 0x20 | counter
  clock[4] = 183
  clock[5] &= 0x90
  return clock
}

// Feed mpegts.js one program when the input has multiple tracks. Its TS
// demuxer otherwise chooses PIDs independently of the player's selectors.
export function createTrackFilter(videoTrack, audioTrack, onData) {
  const streams = audioTrack ? [videoTrack, audioTrack] : [videoTrack]
  const program = videoTrack.programNumber || 1
  const pcrPid = videoTrack.pcrPid ?? videoTrack.pid
  const pids = new Set(streams.map(track => track.pid))
  let pmtPid = 0x1000
  while (pids.has(pmtPid) || pmtPid === pcrPid) pmtPid++
  let cc = 0
  let packets = []
  const reader = new TsPacketReader(() => {}, (packet, pid) => {
    if (cc === 0 || (pid === 0 && (packet[1] & 0x40))) {
      packets.push(buildPatPacket(program, pmtPid, cc))
      packets.push(buildPmtPacket(program, pmtPid, pcrPid, streams, cc))
      cc++
    }
    if (pids.has(pid)) packets.push(packet)
    else if (pid === pcrPid) {
      const clock = clockPacket(packet, 0)
      if (clock) packets.push(clock)
    }
  })
  return {
    push(chunk) {
      reader.push(chunk)
      if (!packets.length) return
      const output = new Uint8Array(packets.length * TS_PACKET_SIZE)
      for (const [index, packet] of packets.entries()) output.set(packet, index * TS_PACKET_SIZE)
      packets = []
      return onData(output)
    },
    close() { packets = [] },
  }
}

export async function createAudioRemuxer({
  videoTrack, audioTrack, bitrate = 192000, onData, onError, onDiscontinuity,
  signal, wasmBaseUrl, onLoading, firstVideoPts = null, resumed = false,
  counters = { audioCc: { cc: 0 }, patCc: 0, pmtCc: 0 },
}) {
  if (!['ac3', 'eac3'].includes(audioTrack?.codec) || !videoTrack || typeof onData !== 'function') {
    throw new TypeError('A video track, AC-3/E-AC-3 track and onData callback are required')
  }
  signal?.throwIfAborted()
  if (videoTrack.pid === audioTrack.pid || ![videoTrack.pid, audioTrack.pid].every(pid =>
    Number.isInteger(pid) && pid > 0 && pid < 0x1fff)) {
    throw new RangeError('Expected two distinct TS stream PIDs')
  }
  if (!Number.isFinite(bitrate) || bitrate <= 0) throw new RangeError('Invalid AAC bitrate')
  const videoPid = videoTrack.pid
  const audioPid = audioTrack.pid
  const pcrPid = videoTrack.pcrPid ?? videoPid
  const program = videoTrack.programNumber || audioTrack.programNumber || 1
  const types = { h264: 0x1b, hevc: 0x24, mpeg2video: 2, mpeg2: 2, 'avs+': 0x42, avs2: 0xd2 }
  const videoType = videoTrack.streamType ?? types[videoTrack.codec]
  if (!videoType) throw new Error('Missing video stream type')
  const streams = [
    { pid: videoPid, streamType: videoType },
    { pid: audioPid, streamType: 0x0f },
  ]
  let pmtPid = 0x1000
  while ([videoPid, audioPid, pcrPid].includes(pmtPid)) pmtPid++
  const moduleOptions = wasmBaseUrl ? { wasmBaseUrl } : {}
  const loading = Promise.all([
    loadDecoder(audioTrack.codec, { moduleOptions }),
    wasmBaseUrl ? loadAacEncoder(moduleOptions) : loadAacEncoderModule(),
  ])
  onLoading?.(audioTrack.codec, loading)
  const [decoderModule, encoderModule] = await waitForResult(loading, signal)
  signal?.throwIfAborted()

  let decoder = decoderModule.createDecoder()
  let transcoder = null
  let expectedPts = null
  let output = []
  let bytes = 0
  let packetsSincePsi = 0
  const lifetime = new AbortController()
  let flushed = false
  let busy = false
  let parser
  function append(data) {
    output.push(data)
    bytes += data.length
  }

  function tables() {
    append(buildPatPacket(program, pmtPid, counters.patCc++))
    append(buildPmtPacket(program, pmtPid, pcrPid, streams, counters.pmtCc++))
    packetsSincePsi = 0
  }

  function packet(data, pid) {
    if (++packetsSincePsi >= 2048 || (pid === 0 && packetsSincePsi > 2 && (data[1] & 0x40))) tables()
    if (pid === videoPid) append(data.slice())
    else if (pid === pcrPid) {
      const clock = clockPacket(data, pid === audioPid ? (counters.audioCc.cc + 15) & 15 : 0)
      if (clock) append(clock)
    }
  }

  function drain() {
    for (const chunk of transcoder.takeReadyChunks()) {
      if (resumed && chunk.index < transcoder.delayFrames) continue
      let pts = transcoder.chunkPts(chunk.index)
      for (const adts of splitAdtsFrames(chunk.data)) {
        append(buildAudioPesPackets(audioPid, counters.audioCc, adts, Math.round(pts)))
        pts += 1024 * 90000 / transcoder.sampleRate
      }
    }
  }

  function resetAudio() {
    transcoder?.close()
    transcoder = null
    expectedPts = null
    decoder.close()
    decoder = decoderModule.createDecoder()
    resumed = true
  }

  function audio(frame) {
    const pts = frame.pts ?? expectedPts
    if (pts === null || (firstVideoPts !== null && pts < firstVideoPts - 2880)) return
    firstVideoPts = null
    if (expectedPts !== null && Math.abs(pts - expectedPts) > 4500) {
      resetAudio()
      onDiscontinuity?.(audioPid)
    }
    let decoded
    try {
      decoded = decoder.decode(frame.data, pts)
    } catch (error) {
      if (typeof error.code !== 'number') throw error
      resetAudio()
      onDiscontinuity?.(audioPid)
      return
    }
    for (const pcm of decoded) {
      if (transcoder && transcoder.sampleRate !== pcm.sampleRate) resetAudio()
      if (!transcoder) {
        transcoder = AacTranscoder.create(encoderModule, pcm.sampleRate, bitrate)
        transcoder.setBasePts(pts)
      }
      // Accumulate against the encoder clock so small drift is visible at the next PES.
      expectedPts = (expectedPts ?? pts) + pcm.samples * 90000 / pcm.sampleRate
      transcoder.pushAudio(pcm)
      drain()
    }
  }

  function start() {
    parser = new TsStreamParser({
      audioPid, audioCodec: audioTrack.codec, onAudio: audio, onPacket: packet,
      initialPts: firstVideoPts,
      onDiscontinuity(pid) {
        resetAudio()
        onDiscontinuity?.(pid)
      },
    })
    tables()
  }

  function check() {
    signal?.throwIfAborted()
    if (lifetime.signal.aborted || flushed) throw new Error('Remuxer closed or flushed')
    if (busy) throw new Error('Await the previous remux operation first')
  }

  function destroy() {
    if (lifetime.signal.aborted) return
    lifetime.abort(signal?.reason)
    signal?.removeEventListener('abort', destroy)
    decoder.close()
    transcoder?.close()
    output = []
    parser = null
  }

  async function emit() {
    if (!bytes) return
    const data = new Uint8Array(bytes)
    let offset = 0
    for (const packet of output) {
      data.set(packet, offset)
      offset += packet.length
    }
    output = []
    bytes = 0
    await waitForResult(onData(data), lifetime.signal)
  }

  async function process(chunk) {
    check()
    busy = true
    try {
      if (chunk === null) {
        parser.flush()
        if (transcoder) {
          transcoder.flush()
          drain()
        }
        flushed = true
        await emit()
      } else {
        const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        const block = TS_PACKET_SIZE * 2048
        for (let i = 0; i < data.length; i += block) {
          signal?.throwIfAborted()
          lifetime.signal.throwIfAborted()
          parser.push(data.subarray(i, i + block))
          if (bytes >= 188 * 16) await emit()
        }
      }
    } catch (error) {
      if (lifetime.signal.aborted) throw error
      destroy()
      onError?.(error)
      throw error
    } finally {
      busy = false
    }
  }

  start()
  signal?.addEventListener('abort', destroy, { once: true })
  return {
    push: chunk => process(chunk),
    flush: () => process(null),
    reset() {
      if (busy || lifetime.signal.aborted) throw new Error('Cannot reset a busy or destroyed remuxer')
      resetAudio()
      flushed = false
      firstVideoPts = null
      output = []
      bytes = 0
      start()
    },
    destroy,
  }
}
