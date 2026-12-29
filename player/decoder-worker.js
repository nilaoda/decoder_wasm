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

function ensureDecoder() {
  if (!decoder) {
    decoder = loaded.createDecoder()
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
  state = { kind: msg.kind, singleThread: loaded.singleThread }
  if (msg.kind === 'avs2') ensureDecoder()
  return { info: state }
}

function handleFrames(msg) {
  if (!state) throw new Error('Decoder worker is not initialized')
  const activeDecoder = ensureDecoder()
  const started = performance.now()
  const frames = msg.type === 'flush'
    ? activeDecoder.flush()
    : activeDecoder.decode(new Uint8Array(msg.data), msg.pts ?? 0)
  const heapBytes = loaded.module.HEAPU8.byteLength
  if (audioCodecs.includes(state.kind)) {
    const serialized = serializeAudioFrame(frames[0], frames[0]?.pts)
    return {
      heapBytes,
      audio: serialized?.audio ?? null,
      transfer: serialized?.transfer ?? [],
      decodeMs: performance.now() - started,
    }
  }
  const serialize = state.kind === 'avs2' ? serializeAvs2Frame : serializeYuv420Frame
  const result = collectFrames(frames, serialize)
  return { ...result, heapBytes, decodeMs: performance.now() - started }
}

function handleBenchmark(msg) {
  if (!state) throw new Error('Decoder worker is not initialized')
  closeDecoder()
  const activeDecoder = ensureDecoder()
  const items = msg.frames ?? []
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
    count(activeDecoder.decode(new Uint8Array(item.data), item.pts ?? 0))
  }
  count(activeDecoder.flush())
  const decodeMs = performance.now() - started
  if (state.kind === 'avs2') {
    loaded.module._avs2w_refresh?.()
  }
  const heapBytes = loaded.module.HEAPU8?.byteLength ?? 0
  return {
    result: {
      kind: state.kind,
      inputFrames: items.length,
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
