import { parseMpegAudioHeader } from './audio-frames.js'
import { loadGzippedModule } from './wasm-loader.js'

// Matches the decoder names in ac3w_create.
const kinds = { ac3: 0, eac3: 0, aac: 1, 'aac-latm': 2, mp1: 3, mp2: 4, mp3: 5 }

export async function loadAudioDecoder(codec, options) {
  const aac = codec === 'aac' || codec === 'aac-latm'
  const factory = aac ? await import('../dist/aac_decoder.js') : await import('../dist/mpeg_audio_decoder.js')
  const url = aac
    ? new URL('../dist/aac_decoder.wasm.gz', import.meta.url)
    : new URL('../dist/mpeg_audio_decoder.wasm.gz', import.meta.url)
  const module = await loadGzippedModule(factory.default, url, options)
  return { module, createDecoder: () => new AudioDecoder(module, codec) }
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
  throw new TypeError('Packet data must be an ArrayBuffer or ArrayBufferView')
}

export class AudioDecoder {
  constructor(module, codec) {
    this.module = module
    this.closed = false
    this.handle = codec === 'mpeg-audio' ? 0 : this.#create(codec)
  }

  #create(codec) {
    const handle = this.module._ac3w_create(kinds[codec])
    if (!handle) throw new Error(`Failed to create ${codec} decoder`)
    return handle
  }

  decode(data, pts = 0) {
    this.#assertOpen()
    const bytes = toUint8Array(data)
    if (bytes.byteLength === 0) {
      return null
    }

    if (!this.handle) {
      const header = parseMpegAudioHeader(bytes)
      if (!header) throw new Error('Invalid MPEG audio header')
      this.handle = this.#create('mp' + header.layer)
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
    if (!this.handle) return null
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
    this.closed = true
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
    if (this.closed) {
      throw new Error('Decoder handle is closed')
    }
  }
}
