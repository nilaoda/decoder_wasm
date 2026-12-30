import createAvs2SingleDecoderModule from '../dist/avs2_single_decoder.js'
import { dpbAllocationError } from './avs2-frames.js'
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

export async function loadAvs2SingleDecoder(moduleOptions = {}) {
  const module = await loadGzippedModule(
    createAvs2SingleDecoderModule,
    new URL('../dist/avs2_single_decoder.wasm.gz', import.meta.url),
    moduleOptions,
  )
  return {
    module,
    createDecoder(options = {}) {
      return new Avs2SingleDecoder(module, options)
    },
  }
}

export async function createAvs2SingleDecoder({ moduleOptions = {}, ...decoderOptions } = {}) {
  const loaded = await loadAvs2SingleDecoder(moduleOptions)
  return loaded.createDecoder(decoderOptions)
}

/**
 * AVS2 single-thread decoder backed by davs2 with WASM SIMD and no pthreads.
 *
 * This module does not require SharedArrayBuffer or cross-origin isolation and
 * is intended as the HTTP fallback when the multithread AVS2 module cannot be
 * used. `threads` is accepted for API compatibility but forced to 1.
 * `skipNonReferenceFrames` skips reconstruction of disposable pictures
 * after their reference-list changes have been applied.
 */
export class Avs2SingleDecoder {
  constructor(module, { threads = 1, copyFrames = false, skipNonReferenceFrames = false } = {}) {
    if (threads !== undefined && (!Number.isInteger(threads) || threads < 1)) {
      throw new RangeError('threads must be a positive integer')
    }
    this.module = module
    this.threads = 1
    this.copyFrames = copyFrames
    this.skipNonReferenceFrames = skipNonReferenceFrames
    // davs2 must parse every RPS even when it skips pixel reconstruction.
    const skipMode = skipNonReferenceFrames === 'auto' ? 2 : Number(Boolean(skipNonReferenceFrames))
    this.handle = module._avs2w_create(1, skipMode)
    if (!this.handle) {
      throw new Error('Failed to create AVS2 decoder')
    }
    this.hasFrame = false
    this.closed = false
  }

  /** Feed one access unit (from splitAvs2Frames). */
  send(data, pts = 0) {
    this.#assertReady()
    const bytes = toUint8Array(data)
    if (bytes.byteLength === 0) {
      throw new RangeError('Frame data must not be empty')
    }
    const inputPtr = this.module._avs2w_input(this.handle, bytes.byteLength)
    if (!inputPtr) {
      throw new Error('Failed to allocate WASM input buffer')
    }
    // Refresh the JS heap view if the module grew its linear memory between
    // calls before copying input.
    for (let attempt = 0; ; attempt++) {
      this.module._avs2w_refresh?.()
      try {
        this.module.HEAPU8.set(bytes, inputPtr)
        break
      } catch (error) {
        if (attempt >= 100) {
          throw error
        }
      }
    }
    const ret = this.module._avs2w_send(this.handle, bytes.byteLength, pts)
    if (ret === -3) throw dpbAllocationError()
    if (ret < 0) {
      throw new Error(`Failed to queue AVS2 frame (${ret})`)
    }
  }

  /** Return the next decoded frame, or null if none is ready yet. */
  receive() {
    this.#assertReady()
    if (this.hasFrame) {
      throw new Error('Release the previous frame before receiving another')
    }
    const ret = this.module._avs2w_receive(this.handle)
    if (ret === 0) {
      return null
    }
    if (ret < 0) {
      throw new Error(`AVS2 receive failed (${ret})`)
    }
    return this.#readFrame()
  }

  /** Drain one frame after end-of-stream; returns null when drained. */
  flush() {
    this.#assertReady()
    if (this.hasFrame) {
      throw new Error('Release the previous frame before flushing')
    }
    const ret = this.module._avs2w_flush(this.handle)
    if (ret === 0) {
      return null
    }
    if (ret === -3) throw dpbAllocationError()
    if (ret < 0) {
      throw new Error(`AVS2 flush failed (${ret})`)
    }
    return this.#readFrame()
  }

  /** Release the current output frame so the decoder can reuse its buffer. */
  release() {
    if (this.hasFrame) {
      this.module._avs2w_release(this.handle)
      this.hasFrame = false
    }
  }

  close() {
    if (this.handle) {
      this.module._avs2w_destroy(this.handle)
      this.handle = 0
    }
    this.hasFrame = false
    this.closed = true
  }

  #readFrame() {
    this.hasFrame = true
    const mod = this.module
    mod._avs2w_refresh?.()
    const width = mod._avs2w_width(this.handle)
    const height = mod._avs2w_height(this.handle)
    const bitDepth = mod._avs2w_bit_depth(this.handle)
    const bytesPerSample = mod._avs2w_bytes_per_sample(this.handle)
    const pts = mod._avs2w_pts(this.handle)
    const type = mod._avs2w_pic_type(this.handle)
    const colorSpace = {
      colourDescription: Boolean(mod._avs2w_colour_description(this.handle)),
      primaries: mod._avs2w_colour_primaries(this.handle),
      transfer: mod._avs2w_transfer_characteristics(this.handle),
      matrix: mod._avs2w_matrix_coefficients(this.handle),
      fullRange: Boolean(mod._avs2w_sample_range(this.handle)),
    }
    const planes = []
    for (let plane = 0; plane < 3; plane++) {
      const planeWidth = mod._avs2w_plane_width(this.handle, plane)
      const planeHeight = mod._avs2w_plane_height(this.handle, plane)
      const stride = mod._avs2w_stride(this.handle, plane)
      const ptr = mod._avs2w_plane(this.handle, plane)
      let data
      let rowStride
      if (this.copyFrames) {
        rowStride = planeWidth * bytesPerSample
        data = new Uint8Array(rowStride * planeHeight)
        for (let y = 0; y < planeHeight; y++) {
          const sourceStart = ptr + y * stride
          const sourceEnd = sourceStart + rowStride
          const source = mod.HEAPU8.subarray(sourceStart, sourceEnd)
          data.set(source, y * rowStride)
        }
      } else {
        rowStride = stride
        data = new Uint8Array(mod.HEAPU8.buffer, ptr, stride * planeHeight)
      }
      planes.push({ data, width: planeWidth, height: planeHeight, stride: rowStride })
    }
    return {
      width,
      height,
      bitDepth,
      bytesPerSample,
      pts,
      type,
      colorSpace,
      planes,
    }
  }

  #assertReady() {
    if (this.closed || !this.handle) {
      throw new Error('Decoder handle is closed')
    }
  }
}
