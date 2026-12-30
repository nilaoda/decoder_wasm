import { audioCodecs } from '../src/audio-frames.js'
// One dedicated worker per selected elementary stream.
import { loadDecoder } from '../src/decoder.js'

let loaded = null
let decoder = null
let state = null
let chain = Promise.resolve()

function closeDecoder() {
  if (decoder) {
    decoder.close()
    decoder = null
  }
}

// Buffers change ownership on postMessage. Only reuse planes returned by the
// renderer, and cap idle storage even when a stream changes resolution.
const freePlanes = []
const MAX_FREE_PLANES = 18
let copyMs = 0

function recycle(buffers) {
  for (const buffer of buffers) {
    if (freePlanes.length === MAX_FREE_PLANES) freePlanes.shift()
    freePlanes.push(buffer)
  }
}

function copyPicture(frame) {
  const started = performance.now()
  for (const plane of frame.planes) {
    const source = plane.data
    const index = freePlanes.findIndex(buffer => buffer.byteLength === source.byteLength)
    const data = index < 0
      ? new Uint8Array(source.byteLength)
      : new Uint8Array(freePlanes.splice(index, 1)[0])
    // WebGL uses UNPACK_ROW_LENGTH, so keep davs2's stride and copy once.
    data.set(source)
    plane.data = data
  }
  copyMs += performance.now() - started
  return frame
}

function ensureDecoder() {
  if (!decoder) {
    decoder = loaded.createDecoder({
      threads: state.threads,
      copyAvs2Frame: state.pooled ? copyPicture : undefined,
    })
  }
  return decoder
}

function serializeAudioFrame(out, pts) {
  if (!out) {
    return null
  }
  const pcm = out.pcm
  return {
    audio: {
      sampleRate: out.sampleRate,
      channels: out.channels,
      samples: out.samples,
      pts,
      buffer: pcm.buffer,
    },
    transfer: [pcm.buffer],
  }
}

function serializeYuv420Frame(frame) {
  const width = frame.width
  const height = frame.height
  const chromaWidth = Math.floor(width / 2)
  const chromaHeight = Math.floor(height / 2)
  const lumaSize = width * height
  const chromaSize = chromaWidth * chromaHeight
  const source = frame.data
  const splitPlane = (start, length, planeWidth, planeHeight) => {
    const copy = source.slice(start, start + length)
    return {
      buffer: copy.buffer,
      width: planeWidth,
      height: planeHeight,
      stride: planeWidth,
    }
  }
  const planes = [
    splitPlane(0, lumaSize, width, height),
    splitPlane(lumaSize, chromaSize, chromaWidth, chromaHeight),
    splitPlane(lumaSize + chromaSize, chromaSize, chromaWidth, chromaHeight),
  ]
  return {
    frame: {
      width,
      height,
      bitDepth: 8,
      bytesPerSample: 1,
      interlaced: Boolean(frame.interlaced),
      topFieldFirst: frame.topFieldFirst !== undefined ? Boolean(frame.topFieldFirst) : true,
      repeatPict: frame.repeatPict ?? 0,
      pts: Number.isFinite(frame.pts) && frame.pts >= 0 ? frame.pts : null,
      planes,
    },
    transfer: planes.map((plane) => plane.buffer),
  }
}

function serializeAvs2Frame(frame) {
  const planes = frame.planes.map((plane) => {
    const source = plane.data
    let buffer
    if (source.byteOffset === 0 && source.byteLength === source.buffer.byteLength) {
      buffer = source.buffer
    } else {
      buffer = source.slice().buffer
    }
    return {
      buffer,
      width: plane.width,
      height: plane.height,
      stride: plane.stride,
    }
  })
  return {
    frame: {
      width: frame.width,
      height: frame.height,
      bitDepth: frame.bitDepth,
      bytesPerSample: frame.bytesPerSample,
      pts: Number.isFinite(frame.pts) && frame.pts >= 0 ? frame.pts : null,
      colorSpace: frame.colorSpace ?? null,
      planes,
    },
    transfer: planes.map((plane) => plane.buffer),
  }
}

function collectFrames(rawFrames, serializer) {
  const frames = []
  const transfer = []
  for (const rawFrame of rawFrames) {
    const serialized = serializer(rawFrame)
    frames.push(serialized.frame)
    transfer.push(...serialized.transfer)
  }
  return { frames, transfer }
}

async function handleInit(msg) {
  closeDecoder()
  state = null
  loaded = await loadDecoder(msg.kind, msg.options)
  state = {
    kind: msg.kind,
    threads: msg.options?.threads,
    singleThread: loaded.singleThread,
    pooled: msg.kind === 'avs2' && !loaded.singleThread,
  }
  if (msg.kind === 'avs2') ensureDecoder()
  return { info: state }
}

// AVERROR_INVALIDDATA is recoverable for a single framed AC-3/E-AC-3 packet.
// Keep the decoder and its clock alive for the next sync frame.
const AVERROR_INVALIDDATA = -1094995529

function decodePacket(activeDecoder, item) {
  try {
    return activeDecoder.decode(new Uint8Array(item.data), item.pts ?? 0)
  } catch (error) {
    if (error.code !== AVERROR_INVALIDDATA || (state.kind !== 'ac3' && state.kind !== 'eac3')) {
      throw error
    }
    state.invalidAudio = error
    return []
  }
}

function decodeAvs2Start(activeDecoder, msg) {
  // davs2 buffers one access unit. Keep that packet until the first output
  // so a failed DPB allocation can be retried with a smaller worker pool.
  let frames
  try {
    frames = decodePacket(activeDecoder, msg)
  } catch (error) {
    if (error.code !== 'AVS2_DPB_ALLOC_FAILED' || !state.previousPacket) throw error
    closeDecoder()
    state.threads = 2
    const retry = ensureDecoder()
    decodePacket(retry, state.previousPacket)
    state.previousPacket = null
    return decodePacket(retry, msg)
  }
  state.hasOutput = frames.length > 0
  state.previousPacket = state.hasOutput ? null : { data: msg.data, pts: msg.pts }
  return frames
}

function handleFrames(msg) {
  if (!state) throw new Error('Decoder worker is not initialized')
  if (msg.recycled) recycle(msg.recycled)
  copyMs = 0
  const activeDecoder = ensureDecoder()
  const started = performance.now()
  state.invalidAudio = null
  let frames
  if (msg.type === 'flush') frames = activeDecoder.flush()
  else if (state.pooled && state.threads > 2 && !state.hasOutput) {
    frames = decodeAvs2Start(activeDecoder, msg)
  } else {
    frames = decodePacket(activeDecoder, msg)
  }
  const heapBytes = loaded.module.HEAPU8.byteLength
  if (audioCodecs.includes(state.kind)) {
    const serialized = serializeAudioFrame(frames[0], frames[0]?.pts)
    return {
      heapBytes,
      audio: serialized?.audio ?? null,
      invalidAudio: state.invalidAudio?.message,
      transfer: serialized?.transfer ?? [],
      decodeMs: performance.now() - started,
    }
  }
  const serialize = state.kind === 'avs2' ? serializeAvs2Frame : serializeYuv420Frame
  const result = collectFrames(frames, serialize)
  return {
    ...result, heapBytes, threads: state.threads,
    copyMs: state.pooled ? copyMs : null,
    decodeMs: performance.now() - started,
  }
}

function measureRawAvs2(items) {
  // Count pictures without copying the borrowed planes.
  const raw = loaded.createDecoder({
    copyAvs2Frame: frame => ({ pts: frame.pts }),
  })
  try {
    let frames = 0
    const started = performance.now()
    for (const item of items) {
      frames += raw.decode(new Uint8Array(item.data), item.pts ?? 0).length
    }
    frames += raw.flush().length
    const elapsed = performance.now() - started
    return elapsed > 0 ? 1000 * frames / elapsed : 0
  } finally {
    raw.close()
  }
}

function handleBenchmark(msg) {
  if (!state) throw new Error('Decoder worker is not initialized')
  closeDecoder()
  const activeDecoder = ensureDecoder()
  const items = msg.frames ?? []
  state.invalidAudio = null
  copyMs = 0
  let outputFrames = 0
  let decodedSamples = 0
  let sampleRate = 0
  let channels = 0
  let width = 0
  let height = 0
  let bitDepth = 0

  function count(frames) {
    for (const frame of frames) {
      outputFrames++
      if (state.pooled) recycle(frame.planes.map(plane => plane.data.buffer))
      if (frame.pcm) {
        decodedSamples += frame.samples
        sampleRate = frame.sampleRate
        channels = frame.channels
      } else if (!width) {
        width = frame.width
        height = frame.height
        bitDepth = frame.bitDepth ?? 8
      }
    }
  }

  const started = performance.now()
  for (const item of items) {
    count(decodePacket(activeDecoder, item))
  }
  count(activeDecoder.flush())
  if (!outputFrames && state.invalidAudio) throw state.invalidAudio
  const decodeMs = performance.now() - started
  let rawFps = null
  if (state.kind === 'avs2') {
    closeDecoder()
    rawFps = measureRawAvs2(items)
    loaded.module._avs2w_refresh?.()
  }
  const heapBytes = loaded.module.HEAPU8?.byteLength ?? 0
  return {
    result: {
      kind: state.kind,
      inputFrames: items.length,
      rawFps,
      copyMs: state.pooled ? copyMs : null,
      outputFrames,
      decodeMs,
      decodedSamples,
      sampleRate,
      channels,
      width,
      height,
      bitDepth,
      heapBytes,
      singleThread: Boolean(state.singleThread),
    },
  }
}

async function processMessage(msg) {
  try {
    let response
    if (msg.type === 'init') {
      response = await handleInit(msg)
    } else if (msg.type === 'decode' || msg.type === 'flush') {
      response = handleFrames(msg)
    } else if (msg.type === 'benchmark') {
      response = handleBenchmark(msg)
    } else if (msg.type === 'reset') {
      closeDecoder()
      state.previousPacket = null
      state.hasOutput = false
      response = {}
    } else if (msg.type === 'close') {
      closeDecoder()
      return
    } else {
      throw new Error(`Unknown worker message: ${msg.type}`)
    }
    const transfer = response.transfer ?? []
    delete response.transfer
    self.postMessage({ id: msg.id, ok: true, ...response }, transfer)
  } catch (error) {
    self.postMessage({
      id: msg.id,
      ok: false,
      code: error.code,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

self.onmessage = (event) => {
  chain = chain.then(() => processMessage(event.data))
}
