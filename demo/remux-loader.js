// Streams a local MPEG-TS file while transcoding its AC-3/E-AC-3 audio track
// to stereo AAC (WASM AC-3 decode + WASM AAC encode) and remuxing it
// with the original video TS packets into a new in-memory MPEG-TS stream.
// mpegts.js then plays video and AAC together in one MSE pipeline, letting
// the browser handle A/V synchronization natively.

import { DecoderWorkerClient } from './decoder-client.js'
import { TsStreamParser, readFirstPesTiming } from './ts-utils.js'
import { loadAacEncoder } from '../src/aac-encoder.js'

const TS_PACKET_SIZE = 188
const READ_CHUNK_SIZE = TS_PACKET_SIZE * 2048
const TS_TIMESTAMP_MOD = 1n << 33n

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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

  static async create(sampleRate) {
    const module = await loadAacEncoderModule()
    let encoder
    try {
      encoder = module.createEncoder({
        sampleRate,
        channels: 2,
        bitrate: 192000,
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
    const pcm = new Float32Array(audio.buffer)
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

  async flush() {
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

export function createRemuxAudioLoader(mpegts, file, videoTrack, audioTrack) {
  const { BaseLoader, LoaderStatus, LoaderErrors } = mpegts
  const videoPid = videoTrack.pid
  const audioPid = audioTrack.pid
  const videoStreamType = videoTrack.streamType ?? 0x24
  const programNumber = videoTrack.programNumber ?? audioTrack.programNumber ?? 1
  const pmtPid = (videoPid !== 0x1000 && audioPid !== 0x1000) ? 0x1000 : 0x1001
  const shared = {
    offsetMap: [],
    audioCc: { cc: 0 },
    patCc: 0,
    pmtCc: 0,
    sourceOffset: 0,
  }

  return class RemuxAudioLoader extends BaseLoader {
    constructor(seekHandler, config) {
      super('remux-audio-loader')
      this.TAG = 'RemuxAudioLoader'
      this._seekHandler = seekHandler
      this._config = config
      this._needStash = false
      this._dataSource = null
      this._range = null
      this._aborted = false
      this._token = 0
      this._outputPosition = 0
      this._shared = shared
      this._activeCleanup = null
    }

    open(dataSource, range) {
      this.abort()
      this._dataSource = dataSource
      this._range = range || { from: 0, to: -1 }
      this._aborted = false
      const token = ++this._token
      const from = Math.max(0, this._range.from || 0)

      let resumeInputPosition = null
      const sharedMap = this._shared.offsetMap
      if (from > 0 && sharedMap.length > 0) {
        let bestIndex = -1
        for (let i = 0; i < sharedMap.length; i++) {
          const entry = sharedMap[i]
          if (entry.outEnd <= from && (bestIndex < 0 || entry.outEnd > sharedMap[bestIndex].outEnd)) {
            bestIndex = i
          }
        }
        if (bestIndex >= 0) {
          const best = sharedMap[bestIndex]
          resumeInputPosition = best.inputEnd
          this._shared.offsetMap = sharedMap.slice(0, bestIndex + 1)
          this._shared.audioCc.cc = best.audioCc ?? 0
        }
      }
      if (resumeInputPosition === null) {
        this._shared.offsetMap = []
        this._shared.audioCc.cc = 0
        this._shared.patCc = 0
        this._shared.pmtCc = 0
        this._shared.sourceOffset = 0
      }
      this._outputPosition = from
      this._status = LoaderStatus.kConnecting
      this.onContentLengthKnown?.(file.size)
      if (token !== this._token) return
      if (resumeInputPosition !== null && resumeInputPosition >= file.size) {
        this._status = LoaderStatus.kComplete
        this.onComplete?.(from, from - 1)
        return
      }
      this._status = LoaderStatus.kBuffering
      void this.#pump(token, from, resumeInputPosition)
    }

    abort() {
      this._aborted = true
      this._token += 1
      this._activeCleanup?.()
      this._activeCleanup = null
      if (this._status === LoaderStatus.kConnecting || this._status === LoaderStatus.kBuffering) {
        this._status = LoaderStatus.kIdle
      }
    }

    destroy() {
      this.abort()
      this._dataSource = null
      this._status = LoaderStatus.kIdle
      super.destroy()
    }

    async #pump(token, outputStart, resumeInputPosition) {
      const isCurrent = () => !this._aborted && this._token === token && this._status === LoaderStatus.kBuffering
      let parser = null
      let worker = null
      let transcoder = null
      let pendingVideo = []
      let firstOutputEmitted = false
      let firstVideoPts = 0
      const cleanup = () => {
        transcoder?.close()
        try {
          worker?.close()
        } catch {
          // Ignore worker cleanup failure.
        }
      }
      this._activeCleanup = cleanup
      try {
        const freshStart = resumeInputPosition === null
        if (freshStart) {
          // Align to TS packet boundary (standard files start at 0).
          const probe = new Uint8Array(await file.slice(0, 4 * TS_PACKET_SIZE).arrayBuffer())
          if (!isCurrent()) return
          let alignment = 0
          if (probe[0] !== 0x47) {
            for (let i = 0; i < TS_PACKET_SIZE; i++) {
              if (probe[i] === 0x47 && probe[i + TS_PACKET_SIZE] === 0x47 && probe[i + TS_PACKET_SIZE * 2] === 0x47) {
                alignment = i
                break
              }
            }
          }
          this._shared.sourceOffset = alignment
          const timing = await readFirstPesTiming(file, videoPid).catch(() => null)
          firstVideoPts = timing?.pts ?? 0
        } else {
          firstVideoPts = 0
        }
        if (!isCurrent()) return

        const audioCodec = audioTrack.codec
        worker = new DecoderWorkerClient('ac3', {})
        await worker.ready
        if (!isCurrent()) {
          worker.close()
          return
        }
        const pendingAudioFrames = []
        parser = new TsStreamParser({
          audioPid,
          audioCodec,
          onAudio: (frame) => pendingAudioFrames.push(frame),
        })

        let readPosition = freshStart ? this._shared.sourceOffset : resumeInputPosition
        const headerPackets = freshStart
          ? [
              buildPatPacket(programNumber, pmtPid, this._shared.patCc++),
              buildPmtPacket(
                programNumber,
                pmtPid,
                videoPid,
                [
                  { pid: videoPid, streamType: videoStreamType },
                  { pid: audioPid, streamType: 0x0f },
                ],
                this._shared.pmtCc++,
              ),
            ]
          : []
        let headerPending = headerPackets

        const emitOutput = (videoPackets, audioPackets, inputEnd, firstChunk) => {
          if (!isCurrent()) return false
          const headerBytes = firstChunk
            ? headerPending.reduce((sum, p) => sum + p.length, 0)
            : 0
          const total = headerBytes + videoPackets.length * TS_PACKET_SIZE + audioPackets.length
          if (total === 0) return true
          const out = new Uint8Array(total)
          let offset = 0
          if (firstChunk) {
            for (const packet of headerPending) {
              out.set(packet, offset)
              offset += packet.length
            }
            headerPending = []
            firstOutputEmitted = true
          }
          if (videoPackets.length > 0) {
            for (const packet of videoPackets) {
              out.set(packet, offset)
              offset += TS_PACKET_SIZE
            }
          }
          if (audioPackets.length > 0) {
            out.set(audioPackets, offset)
          }
          const start = this._outputPosition
          this._outputPosition += out.byteLength
          if (inputEnd !== null) {
            this._shared.offsetMap.push({ outEnd: this._outputPosition, inputEnd, audioCc: this._shared.audioCc.cc })
          }
          this.onDataArrival?.(out.buffer, start, out.byteLength)
          return isCurrent()
        }

        const appendAudioChunks = (chunks) => {
          if (!transcoder || chunks.length === 0) return new Uint8Array(0)
          const packetBuffers = []
          let total = 0
          for (const chunk of chunks) {
            if (!freshStart && chunk.index < transcoder.delayFrames) continue
            const baseTicks = transcoder.chunkPts(chunk.index)
            if (baseTicks < 0) continue
            const frameTicks = (1024 * 90000) / transcoder.sampleRate
            let adtsIndex = 0
            for (const adts of splitAdtsFrames(chunk.data)) {
              const ptsTicks = Math.round(baseTicks + adtsIndex * frameTicks)
              adtsIndex += 1
              const packets = buildAudioPesPackets(audioPid, this._shared.audioCc, adts, ptsTicks)
              packetBuffers.push(packets)
              total += packets.length
            }
          }
          if (total === 0) return new Uint8Array(0)
          const merged = new Uint8Array(total)
          let offset = 0
          for (const packets of packetBuffers) {
            merged.set(packets, offset)
            offset += packets.length
          }
          return merged
        }

        const processAudioFrames = async (frames) => {
          for (const frame of frames) {
            if (frame.pts === null || frame.pts === undefined) continue
            if (freshStart && frame.pts < firstVideoPts - 2880) continue
            const response = await worker.decode(frame.data, frame.pts)
            if (!isCurrent()) return
            const audio = response.audio
            if (!audio) continue
            if (!transcoder) {
              transcoder = await AacTranscoder.create(audio.sampleRate)
              transcoder.setBasePts(frame.pts)
              if (!isCurrent()) {
                transcoder.close()
                transcoder = null
                return
              }
            }
            transcoder.pushAudio(audio)
          }
        }

        const processChunk = async (chunk, chunkEnd) => {
          parser.push(chunk)
          const frames = pendingAudioFrames.splice(0)
          const videoPackets = []
          for (let i = 0; i + TS_PACKET_SIZE <= chunk.length; i += TS_PACKET_SIZE) {
            if (chunk[i] !== 0x47) continue
            const pid = ((chunk[i + 1] & 0x1f) << 8) | chunk[i + 2]
            if (pid === videoPid) {
              videoPackets.push(chunk.slice(i, i + TS_PACKET_SIZE))
            }
          }
          await processAudioFrames(frames)
          if (!isCurrent()) return
          pendingVideo.push(...videoPackets)
          const newChunks = transcoder ? transcoder.takeReadyChunks() : []
          const audioPackets = appendAudioChunks(newChunks)
          // Limit queued video when the declared audio PID is silent.
          const canEmit = firstOutputEmitted || audioPackets.length > 0
            || pendingVideo.length * TS_PACKET_SIZE >= READ_CHUNK_SIZE
          if (canEmit) {
            const videoToEmit = pendingVideo
            pendingVideo = []
            const isFirst = !firstOutputEmitted
            if (!emitOutput(videoToEmit, audioPackets, chunkEnd, isFirst)) return
          }
        }

        while (readPosition < file.size) {
          if (!isCurrent()) return
          const nextEnd = Math.min(file.size, readPosition + READ_CHUNK_SIZE)
          const buffer = await file.slice(readPosition, nextEnd).arrayBuffer()
          if (!isCurrent()) return
          const chunk = new Uint8Array(buffer)
          const alignedLength = Math.floor(chunk.length / TS_PACKET_SIZE) * TS_PACKET_SIZE
          if (alignedLength > 0) {
            await processChunk(chunk.subarray(0, alignedLength), readPosition + alignedLength)
            readPosition += alignedLength
          } else {
            break
          }
          await sleep(2)
        }
        if (!isCurrent()) return

        parser.flush()
        await processAudioFrames(pendingAudioFrames)
        if (!isCurrent()) return
        if (transcoder) {
          await transcoder.flush()
          if (!isCurrent()) return
          const finalChunks = transcoder.takeReadyChunks()
          const audioPackets = appendAudioChunks(finalChunks)
          const isFirst = !firstOutputEmitted
          emitOutput(pendingVideo, audioPackets, readPosition, isFirst)
          pendingVideo = []
        } else if (pendingVideo.length > 0) {
          const isFirst = !firstOutputEmitted
          emitOutput(pendingVideo, new Uint8Array(0), readPosition, isFirst)
        }
        if (isCurrent()) {
          this._status = LoaderStatus.kComplete
          this.onComplete?.(outputStart, this._outputPosition - 1)
        }
      } catch (error) {
        if (isCurrent()) {
          this._status = LoaderStatus.kError
          this.onError?.(LoaderErrors.EXCEPTION, {
            code: -1,
            msg: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        if (this._activeCleanup === cleanup) {
          this._activeCleanup = null
          cleanup()
        }
      }
    }
  }
}
