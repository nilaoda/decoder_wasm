import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

import { createAvsPlusDecoder } from '../src/avs-plus-decoder.js'
import { splitAvsFrames } from '../src/avs-frames.js'
import { avsFixture } from './fixtures-dir.mjs'
import { wasmArtifact } from './wasm-artifact.mjs'

const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function benchmarkNative(esPath) {
  const times = []
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    const result = spawnSync(
      FFMPEG,
      ['-hide_banner', '-v', 'quiet', '-threads', '1', '-f', 'cavsvideo', '-i', esPath, '-f', 'null', '-'],
      { stdio: 'ignore' },
    )
    if (result.status !== 0) {
      return null
    }
    times.push(performance.now() - started)
  }
  return median(times)
}

const rows = []
for (const spec of [
  { name: 'avsplus_576', variable: 'AVS_PLUS_P_ES', width: 720, height: 576, fps: 25 },
  { name: 'avsplus_1080', variable: 'AVS_PLUS_1080_ES', width: 1920, height: 1080, fps: 25 },
]) {
  const esPath = avsFixture(spec.variable, `${spec.name}.es`)
  if (!fs.existsSync(esPath)) {
    continue
  }
  const frames = splitAvsFrames(fs.readFileSync(esPath))
  const decoder = await createAvsPlusDecoder()

  // Warm up on a short prefix.
  for (let i = 0; i < Math.min(10, frames.length); i++) {
    decoder.send(frames[i], i * 3600)
  }
  decoder.close()

  const runs = []
  for (let run = 0; run < 3; run++) {
    const current = await createAvsPlusDecoder()
    const started = performance.now()
    let outputFrames = 0
    for (let i = 0; i < frames.length; i++) {
      outputFrames += current.send(frames[i], i * 3600).length
    }
    outputFrames += current.flush().length
    const ms = performance.now() - started
    current.close()
    runs.push({ ms, outputFrames })
  }
  const ms = median(runs.map((run) => run.ms))
  const outputFrames = runs[0].outputFrames
  const wasmFps = outputFrames / (ms / 1000)
  const nativeMs = benchmarkNative(esPath)
  rows.push({
    input: `${spec.width}x${spec.height}`,
    frames: outputFrames,
    'WASM ms': ms.toFixed(1),
    'WASM fps': wasmFps.toFixed(1),
    'x realtime25': (wasmFps / spec.fps).toFixed(2),
    'native ms': nativeMs === null ? 'n/a' : nativeMs.toFixed(1),
    'native fps': nativeMs === null ? 'n/a' : (outputFrames / (nativeMs / 1000)).toFixed(1),
  })
}

const avs = wasmArtifact('avs_plus')
const ac3 = wasmArtifact('ac3')
console.log(`AVS+ wasm: ${avs.rawBytes} bytes raw / ${avs.gzipBytes} bytes gzip; audio wasm: ${ac3.rawBytes} bytes raw / ${ac3.gzipBytes} bytes gzip`)
console.table(rows)
