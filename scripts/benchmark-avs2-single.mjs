import fs from 'node:fs'

import { loadAvs2SingleDecoder } from '../src/avs2-single-decoder.js'
import { splitAvs2Frames } from '../src/avs2-frames.js'
import { avsFixture } from './fixtures-dir.mjs'
import { wasmArtifact } from './wasm-artifact.mjs'

const FRAME_LIMIT = Number(process.env.AVS2_BENCH_FRAMES || 130)
const SKIP_NON_REFERENCE = process.env.AVS2_SKIP_NON_REF === '1'

const esPath = avsFixture('AVS2_ES', 'avs2_4k.es')
if (!fs.existsSync(esPath)) {
  console.error(`Set AVS2_ES or run npm run fixtures with AVS2_SAMPLE_TS.`)
  process.exit(1)
}
const frames = splitAvs2Frames(fs.readFileSync(esPath)).slice(0, FRAME_LIMIT)
const loaded = await loadAvs2SingleDecoder()
const decoder = loaded.createDecoder({ copyFrames: false, skipNonReferenceFrames: SKIP_NON_REFERENCE })

let outputFrames = 0
const started = performance.now()
const drain = () => {
  for (;;) {
    const frame = decoder.receive()
    if (!frame) break
    outputFrames += 1
    decoder.release()
  }
}
for (let i = 0; i < frames.length; i++) {
  decoder.send(frames[i], i * 1800)
  drain()
}
const decodeMs = performance.now() - started
const flushStarted = performance.now()
for (;;) {
  const frame = decoder.flush()
  if (!frame) break
  outputFrames += 1
  decoder.release()
}
const flushMs = performance.now() - flushStarted
loaded.module._avs2w_refresh?.()
const heapMb = loaded.module.HEAPU8.byteLength / 1048576
decoder.close()

const totalMs = decodeMs + flushMs
const fps = outputFrames / (totalMs / 1000)
const artifact = wasmArtifact('avs2_single')
console.log(`AVS2 single-thread artifact: ${artifact.rawBytes} bytes raw / ${artifact.gzipBytes} bytes gzip + ${artifact.jsBytes} bytes JS (SIMD, no pthreads${SKIP_NON_REFERENCE ? ', reference frames only' : ''})`)
console.table([{
  threads: 1,
  'input frames': frames.length,
  'output frames': outputFrames,
  'decode ms': decodeMs.toFixed(1),
  'flush ms': flushMs.toFixed(1),
  'fps': fps.toFixed(1),
  'x realtime50': (fps / 50).toFixed(2),
  'heap MB': heapMb.toFixed(0),
}])
