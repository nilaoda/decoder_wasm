import createAvsPlusDecoderModule from '../dist/avs_plus_decoder.js'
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

export async function loadAvsPlusDecoder(moduleOptions = {}) {
  const module = await loadGzippedModule(
    createAvsPlusDecoderModule,
    new URL('../dist/avs_plus_decoder.wasm.gz', import.meta.url),
    moduleOptions,
  )
  return {
    module,
    createDecoder() {
      return new AvsPlusDecoder(module)
    },
  }
}

export async function createAvsPlusDecoder(moduleOptions = {}) {
  const loaded = await loadAvsPlusDecoder(moduleOptions)
  return loaded.createDecoder()
}

export class AvsPlusDecoder {
  constructor(module) {
    this.module = module
    this.handle = module._avsw_create()
    if (!this.handle) {
      throw new Error('Failed to create AVS+ decoder')
    }
    this.flushed = false
  }

  /**
   * Feed one ES access unit (from splitAvsFrames) and return any decoded
   * frames produced so far. Video decoding may delay output by one or more
   * frames because of B-frame reordering, so an empty array is normal.
   */
  send(data, pts = 0) {
    this.#assertOpen()
    if (this.flushed) {
      throw new Error('Decoder was flushed; create a new decoder to start another stream')
    }
    const bytes = toUint8Array(data)
    if (bytes.byteLength === 0) {
      throw new RangeError('Frame data must not be empty; call flush() to drain')
    }

    const inputPtr = this.module._avsw_input(this.handle, bytes.byteLength)
    if (!inputPtr) {
      throw new Error('Failed to allocate WASM input buffer')
    }
    this.module.HEAPU8.set(bytes, inputPtr)

    const ret = this.module._avsw_send(this.handle, bytes.byteLength, pts)
    if (ret < 0) {
      throw this.#decodeError('Send failed', ret)
    }
    return this.#drainFrames()
  }

  /** Signal end of stream and return all remaining reordered frames. */
  flush() {
    this.#assertOpen()
    if (this.flushed) {
      return []
    }
    this.flushed = true
    const ret = this.module._avsw_send(this.handle, 0, 0)
    if (ret < 0) {
      throw this.#decodeError('Flush failed', ret)
    }
    return this.#drainFrames()
  }

  close() {
    if (this.handle) {
      this.module._avsw_destroy(this.handle)
      this.handle = 0
    }
  }

  #drainFrames() {
    const frames = []
    for (;;) {
      const ret = this.module._avsw_receive(this.handle)
      if (ret === 0) {
        break
      }
      if (ret < 0) {
        throw this.#decodeError('Receive failed', ret)
      }
      const width = this.module._avsw_width(this.handle)
      const height = this.module._avsw_height(this.handle)
      const outputPtr = this.module._avsw_output(this.handle)
      const view = new Uint8Array(this.module.HEAPU8.buffer, outputPtr, width * height * 3 / 2)
      // Copy out of WASM memory: multiple frames can be drained by one call,
      // and the decoder reuses its output buffer on the next receive.
      frames.push({
        width,
        height,
        format: 'yuv420p',
        data: view.slice(),
        interlaced: Boolean(this.module._avsw_interlaced(this.handle)),
        topFieldFirst: Boolean(this.module._avsw_top_field_first(this.handle)),
        repeatPict: this.module._avsw_repeat_pict(this.handle),
        pts: this.#framePts(this.module._avsw_pts(this.handle)),
      })
    }
    return frames
  }

  #framePts(value) {
    return Number.isFinite(value) && value >= 0 ? value : null
  }

  #decodeError(prefix, code) {
    const message = this.module.UTF8ToString(this.module._avsw_error_text(code))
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
