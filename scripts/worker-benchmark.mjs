import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

import { FIXTURES_DIR } from './fixtures-dir.mjs'
import { splitFrames } from '../src/audio-frames.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const WORKER_URL = new URL('./decode-worker.mjs', import.meta.url)
const WORKER_COUNTS = [1, 2, 4, 6, 8].filter((count) => count <= 10)
// Total frames decoded per measurement (~15 minutes of audio at 31.25 fps).
const TOTAL_FRAMES = 28000

function runPool(workerCount, fixturePath, codec, framesToDecodePerWorker) {
  return new Promise((resolve, reject) => {
    const workers = []
    const results = []
    let readyCount = 0
    let doneCount = 0
    let startedAt = 0
    let lastDoneAt = 0
    const spawnStarted = performance.now()

    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(WORKER_URL, {
        workerData: {
          fixturePath,
          codec,
          framesToDecode: framesToDecodePerWorker,
          startOffset: (i * 977) % 4096,
        },
      })
      workers.push(worker)
      worker.on('error', reject)
      worker.on('message', (message) => {
        if (message.type === 'ready') {
          readyCount += 1
          if (readyCount === workerCount) {
            startedAt = performance.now()
            for (const target of workers) {
              target.postMessage({ type: 'start' })
            }
          }
          return
        }
        if (message.type === 'done') {
          results.push(message)
          doneCount += 1
          lastDoneAt = performance.now()
          if (doneCount === workerCount) {
            const coldStartMs = startedAt - spawnStarted
            const elapsedMs = lastDoneAt - startedAt
            for (const target of workers) {
              target.terminate()
            }
            resolve({ elapsedMs, coldStartMs, results })
          }
        }
      })
    }
  })
}

const rows = []
for (const codec of ['ac3', 'eac3']) {
  const fixturePath = path.join(FIXTURES_DIR, `${codec}-full.bin`)
  const raw = fs.readFileSync(fixturePath)
  const { frames } = splitFrames(raw, codec)
  let baseline = null

  for (const workerCount of WORKER_COUNTS) {
    const framesPerWorker = Math.ceil(TOTAL_FRAMES / workerCount)
    const trials = []
    for (let trial = 0; trial < 3; trial++) {
      const result = await runPool(workerCount, fixturePath, codec, framesPerWorker)
      const decodedFrames = result.results.reduce((sum, item) => sum + item.decodedFrames, 0)
      const samples = result.results.reduce((sum, item) => sum + item.samples, 0)
      const audioSeconds = samples / 48000
      trials.push({
        elapsedMs: result.elapsedMs,
        coldStartMs: result.coldStartMs,
        decodedFrames,
        audioSeconds,
        xRealtime: audioSeconds / (result.elapsedMs / 1000),
      })
    }
    trials.sort((a, b) => a.elapsedMs - b.elapsedMs)
    const best = trials[Math.floor(trials.length / 2)]
    if (workerCount === 1) {
      baseline = best.xRealtime
    }
    rows.push({
      codec,
      workers: workerCount,
      'frames': best.decodedFrames,
      'audio s': best.audioSeconds.toFixed(1),
      'wall ms': best.elapsedMs.toFixed(1),
      'xRT': best.xRealtime.toFixed(1),
      'speedup': (best.xRealtime / baseline).toFixed(2),
      'worker cold ms': best.coldStartMs.toFixed(0),
      'frames/source': frames.length,
    })
  }
}

console.table(rows)
