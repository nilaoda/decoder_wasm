import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { splitMpeg2Frames } from '../src/mpeg2-frames.js'
import { loadMpeg2Decoder } from '../src/mpeg2-decoder.js'
import { FIXTURES_DIR } from './fixtures-dir.mjs'
import { wasmArtifact } from './wasm-artifact.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const fixturePath = path.join(FIXTURES_DIR, 'mpeg2.es')

if (!fs.existsSync(fixturePath)) {
  console.error(`Missing fixture ${fixturePath}; run npm run fixtures with MPEG2_SAMPLE_TS set.`)
  process.exit(1)
}

const frames = splitMpeg2Frames(fs.readFileSync(fixturePath))
if (frames.length === 0) {
  throw new Error(`No MPEG-2 frames found in ${fixturePath}`)
}

const loaded = await loadMpeg2Decoder()
const runs = []
let decodedFrames = 0
let width = 0
let height = 0
for (let run = 0; run < 3; run++) {
  const decoder = loaded.createDecoder()
  const started = performance.now()
  let runFrames = 0
  for (const frame of frames) {
    for (const out of decoder.send(frame, 0)) {
      runFrames += 1
      width = out.width
      height = out.height
    }
  }
  for (const out of decoder.flush()) {
    runFrames += 1
    width = out.width
    height = out.height
  }
  decoder.close()
  runs.push(performance.now() - started)
  decodedFrames = runFrames
}
const sorted = [...runs].sort((a, b) => a - b)
const ms = sorted[1]
const fps = decodedFrames / (ms / 1000)
const artifact = wasmArtifact('mpeg2')
console.log(`MPEG-2 artifact: ${artifact.rawBytes} bytes raw / ${artifact.gzipBytes} bytes gzip + ${artifact.jsBytes} bytes JS`)
console.table([
  {
    frames: decodedFrames,
    resolution: `${width}x${height}`,
    'WASM ms': ms.toFixed(1),
    'WASM fps': fps.toFixed(1),
    'x realtime25': (fps / 25).toFixed(2),
  },
])
