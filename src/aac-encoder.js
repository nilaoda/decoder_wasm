import createAacEncoderModule from '../dist/aac_encoder.js'
import { loadGzippedModule } from './wasm-loader.js'

function toFloat32Array(data) {
  if (data instanceof Float32Array) {
    return data
  }
  if (ArrayBuffer.isView(data)) {
    return new Float32Array(data.buffer, data.byteOffset, data.byteLength / Float32Array.BYTES_PER_ELEMENT)
  }
  if (data instanceof ArrayBuffer) {
    return new Float32Array(data)
  }
  throw new TypeError('Planar PCM must be a Float32Array, ArrayBufferView or ArrayBuffer')
}

/**
 * Loads the WASM module. Call once per thread/worker, then create one or more
 * encoder handles from the returned factory.
 */
export async function loadAacEncoder(moduleOptions = {}) {
  const module = await loadGzippedModule(
    createAacEncoderModule,
    new URL('../dist/aac_encoder.wasm.gz', import.meta.url),
    moduleOptions,
  )
  return {
    module,
    createEncoder(options = {}) {
      return new AacEncoder(module, options)
    },
  }
}

export async function createAacEncoder({ moduleOptions = {}, ...encoderOptions } = {}) {
  const loaded = await loadAacEncoder(moduleOptions)
  return loaded.createEncoder(encoderOptions)
}

/**
 * FFmpeg native AAC-LC encoder producing complete ADTS frames.
 *
 * Input is planar float32 PCM in channel-major order. `encode()` accepts up
 * to `frameSize` samples per channel and returns an array of zero or more
 * Uint8Array ADTS frames. `flush()` pads and drains the final frame(s).
 */
export class AacEncoder {
  constructor(module, { sampleRate = 48000, channels = 2, bitrate = 192000 } = {}) {
    if (!Number.isInteger(channels) || channels < 1 || channels > 2) {
      throw new RangeError('AAC encoder supports 1 or 2 channels')
    }
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new RangeError('Invalid AAC sample rate')
    }
    this.module = module
    this.sampleRate = sampleRate
    this.channels = channels
    this.bitrate = bitrate
    this.handle = module._aacw_create(sampleRate, channels, bitrate)
    if (!this.handle) {
      throw new Error(`Failed to create AAC encoder (${sampleRate} Hz, ${channels} ch)`)
    }
    this.frameSize = module._aacw_frame_size(this.handle)
    this.closed = false
    this.flushed = false
  }

  /**
   * Encode one block of planar float32 PCM (channel-major, `channels * samples`
   * floats). Returns complete 7-byte-header ADTS frames produced so far.
   */
  encode(pcm, samples) {
    this.#assertOpen()
    if (this.flushed) {
      throw new Error('AAC encoder has already been flushed')
    }
    const planar = toFloat32Array(pcm)
    const count = samples === undefined
      ? Math.floor(planar.length / this.channels)
      : samples
    if (!Number.isInteger(count) || count <= 0 || count > this.frameSize) {
      throw new RangeError(`AAC frame must contain 1..${this.frameSize} samples per channel`)
    }
    if (planar.length < count * this.channels) {
      throw new RangeError('Planar PCM buffer is shorter than requested sample count')
    }

    const mod = this.module
    const inputPtr = mod._aacw_input(this.handle, count)
    if (!inputPtr) {
      throw new Error('Failed to allocate AAC encoder input buffer')
    }
    const input = new Float32Array(mod.HEAPF32.buffer, inputPtr, count * this.channels)
    input.set(planar.subarray(0, count * this.channels))

    const ret = mod._aacw_encode(this.handle, count)
    if (ret < 0) {
      throw this.#error('AAC encode', ret)
    }
    return this.#drain()
  }

  /** Pad the last partial block and return remaining ADTS frames. */
  flush() {
    this.#assertOpen()
    if (this.flushed) {
      return []
    }
    this.flushed = true
    const ret = this.module._aacw_flush(this.handle)
    if (ret < 0) {
      throw this.#error('AAC flush', ret)
    }
    return this.#drain()
  }

  close() {
    if (this.handle) {
      this.module._aacw_destroy(this.handle)
      this.handle = 0
    }
    this.closed = true
  }

  #drain() {
    const mod = this.module
    const frames = []
    for (;;) {
      const ret = mod._aacw_receive(this.handle)
      if (ret === 0) {
        break
      }
      if (ret < 0) {
        throw this.#error('AAC receive', ret)
      }
      const size = mod._aacw_output_size(this.handle)
      const ptr = mod._aacw_output(this.handle)
      if (size <= 0 || !ptr) {
        continue
      }
      frames.push(new Uint8Array(mod.HEAPU8.buffer, ptr, size).slice())
    }
    return frames
  }

  #error(action, code) {
    const text = this.module.UTF8ToString(this.module._aacw_error_text(code))
    const error = new Error(`${action} failed (${code}): ${text}`)
    error.code = code
    return error
  }

  #assertOpen() {
    if (this.closed || !this.handle) {
      throw new Error('AAC encoder is closed')
    }
  }
}
