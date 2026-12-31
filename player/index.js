import { audioCodecs } from '../src/audio-frames.js'
import { openLiveTsSource, redactUrl, LiveSourceError } from './live-source.js'
import { openTsSource, TsSourceError } from './source.js'
import { TsProbe, TsStreamParser, readFirstPesTiming } from './ts-utils.js'
import { findSeekKeyframe, readTsDuration, resolveSeek } from './ts-seek.js'
import { autoAvs2Threads, WasmPlayer } from './wasm-player.js'
import { createVideoRenderer } from './yuv-renderer.js'

export { createDecoder, loadDecoder, DecoderError } from '../src/decoder.js'
export { createAudioRemuxer, isAacTranscodeSupported } from './audio-remuxer.js'
export { createRemuxAudioLoader } from './remux-loader.js'
export { createLiveTsLoader, createLiveRemuxAudioLoader } from './live-loader.js'
export { openLiveTsSource, redactUrl, LiveSourceError }
export { TsProbe, TsStreamParser, readFirstPesTiming, openTsSource, TsSourceError, findSeekKeyframe, readTsDuration, resolveSeek }
export { audioCodecs }

export class UnknownDurationError extends Error {
  constructor() {
    super('Unknown duration, use seekBytes()')
    this.name = 'UnknownDurationError'
    this.code = 'DURATION_UNKNOWN'
  }
}

export function createTsProbe() {
  return new TsProbe()
}

const videoKinds = { 'avs+': 'avsplus', avsplus: 'avsplus', avs2: 'avs2', mpeg2video: 'mpeg2', mpeg2: 'mpeg2', h264: 'h264' }

function selectTrack(tracks, pid) {
  if (pid === null) return null
  if (pid === undefined) return tracks[0] ?? null
  const track = tracks.find(t => t.pid === pid)
  if (!track) throw new RangeError(`PID ${pid} not found`)
  return track
}

// Pass a source to pull data on play(), or supply tracks and await each push().
export async function createWasmPlayer(options = {}) {
  const { canvas, signal, onWarning, onStateChange, onError } = options
  signal?.throwIfAborted()
  let source = null
  let controller = null
  let renderer = null
  let canvasLimit
  function setCanvasLimit(maxWidth) {
    if (maxWidth !== Infinity && !(Number.isSafeInteger(maxWidth) && maxWidth > 0)) {
      throw new RangeError('Expected a positive canvas width or Infinity')
    }
    canvasLimit = maxWidth
    renderer?.setCanvasLimit(maxWidth)
  }
  if (options.canvasLimit !== undefined) setCanvasLimit(options.canvasLimit)
  let destroyed = false
  let params = null
  let volume = 1
  let muted = false
  let position = 0
  let starting = null
  let generation = 0
  let pendingSeek = null
  const engine = new WasmPlayer({
    ...options,
    onState: onStateChange,
    onEnded: () => onStateChange?.({ status: 'ended' }),
    onError,
  })

  function stop() {
    generation++
    pendingSeek?.abort()
    pendingSeek = null
    engine.stop()
    controller?.abort()
    controller = null
    source?.close()
    source = null
    params = null
    starting = null
    position = 0
    renderer?.reset()
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    signal?.removeEventListener('abort', destroy)
    stop()
    renderer?.dispose()
    renderer = engine.renderer = null
  }

  async function configure(videoTrack, audioTrack, config, abort) {
    const videoCodec = videoKinds[videoTrack?.codec]
    if (videoTrack && !videoCodec) throw new RangeError(`Unsupported video codec: ${videoTrack.codec}`)
    if (audioTrack && !audioCodecs.includes(audioTrack.codec)) {
      onWarning?.({ code: 'unsupported-audio', track: audioTrack })
      audioTrack = null
    }
    if (!videoTrack && !audioTrack) throw new Error('No supported tracks selected')
    if (renderer?.error) {
      renderer.dispose()
      renderer = engine.renderer = null
    }
    if (videoTrack && !renderer) {
      if (!canvas) throw new TypeError('Video playback requires a canvas')
      const next = await createVideoRenderer(canvas, {
        backend: options.renderBackend, signal: abort, onWarning,
      })
      if (abort?.aborted || destroyed) {
        next.dispose()
        throw new DOMException('Source changed', 'AbortError')
      }
      renderer = next
      engine.renderer = renderer
      if (canvasLimit !== undefined) renderer.setCanvasLimit(canvasLimit)
    }
    const threads = config.threads === 'auto' || config.threads == null
      ? autoAvs2Threads() : config.threads
    if (!Number.isInteger(threads) || threads < 1 || threads > 8) throw new RangeError('Expected 1–8 threads')
    params = {
      videoTrack, videoCodec, audioTrack, threads: videoCodec === 'avs2' ? threads : 1,
      live: config.live ?? source?.live ?? false,
      liveConfig: config.liveConfig,
      skipNonReferenceFrames: config.skipNonReferenceFrames,
      avs2SingleThread: config.singleThread,
      audioOffsetMs: config.audioOffsetMs,
    }
  }

  async function open(input, settings = {}) {
    if (destroyed) throw new Error('Player destroyed')
    stop()
    const config = { ...options, ...settings }
    const current = generation
    controller = new AbortController()
    const abort = controller.signal
    if (settings.signal) {
      settings.signal.throwIfAborted()
      settings.signal.addEventListener('abort', stop, { once: true, signal: abort })
    }
    try {
      const fromSource = Boolean(input?.chunks && input?.probe)
      const liveUrl = config.live === true && !fromSource
        && (typeof input === 'string' || input instanceof URL)
      const next = fromSource
        ? input
        : liveUrl
          ? await openLiveTsSource(input, {
              headers: config.headers,
              signal: abort,
              maxProbeBytes: config.maxProbeBytes,
              reconnect: config.reconnect,
              onStatus: config.onLiveStatus,
            })
          : await openTsSource(input, { ...config, signal: abort })
      abort.throwIfAborted()
      source = next
      source.signal.throwIfAborted()
      source.signal.addEventListener('abort', () => {
        if (current === generation) stop()
      }, { once: true })
      const info = await source.probe()
      abort.throwIfAborted()
      const video = config.videoTrack ?? selectTrack(info.video, config.videoPid)
      const availableAudio = info.audio.filter(track =>
        video?.programNumber == null || track.programNumber === video.programNumber)
      const audio = config.audioTrack ?? (config.audioPid === undefined
        ? availableAudio.find(track => audioCodecs.includes(track.codec)) ?? availableAudio[0]
        : selectTrack(info.audio, config.audioPid))
      await configure(video, audio, config, abort)
      abort.throwIfAborted()
      return info
    } catch (error) {
      if (current === generation) stop()
      throw error
    }
  }

  async function start(input) {
    const current = generation
    const task = engine.start({ ...params, ...input })
    starting = task
    try {
      await task
    } catch (error) {
      // Startup can fail before the engine takes ownership of the stream reader.
      if (generation === current && source && !source.file) stop()
      throw error
    } finally {
      if (starting === task) starting = null
    }
  }

  async function play() {
    if (destroyed || !params) throw new Error('Open a source or supply tracks first')
    if (engine.active) {
      engine.setPaused(false)
      if (starting) await starting
      return
    }
    position = 0
    await start({ source })
  }

  async function seek(value, byByte = false) {
    const file = source?.file
    if (!file || !params || params.live) throw new Error('Source does not support seeking')
    if (!Number.isFinite(value) || value < 0) throw new RangeError('Invalid position')
    pendingSeek?.abort()
    const request = new AbortController()
    pendingSeek = request
    const { signal } = request
    const { videoTrack } = params
    try {
      const timing = videoTrack ? await readFirstPesTiming(file, videoTrack.pid, { signal }) : null
      const { duration } = await readTsDuration(file, videoTrack?.pid, { signal })
      signal.throwIfAborted()
      if (!byByte && !duration) throw new UnknownDurationError()
      const seconds = byByte ? Math.min(1, value / file.size) * (duration ?? 0) : Math.min(value, duration)
      const result = await resolveSeek(file, videoTrack, seconds, duration, timing?.pts, {
        signal, offset: byByte ? value : undefined,
      })
      signal.throwIfAborted()
      const paused = engine.active?.paused ?? false
      position = byByte ? result.keyframeTime : seconds
      renderer?.reset({ keepPicture: true })
      await start({ file: result.playbackFile, seekTargetPts: byByte ? null : result.targetPts, paused })
    } catch (error) {
      // Superseded scrubs must not interrupt the new session.
      if (!signal.aborted) throw error
    } finally {
      if (pendingSeek === request) pendingSeek = null
    }
  }

  signal?.addEventListener('abort', destroy, { once: true })
  try {
    if (options.source) await open(options.source)
    else if (options.videoTrack || options.audioTrack) {
      await configure(options.videoTrack, options.audioTrack, options, signal)
    }
  } catch (error) {
    destroy()
    throw error
  }
  return {
    open, play, stop, destroy, seek, setCanvasLimit,
    seekBytes: offset => seek(offset, true),
    pause: () => engine.setPaused(true),
    setDeinterlace: mode => engine.setDeinterlace(mode),
    setSmoothing: mode => engine.setSmoothing(mode),
    setAudioOffsetMs: ms => engine.setAudioOffsetMs(ms),
    get currentTime() { return position + engine.currentTime },
    setMuted(value) {
      muted = Boolean(value)
      engine.setVolume(muted ? 0 : volume)
    },
    setVolume(value) {
      if (!Number.isFinite(value)) throw new RangeError('Invalid volume')
      volume = Math.min(1, Math.max(0, value))
      engine.setVolume(muted ? 0 : volume)
    },
    async push(chunk) {
      if (source) throw new Error('Cannot push data while reading a source')
      const current = generation
      if (starting) await starting
      else if (!engine.active) await play()
      if (generation !== current) throw new DOMException('Source changed', 'AbortError')
      await engine.push(chunk)
    },
    async flush() {
      if (source) throw new Error('Source playback flushes automatically')
      engine.flush()
    },
    async reset() {
      if (starting) await starting
      if (source || !params) throw new Error('Use open() to replace a source')
      engine.stop()
      renderer?.reset({ keepPicture: true })
      await play()
    },
  }
}

export const createPlayer = createWasmPlayer
