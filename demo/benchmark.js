// Pure decoder benchmarks driven from the demo page. File I/O and TS
// demultiplexing happen on the main thread; timing is measured inside the
// decoder Worker around the WASM decode calls only (module load/excluded).

import { DecoderWorkerClient } from '../player/decoder-client.js'
import {
  TsStreamParser,
  estimateFrameDurationTicks,
} from '../player/ts-utils.js'

const READ_CHUNK_SIZE = 1024 * 1024
const PROGRESS_BYTE_STEP = 8 * 1024 * 1024

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function extractFrames({
  file,
  parserOptions,
  onFrame,
  maxFrames,
  onProgress,
}) {
  const started = performance.now()
  let extracted = 0
  const wrapped = (frame) => {
    if (extracted >= maxFrames) {
      return
    }
    extracted += 1
    onFrame(frame)
  }
  const callbacks = {}
  if (parserOptions.videoPid !== null && parserOptions.videoPid !== undefined) {
    callbacks.onVideo = wrapped
  }
  if (parserOptions.audioPid !== null && parserOptions.audioPid !== undefined) {
    callbacks.onAudio = wrapped
  }
  const parser = new TsStreamParser({ ...parserOptions, ...callbacks })
  let position = 0
  let lastProgress = 0

  const reportProgress = () => {
    if (position - lastProgress >= PROGRESS_BYTE_STEP || extracted >= maxFrames) {
      lastProgress = position
      onProgress?.({ frames: extracted, bytesRead: position })
    }
  }

  while (position < file.size && extracted < maxFrames) {
    const end = Math.min(file.size, position + READ_CHUNK_SIZE)
    const buffer = await file.slice(position, end).arrayBuffer()
    position = end
    parser.push(new Uint8Array(buffer))
    reportProgress()
    await sleep(0)
  }
  if (extracted < maxFrames) {
    parser.flush()
  }
  return {
    extractMs: performance.now() - started,
    bytesRead: position,
    frames: extracted,
  }
}

export async function runVideoBenchmark({
  onLoading,
  file,
  videoTrack,
  codec,
  threads,
  maxFrames,
  singleThread = undefined,
  skipNonReferenceFrames = false,
  onProgress,
}) {
  const frames = []
  const ptsSamples = []
  const extraction = await extractFrames({
    file,
    parserOptions: {
      videoPid: videoTrack.pid,
      videoCodec: codec,
    },
    onFrame: (frame) => {
      frames.push(frame)
      if (Number.isFinite(frame.pts)) {
        ptsSamples.push(frame.pts)
      }
    },
    maxFrames,
    onProgress,
  })
  if (frames.length === 0) {
    throw new Error('未从该视频轨提取到可解码的访问单元')
  }

  const clientKind = codec === 'avs2' ? 'avs2' : codec === 'mpeg2' ? 'mpeg2' : codec === 'h264' ? 'h264' : 'avsplus'
  const autoSingleThread = typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated
  const effectiveSingle = codec === 'avs2' && (
    singleThread === undefined ? autoSingleThread : Boolean(singleThread)
  )
  const client = new DecoderWorkerClient(clientKind, {
    onLoading,
    threads,
    singleThread: effectiveSingle,
    skipNonReferenceFrames: codec === 'avs2' ? skipNonReferenceFrames : false,
  })
  let response
  try {
    await client.ready
    response = await client.benchmark(frames)
  } finally {
    client.close()
  }

  const result = response.result
  const fallbackTicks = codec === 'avs2' ? 1800 : 3600
  const frameTicks = estimateFrameDurationTicks(ptsSamples, fallbackTicks)
  const sourceFps = 90000 / frameTicks
  const fps = result.decodeMs > 0 ? result.outputFrames / (result.decodeMs / 1000) : 0
  const inputFps = codec === 'avs2' && skipNonReferenceFrames && result.decodeMs > 0 && result.outputFrames > 0
    ? 1000 * frames.length / result.decodeMs : null
  return {
    ...result,
    codec,
    threads,
    singleThread: effectiveSingle,
    skipNonReferenceFrames: codec === 'avs2' ? skipNonReferenceFrames : false,
    inputFrames: frames.length,
    sourceFps,
    fps,
    inputFps,
    realtimeMultiple: sourceFps > 0 ? (inputFps ?? fps) / sourceFps : 0,
    extractMs: extraction.extractMs,
    bytesRead: extraction.bytesRead,
  }
}

export async function runAudioBenchmark({
  onLoading,
  file,
  audioTrack,
  maxFrames,
  onProgress,
}) {
  const frames = []
  const extraction = await extractFrames({
    file,
    parserOptions: {
      audioPid: audioTrack.pid,
      audioCodec: audioTrack.codec,
    },
    onFrame: (frame) => frames.push(frame),
    maxFrames,
    onProgress,
  })
  if (frames.length === 0) {
    throw new Error('未从该音频轨提取到可解码的音频帧')
  }

  const client = new DecoderWorkerClient(audioTrack.codec, { onLoading })
  let response
  try {
    await client.ready
    response = await client.benchmark(frames)
  } finally {
    client.close()
  }

  const result = response.result
  const audioSeconds = result.sampleRate > 0
    ? result.decodedSamples / result.sampleRate
    : 0
  const realtimeMultiple = result.decodeMs > 0
    ? audioSeconds / (result.decodeMs / 1000)
    : 0
  return {
    ...result,
    codec: audioTrack.codec,
    inputFrames: frames.length,
    audioSeconds,
    realtimeMultiple,
    extractMs: extraction.extractMs,
    bytesRead: extraction.bytesRead,
  }
}
