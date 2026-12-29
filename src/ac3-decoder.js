import createAc3DecoderModule from '../dist/ac3_decoder.js'
import { loadGzippedModule } from './wasm-loader.js'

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
  throw new TypeError('Packet data must be an ArrayBuffer or ArrayBufferView')
}

/**
 * Loads the WASM module. Call once per thread/worker, then create one or more
 * decoder handles from the returned factory.
 */
export async function loadAc3Decoder(moduleOptions = {}) {
  const module = await loadGzippedModule(
    createAc3DecoderModule,
    new URL('../dist/ac3_decoder.wasm.gz', import.meta.url),
    moduleOptions,
  )
  return {
    module,
    createDecoder() {
      return new Ac3Decoder(module)
    },
  }
}

export async function createDecoder(moduleOptions = {}) {
  const loaded = await loadAc3Decoder(moduleOptions)
  return loaded.createDecoder()
}

export { createDecoder as createAc3Decoder }

/**
 * Feed complete AC-3 or E-AC-3 ES frames (one access unit per decode call).
 * The same decoder handles both codecs; FFmpeg detects the bitstream ID.
 */
export class Ac3Decoder {
  constructor(module) {
    this.module = module
    this.handle = module._ac3w_create()
    if (!this.handle) {
      throw new Error('Failed to create AC-3/E-AC-3 decoder')
    }
  }

  decode(data, pts = 0) {
    this.#assertOpen()
    const bytes = toUint8Array(data)
    if (bytes.byteLength === 0) {
      return null
    }

    const inputPtr = this.module._ac3w_input(this.handle, bytes.byteLength)
    if (!inputPtr) {
      throw new Error('Failed to allocate WASM input buffer')
    }
    this.module.HEAPU8.set(bytes, inputPtr)

    const samples = this.module._ac3w_decode(this.handle, bytes.byteLength, pts)
    if (samples < 0) {
      const message = this.module.UTF8ToString(this.module._ac3w_error_text(samples))
      const error = new Error(`Decode failed (${samples}): ${message}`)
      error.code = samples
      throw error
    }
    return samples > 0 ? this.#readFrame(samples) : null
  }

  flush() {
    this.#assertOpen()
    const samples = this.module._ac3w_flush(this.handle)
    if (samples < 0) {
      const message = this.module.UTF8ToString(this.module._ac3w_error_text(samples))
      const error = new Error(`Flush failed (${samples}): ${message}`)
      error.code = samples
      throw error
    }
    return samples > 0 ? this.#readFrame(samples) : null
  }

  close() {
    if (this.handle) {
      this.module._ac3w_destroy(this.handle)
      this.handle = 0
    }
  }

  #readFrame(samples) {
    const channels = this.module._ac3w_channels(this.handle)
    const sampleRate = this.module._ac3w_sample_rate(this.handle)
    const outputPtr = this.module._ac3w_output(this.handle)
    // The returned view points into WASM memory and is invalidated by the next
    // decode call or memory growth. Copy it if it must outlive that call.
    const pcm = new Float32Array(
      this.module.HEAPF32.buffer,
      outputPtr,
      samples * channels,
    )
    return { sampleRate, channels, samples, pcm }
  }

  #assertOpen() {
    if (!this.handle) {
      throw new Error('Decoder handle is closed')
    }
  }
}
