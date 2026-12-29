import fs from 'node:fs'
import { parentPort, workerData } from 'node:worker_threads'

import { loadAc3Decoder } from '../src/ac3-decoder.js'
import { splitFrames } from '../src/audio-frames.js'

const raw = fs.readFileSync(workerData.fixturePath)
const { frames } = splitFrames(raw, workerData.codec)
const loaded = await loadAc3Decoder()
const decoder = loaded.createDecoder()

// Warm up code paths and WASM memory before the timed barrier.
for (let i = 0; i < Math.min(128, frames.length); i++) {
  decoder.decode(frames[i].data)
}

parentPort.postMessage({ type: 'ready' })

parentPort.on('message', (message) => {
  if (message.type !== 'start') {
    return
  }
  const started = performance.now()
  const startOffset = workerData.startOffset
  let decodedFrames = 0
  let samples = 0
  for (let i = 0; i < workerData.framesToDecode; i++) {
    const frame = frames[(startOffset + i) % frames.length]
    const out = decoder.decode(frame.data)
    if (out) {
      decodedFrames += 1
      samples += out.samples
    }
  }
  const elapsedMs = performance.now() - started
  decoder.close()
  parentPort.postMessage({
    type: 'done',
    elapsedMs,
    decodedFrames,
    samples,
  })
})
