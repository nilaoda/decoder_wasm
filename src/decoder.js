import { audioCodecs } from './audio-frames.js'

// Uniform API for complete elementary-stream access units. Returned frames
// own their storage, including audio PCM and all three AVS2 planes.
export class DecoderError extends Error {
  constructor(codec, operation, cause) {
    super(`${codec} ${operation}: ${cause.message ?? cause}`, { cause })
    this.name = 'DecoderError'
    this.codec = codec
    this.operation = operation
    this.code = cause.code ?? operation
  }
}

async function loadModule(codec, moduleOptions, singleThread) {
  switch (codec) {
    case 'ac3':
    case 'eac3':
      return (await import('./ac3-decoder.js')).loadAc3Decoder(moduleOptions)
    case 'h264':
      return (await import('./h264-decoder.js')).loadH264Decoder(moduleOptions)
    case 'mpeg2':
    case 'mpeg2video':
      return (await import('./mpeg2-decoder.js')).loadMpeg2Decoder(moduleOptions)
    case 'avs+':
    case 'avsplus':
      return (await import('./avs-plus-decoder.js')).loadAvsPlusDecoder(moduleOptions)
    case 'avs2':
      if (singleThread) {
        return (await import('./avs2-single-decoder.js')).loadAvs2SingleDecoder(moduleOptions)
      }
      return (await import('./avs2-decoder.js')).loadAvs2Decoder(moduleOptions)
    default:
      if (audioCodecs.includes(codec)) {
        return (await import('./audio-decoder.js')).loadAudioDecoder(codec, moduleOptions)
      }
      throw new RangeError(`Unsupported codec: ${codec}`)
  }
}

function drainAvs2(decoder, flushing, copyFrame) {
  const frames = []
  for (;;) {
    const frame = flushing ? decoder.flush() : decoder.receive()
    if (!frame) return frames
    try {
      // Worker output must own its pixels before davs2 reuses the picture.
      frames.push(copyFrame ? copyFrame(frame) : frame)
    } finally {
      decoder.release()
    }
  }
}

function wrapDecoder(codec, decoder, copyFrame) {
  let closed = false
  let flushed = false

  function processFrame(data, pts, flushing) {
    const operation = flushing ? 'flush' : 'decode'
    try {
      if (closed) throw new Error('Decoder handle is closed')
      if (flushed) {
        if (flushing) return []
        throw new Error('Decoder has already been flushed')
      }
      if (audioCodecs.includes(codec)) {
        const frame = flushing ? decoder.flush() : decoder.decode(data, pts)
        return frame ? [{ ...frame, pts, pcm: frame.pcm.slice() }] : []
      }
      if (codec === 'avs2') {
        if (!flushing) decoder.send(data, pts)
        return drainAvs2(decoder, flushing, copyFrame)
      }
      return flushing ? decoder.flush() : decoder.send(data, pts)
    } catch (cause) {
      throw new DecoderError(codec, operation, cause)
    }
  }

  return {
    decode(data, pts = 0) {
      return processFrame(data, pts, false)
    },
    flush() {
      const frames = processFrame(null, null, true)
      flushed = true
      return frames
    },
    close() {
      if (closed) return
      decoder.close()
      closed = true
    },
  }
}

export async function loadDecoder(codec, { moduleOptions = {}, singleThread = false, ...options } = {}) {
  const useSingle = codec === 'avs2' && (
    singleThread || typeof SharedArrayBuffer === 'undefined' || globalThis.crossOriginIsolated === false
  )
  try {
    const loaded = await loadModule(codec, moduleOptions, useSingle)
    return {
      module: loaded.module,
      singleThread: useSingle,
      createDecoder({ copyAvs2Frame, threads = options.threads } = {}) {
        try {
          const decoder = loaded.createDecoder({ ...options, threads, copyFrames: !copyAvs2Frame })
          return wrapDecoder(codec, decoder, copyAvs2Frame)
        } catch (cause) {
          throw new DecoderError(codec, 'create', cause)
        }
      },
    }
  } catch (cause) {
    throw new DecoderError(codec, 'load', cause)
  }
}

export async function createDecoder(codec, options) {
  const loaded = await loadDecoder(codec, options)
  return loaded.createDecoder()
}
