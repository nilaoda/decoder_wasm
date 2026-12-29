import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

import { loadAc3Decoder } from '../src/ac3-decoder.js'
import { splitFrames } from '../src/audio-frames.js'
import { FIXTURES_DIR } from './fixtures-dir.mjs'
import { wasmArtifact } from './wasm-artifact.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg'

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function benchmarkNative(codec, filePath, audioSeconds) {
  const times = []
  for (let i = 0; i < 3; i++) {
    const started = performance.now()
    const result = spawnSync(
      FFMPEG,
      ['-hide_banner', '-v', 'quiet', '-f', codec, '-i', filePath, '-f', 'null', '-'],
      { stdio: 'ignore' },
    )
    if (result.status !== 0) {
      return null
    }
    times.push(performance.now() - started)
  }
  const ms = median(times)
  return {
    ms,
    xRealtime: audioSeconds / (ms / 1000),
  }
}

const loaded = await loadAc3Decoder()
const summary = {}

for (const codec of ['ac3', 'eac3']) {
  const fixturePath = path.join(FIXTURES_DIR, `${codec}-full.bin`)
  const raw = fs.readFileSync(fixturePath)
  const { frames } = splitFrames(raw, codec)
  if (frames.length === 0) {
    throw new Error(`No frames found in ${fixturePath}`)
  }

  const decoder = loaded.createDecoder()
  for (let i = 0; i < Math.min(256, frames.length); i++) {
    decoder.decode(frames[i].data)
  }

  // Decode the whole fixture several times and take the median wall time.
  const runs = []
  for (let run = 0; run < 5; run++) {
    const started = performance.now()
    let decodedFrames = 0
    let decodedSamples = 0
    for (const frame of frames) {
      const out = decoder.decode(frame.data)
      if (out) {
        decodedFrames += 1
        decodedSamples += out.samples
      }
    }
    const ms = performance.now() - started
    runs.push({ ms, decodedFrames, decodedSamples })
  }
  decoder.close()

  const steady = runs.slice(1)
  const ms = median(steady.map((run) => run.ms))
  const decodedFrames = steady[0].decodedFrames
  const audioSeconds = steady[0].decodedSamples / 48000
  const wasm = {
    frames: decodedFrames,
    audioSeconds,
    ms,
    xRealtime: audioSeconds / (ms / 1000),
    msPerFrame: ms / decodedFrames,
  }
  const native = benchmarkNative(codec, fixturePath, audioSeconds)
  summary[codec] = { wasm, native }
}

const artifact = wasmArtifact('ac3')
console.log(`WASM artifact: ${artifact.rawBytes} bytes raw / ${artifact.gzipBytes} bytes gzip + ${artifact.jsBytes} bytes JS`)
console.table(Object.fromEntries(Object.entries(summary).map(([codec, result]) => [codec, {
  'audio s': result.wasm.audioSeconds.toFixed(1),
  'frames': result.wasm.frames,
  'WASM ms': result.wasm.ms.toFixed(1),
  'WASM xRT': result.wasm.xRealtime.toFixed(1),
  'WASM µs/frame': (result.wasm.msPerFrame * 1000).toFixed(1),
  'native ms': result.native ? result.native.ms.toFixed(1) : 'n/a',
  'native xRT': result.native ? result.native.xRealtime.toFixed(1) : 'n/a',
}])))
