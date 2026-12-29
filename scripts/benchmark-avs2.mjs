import fs from 'node:fs'

import { loadAvs2Decoder } from '../src/avs2-decoder.js'
import { splitAvs2Frames } from '../src/avs2-frames.js'
import { avsFixture } from './fixtures-dir.mjs'
import { wasmArtifact } from './wasm-artifact.mjs'

const FRAME_LIMIT = Number(process.env.AVS2_BENCH_FRAMES || 130)
const THREAD_COUNTS = (process.env.AVS2_BENCH_THREADS || '1,2,4,6,8').split(',').map(Number)

const esPath = avsFixture('AVS2_ES', 'avs2_4k.es')
if (!fs.existsSync(esPath)) {
  console.error(`Set AVS2_ES or run npm run fixtures with AVS2_SAMPLE_TS.`)
  process.exit(1)
}
const frames = splitAvs2Frames(fs.readFileSync(esPath)).slice(0, FRAME_LIMIT)
const loaded = await loadAvs2Decoder()

const rows = []
for (const threads of THREAD_COUNTS) {
  const decoder = loaded.createDecoder({ threads, copyFrames: false })
  const started = performance.now()
  let outputFrames = 0
  const drainReceive = () => {
    for (;;) {
      const frame = decoder.receive()
      if (!frame) break
      outputFrames += 1
      decoder.release()
    }
  }
  for (let i = 0; i < frames.length; i++) {
    decoder.send(frames[i], i * 1800)
    drainReceive()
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
  loaded.module._avs2w_refresh()
  const heapMb = loaded.module.HEAPU8.byteLength / 1048576
  decoder.close()
  const totalMs = decodeMs + flushMs
  rows.push({
    threads,
    'input frames': frames.length,
    'output frames': outputFrames,
    'decode ms': decodeMs.toFixed(1),
    'flush ms': flushMs.toFixed(1),
    'fps': (outputFrames / (totalMs / 1000)).toFixed(1),
    'x realtime50': ((outputFrames / (totalMs / 1000)) / 50).toFixed(2),
    'heap MB': heapMb.toFixed(0),
  })
}

const artifact = wasmArtifact('avs2')
console.log(`AVS2 artifact: ${artifact.rawBytes} bytes raw / ${artifact.gzipBytes} bytes gzip + ${artifact.jsBytes} bytes JS (SIMD + pthreads)`)
console.table(rows)
