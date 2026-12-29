import { AudioDecoder } from './audio-decoder.js'
import createAc3DecoderModule from '../dist/ac3_decoder.js'
import { loadGzippedModule } from './wasm-loader.js'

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
export class Ac3Decoder extends AudioDecoder {
  constructor(module) {
    super(module, 'ac3')
  }
}
