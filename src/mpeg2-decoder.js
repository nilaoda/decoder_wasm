import createMpeg2DecoderModule from '../dist/mpeg2_decoder.js'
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
  throw new TypeError('Frame data must be an ArrayBuffer or ArrayBufferView')
}

export async function loadMpeg2Decoder(moduleOptions = {}) {
  const module = await loadGzippedModule(
    createMpeg2DecoderModule,
    new URL('../dist/mpeg2_decoder.wasm.gz', import.meta.url),
    moduleOptions,
  )
  return {
    module,
    createDecoder() {
      return new Mpeg2Decoder(module)
    },
  }
}

export async function createMpeg2Decoder(moduleOptions = {}) {
  const loaded = await loadMpeg2Decoder(moduleOptions)
  return loaded.createDecoder()
}

export class Mpeg2Decoder {
  constructor(module) {
    this.module = module
    this.handle = module._mpeg2w_create()
    if (!this.handle) {
      throw new Error('Failed to create MPEG-2 decoder')
    }
    this.flushed = false
  }

  send(data, pts = 0) {
    this.#assertOpen()
    if (this.flushed) {
      throw new Error('Decoder was flushed; create a new decoder to start another stream')
    }
    const bytes = toUint8Array(data)
    if (bytes.byteLength === 0) {
      throw new RangeError('Frame data must not be empty; call flush() to drain')
    }

    const inputPtr = this.module._mpeg2w_input(this.handle, bytes.byteLength)
    if (!inputPtr) {
      throw new Error('Failed to allocate WASM input buffer')
    }
    this.module.HEAPU8.set(bytes, inputPtr)

    const ret = this.module._mpeg2w_send(this.handle, bytes.byteLength, pts)
    if (ret < 0) {
      throw this.#decodeError('Send failed', ret)
    }
    return this.#drainFrames()
  }

  flush() {
    this.#assertOpen()
    if (this.flushed) {
      return []
    }
    this.flushed = true
    const ret = this.module._mpeg2w_send(this.handle, 0, 0)
    if (ret < 0) {
      throw this.#decodeError('Flush failed', ret)
    }
    return this.#drainFrames()
  }

  close() {
    if (this.handle) {
      this.module._mpeg2w_destroy(this.handle)
      this.handle = 0
    }
  }

  #drainFrames() {
    const frames = []
    for (;;) {
      const ret = this.module._mpeg2w_receive(this.handle)
      if (ret === 0) {
        break
      }
      if (ret < 0) {
        throw this.#decodeError('Receive failed', ret)
      }
      const width = this.module._mpeg2w_width(this.handle)
      const height = this.module._mpeg2w_height(this.handle)
      const outputPtr = this.module._mpeg2w_output(this.handle)
      const view = new Uint8Array(this.module.HEAPU8.buffer, outputPtr, width * height * 3 / 2)
      frames.push({
        width,
        height,
        format: 'yuv420p',
        data: view.slice(),
        interlaced: Boolean(this.module._mpeg2w_interlaced(this.handle)),
        topFieldFirst: Boolean(this.module._mpeg2w_top_field_first(this.handle)),
        repeatPict: this.module._mpeg2w_repeat_pict(this.handle),
        pts: this.#framePts(this.module._mpeg2w_pts(this.handle)),
      })
    }
    return frames
  }

  #framePts(value) {
    return Number.isFinite(value) && value >= 0 ? value : null
  }

  #decodeError(prefix, code) {
    const message = this.module.UTF8ToString(this.module._mpeg2w_error_text(code))
    const error = new Error(`${prefix} (${code}): ${message}`)
    error.code = code
    return error
  }

  #assertOpen() {
    if (!this.handle) {
      throw new Error('Decoder handle is closed')
    }
  }
}
