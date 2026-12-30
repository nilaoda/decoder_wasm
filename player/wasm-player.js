// WASM playback engine: streams TS from a sequential or seekable source, extracts video/audio ES,
// decodes in Workers, renders YUV frames on canvas and plays PCM via
// WebAudio. The AudioContext clock drives both audio scheduling and video
// presentation timing.

import { createPlaybackAudio } from './playback-audio.js'
import { PresentationClock } from './presentation-clock.js'
import { LiveBuffer } from './live-buffer.js'
import { readChunks, waitForResult } from './source.js'
import { DecoderWorkerClient } from './decoder-client.js'
import { TsStreamParser, estimateFrameDurationTicks } from './ts-utils.js'

const TICKS_PER_SECOND = 90000
const READ_CHUNK_SIZE = 1024 * 1024
const MAX_DISPLAY_QUEUE = 4
const STATS_INTERVAL_MS = 300
const RATE_WINDOW_MS = 2000
const DROP_GRACE_TICKS = 0.020 * TICKS_PER_SECOND
const VIDEO_ES_QUEUE_LIMIT = 80
const AUDIO_ES_QUEUE_LIMIT = 300
const AUDIO_LOOKAHEAD_SECONDS = 0.7
const PRE_ROLL_SECONDS = 0.15
const FALLBACK_FRAME_TICKS = {
  avsplus: 3600, // 25 fps
  mpeg2: 3600, // 25 fps
  h264: 3600, // 25 fps
  avs2: 1800, // 50 fps
}

export function autoAvs2Threads() {
  const cores = navigator.hardwareConcurrency || 4
  if (cores <= 2) return cores
  if (cores <= 4) return 2
  if (cores < 8) return 4
  return cores < 12 ? 6 : 8
}

function videoDecoderKind(videoCodec) {
  if (videoCodec === 'avs2') return 'avs2'
  if (videoCodec === 'mpeg2') return 'mpeg2'
  if (videoCodec === 'h264') return 'h264'
  return 'avsplus'
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function normalizeDeinterlaceMode(mode) {
  if (mode === false || mode === 'off' || mode === 'disabled') {
    return 'off'
  }
  if (mode === 'force' || mode === 'always' || mode === 'on') {
    return 'force'
  }
  return 'auto'
}

export class WasmPlayer {
  constructor({
    renderer,
    getRenderer,
    onState,
    onStats,
    onEnded,
    onError,
    onMediaInfo,
    onLoading,
    onWarning,
    workerUrl,
    wasmBaseUrl,
    deinterlace = 'auto',
    smoothing = 'standard',
  }) {
    this.renderer = renderer
    this.getRenderer = getRenderer
    this.onState = onState
    this.onStats = onStats
    this.onEnded = onEnded
    this.onError = onError
    this.onMediaInfo = onMediaInfo
    this.onWarning = onWarning
    this.resources = { workerUrl, wasmBaseUrl, onLoading }
    this.deinterlaceMode = normalizeDeinterlaceMode(deinterlace)
    this.volume = 1
    this.active = null
    this.setSmoothing(smoothing)
  }

  get deinterlace() {
    return this.deinterlaceMode
  }

  get deinterlaceEnabled() {
    return this.deinterlaceMode !== 'off'
  }

  get currentTime() {
    const session = this.active
    if (!session || session.stopped || session.startCtxTime === null) {
      return 0
    }
    return Math.max(0, session.ctx.currentTime - session.startCtxTime)
  }

  /**
   * Select deinterlacing behavior:
   * - 'auto' (default): render 50 fields/s when the decoded frame is flagged interlaced
   * - 'off': render one full frame per decoded frame (no deinterlacing)
   * - 'force': render two deinterlaced fields per frame even without a flag
   */
  setDeinterlace(mode) {
    this.deinterlaceMode = normalizeDeinterlaceMode(mode)
    if (this.active && !this.active.stopped) {
      this.active.deinterlace = this.deinterlaceMode
    }
    return this.deinterlaceMode
  }

  setSmoothing(mode) {
    if (mode !== 'off' && mode !== 'standard') {
      throw new RangeError('Expected off or standard')
    }
    this.smoothing = mode
    this.active?.clock.reset()
    return mode
  }

  setVolume(volume) {
    this.volume = volume
    const current = this.active
    if (current) current.gain.gain.setTargetAtTime(volume, current.ctx.currentTime, 0.01)
  }

  async start({
    file,
    source,
    live = false,
    liveConfig = {},
    paused = false,
    videoTrack = null,
    videoCodec = null,
    audioTrack = null,
    threads = 4,
    deinterlace,
    audioOffsetMs = 0,
    seekTargetPts = null,
    avs2SingleThread = undefined,
    skipNonReferenceFrames = undefined,
  }) {
    this.stop()
    if (deinterlace !== undefined) {
      this.deinterlaceMode = normalizeDeinterlaceMode(deinterlace)
    }
    const hasVideo = Boolean(videoTrack && videoCodec)
    if (!hasVideo && !audioTrack) {
      throw new Error('没有可用于 WASM 播放的轨道')
    }

    const { ctx, gain, resumePromise, releaseAudioSession } = createPlaybackAudio(this.volume, Boolean(audioTrack))
    const session = {
      stopped: false,
      paused,
      finished: false,
      audioOnly: !hasVideo,
      hasVideo,
      ctx,
      gain,
      releaseAudioSession,
      file,
      source,
      controller: new AbortController(),
      generation: 0,
      scheduledSources: new Set(),
      videoCodec: hasVideo ? videoCodec : null,
      threads,
      audioCodec: audioTrack?.codec ?? null,
      deinterlace: this.deinterlaceMode,
      userOffsetSeconds: Number.isFinite(Number(audioOffsetMs)) ? Number(audioOffsetMs) / 1000 : 0,
      seekTargetPts: Number.isFinite(seekTargetPts) ? seekTargetPts : null,
      videoWorker: null,
      audioWorker: null,
      parser: null,
      videoEsQueue: [],
      audioEsQueue: [],
      displayQueue: [],
      clock: new PresentationClock(),
      decodedFrames: 0,
      decodedFrameIndex: 0,
      renderedFrames: 0,
      droppedFrames: 0,
      basePts: null,
      firstVideoTimestamp: null,
      lastVideoTimestamp: null,
      timelineStartPts: null,
      frameDurationTicks: FALLBACK_FRAME_TICKS[videoCodec] ?? 1800,
      ptsSamples: [],
      startCtxTime: null,
      scheduledAudioUntil: 0,
      audioFrames: 0,
      invalidAudio: null,
      audioSampleRate: 0,
      audioChannels: 0,
      readerDone: false,
      videoFlushed: !hasVideo,
      audioDone: !audioTrack,
      rafId: 0,
      lastFrame: null,
      mediaInfo: {},
      lastPresentation: null,
      bytesRead: 0,
      statsLastAt: 0,
      rateSamples: [],
      videoBytes: 0,
      audioBytes: 0,
      intervalFrames: 0,
      intervalCopyMs: 0,
      intervalRenderMs: 0,
      intervalRenders: 0,
      wakeVideo: null,
      unsubscribeSource: null,
    }
    this.active = session
    if (live) {
      try {
        session.live = new LiveBuffer(session, liveConfig, () => this.#resetTimeline(session))
      } catch (error) {
        this.stop()
        throw error
      }
    }
    this.onState?.({
      status: 'loading',
      videoCodec: session.videoCodec,
      audioCodec: session.audioCodec,
      threads: session.threads,
      singleThread: Boolean(session.singleThread),
    })

    try {
      await waitForResult(resumePromise, session.controller.signal)
      if (session.stopped) return
      if (hasVideo) {
        // Resume Web Audio in the click handler before waiting for GPU setup.
        if (this.getRenderer) {
          const renderer = await this.getRenderer(session.controller.signal)
          if (session.stopped) return
          this.renderer = renderer
        }
        const avs2 = videoCodec === 'avs2'
        const available = typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated
        const single = avs2 && (avs2SingleThread || threads === 1 || !available)
        const initVideo = async singleThread => {
          session.videoWorker = new DecoderWorkerClient(videoDecoderKind(videoCodec), {
            ...this.resources,
            pack420: avs2 && this.renderer?.backend === 'webgpu',
            threads: singleThread ? 1 : threads,
            singleThread,
            skipNonReferenceFrames: skipNonReferenceFrames ?? (singleThread ? 'auto' : false),
          })
          const ready = await session.videoWorker.ready
          session.singleThread = Boolean(ready.info.singleThread)
          session.pooled = Boolean(ready.info.pooled)
          if (session.singleThread) session.threads = 1
        }
        try {
          await initVideo(single)
        } catch (error) {
          if (session.stopped || !avs2 || single) throw error
          session.videoWorker?.close()
          this.onWarning?.({ code: 'thread-fallback', error })
          if (session.stopped) return
          await initVideo(true)
        }
        if (session.stopped) {
          session.videoWorker?.close()
          return
        }
      }
      if (audioTrack) {
        try {
          session.audioWorker = new DecoderWorkerClient(audioTrack.codec, this.resources)
          await session.audioWorker.ready
        } catch (error) {
          if (session.stopped || !hasVideo) throw error
          session.audioWorker?.close()
          session.audioWorker = null
          session.releaseAudioSession?.()
          session.audioCodec = null
          session.audioDone = true
          audioTrack = null
          this.onWarning?.({ code: 'audio-unavailable', error })
        }
        if (session.stopped) {
          session.videoWorker?.close()
          session.audioWorker?.close()
          return
        }
      }
    } catch (error) {
      if (!session.stopped) {
        this.#fail(session, error)
        throw error
      }
      return
    }

    session.parser = new TsStreamParser({
      videoPid: hasVideo ? videoTrack.pid : null,
      videoCodec: hasVideo ? videoDecoderKind(videoCodec) : null,
      audioPid: audioTrack?.pid ?? null,
      audioCodec: audioTrack?.codec ?? null,
      initialPts: session.seekTargetPts,
      onVideo: frame => session.live ? session.live.enqueue(frame, true) : session.videoEsQueue.push(frame),
      onAudio: frame => session.live ? session.live.enqueue(frame, false) : session.audioEsQueue.push(frame),
      onDiscontinuity: session.live ? () => session.live.discontinuity() : undefined,
    })
    if (source?.subscribe) {
      session.unsubscribeSource = source.subscribe((event) => {
        if (session.stopped || event?.type !== 'reconnect') return
        session.parser?.reset()
        session.live?.discontinuity()
      })
    }

    if (session.audioOnly) {
      // Audio-only mode schedules PCM sequentially on the AudioContext clock.
      session.startCtxTime = ctx.currentTime + (session.live?.target ?? PRE_ROLL_SECONDS)
    }

    if (session.paused) ctx.suspend().catch(() => {})
    this.onState?.({
      status: session.paused ? 'paused' : 'playing',
      videoCodec: session.videoCodec,
      audioCodec: session.audioCodec,
      threads: session.threads,
      singleThread: Boolean(session.singleThread),
    })

    if (session.stopped) return
    if (file || source) void this.#runReader(session)
    if (hasVideo) {
      this.#runVideoPump(session)
    }
    this.#runAudioPump(session)
    const renderTick = timestamp => {
      if (session.stopped) {
        return
      }
      try {
        if (!session.paused || (session.hasVideo && !session.lastFrame)) {
          this.#renderTick(session, timestamp)
        }
        if (!session.paused) this.#emitStats(session)
      } catch (error) {
        if (!session.stopped) this.#fail(session, error)
        return
      }
      if (!session.stopped) session.rafId = requestAnimationFrame(renderTick)
    }
    session.rafId = requestAnimationFrame(renderTick)
  }

  setAudioOffsetMs(ms) {
    const session = this.active
    const value = Number(ms)
    if (!session || !Number.isFinite(value)) return
    session.userOffsetSeconds = value / 1000
  }

  setPaused(paused) {
    const session = this.active
    if (!session || session.stopped || session.finished) {
      return false
    }
    if (session.paused === paused) {
      return session.paused
    }
    session.paused = paused
    session.clock.reset()
    if (!session.parser) return paused
    if (paused) {
      session.ctx.suspend().catch(() => {})
    } else {
      session.statsLastAt = 0
      session.live?.resume()
      session.wakeVideo?.()
      session.ctx.resume().catch(() => {})
    }
    this.onState?.({
      status: session.paused ? 'paused' : 'playing',
      videoCodec: session.videoCodec,
      audioCodec: session.audioCodec,
      threads: session.threads,
      singleThread: Boolean(session.singleThread),
    })
    return paused
  }

  stop() {
    const session = this.active
    this.active = null
    if (!session) {
      return
    }
    session.stopped = true
    if (session.rafId) {
      cancelAnimationFrame(session.rafId)
      session.rafId = 0
    }
    this.#cleanupSession(session)
  }

  async #runReader(session) {
    const signal = session.controller.signal
    const chunks = session.source
      ? session.source.chunks({ signal })
      : readChunks(session.file, { signal, blockSize: READ_CHUNK_SIZE })
    try {
      for await (const chunk of chunks) {
        if (session.stopped) return
        await this.push(chunk)
      }
      if (!session.stopped) this.flush()
    } catch (error) {
      if (!session.stopped) this.#fail(session, error)
    }
  }

  async push(chunk) {
    const session = this.active
    if (!session?.parser || session.readerDone) throw new Error('Player is not accepting data')
    if (session.pushing) throw new Error('Await the previous push first')
    session.pushing = true
    try {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      for (let i = 0; i < bytes.length; i += READ_CHUNK_SIZE) {
        while (!session.stopped) {
          const paused = session.paused && (session.audioOnly || session.lastFrame)
          if (session.live) {
            if (!paused || session.live.catchUp) break
          } else if (!paused && session.videoEsQueue.length < VIDEO_ES_QUEUE_LIMIT) {
            // Never block the reader on audio while waiting for the first video keyframe.
            if (session.startCtxTime === null && session.audioEsQueue.length >= AUDIO_ES_QUEUE_LIMIT) {
              session.audioEsQueue.splice(0, session.audioEsQueue.length - AUDIO_ES_QUEUE_LIMIT + 1)
            }
            if (session.audioEsQueue.length < AUDIO_ES_QUEUE_LIMIT) break
          }
          await sleep(10)
        }
        session.controller.signal.throwIfAborted()
        const block = bytes.subarray(i, i + READ_CHUNK_SIZE)
        session.parser.push(block)
        if (session.videoEsQueue.length) session.wakeVideo?.()
        session.bytesRead += block.length
        if (block.length === READ_CHUNK_SIZE) await sleep(0)
      }
    } finally {
      session.pushing = false
    }
  }

  flush() {
    const session = this.active
    if (!session || session.readerDone) return
    if (session.pushing) throw new Error('Await the previous push first')
    session.parser.flush()
    session.readerDone = true
    session.wakeVideo?.()
  }

  #resetTimeline(session) {
    session.generation++
    session.wakeVideo?.()
    session.videoEsQueue.length = 0
    session.audioEsQueue.length = 0
    session.displayQueue.length = 0
    session.statsLastAt = 0
    session.clock.reset()
    session.ptsSamples.length = 0
    session.basePts = session.lastVideoTimestamp = session.firstVideoTimestamp = null
    session.timelineStartPts = null
    session.startCtxTime = session.audioOnly ? session.ctx.currentTime + session.live.target : null
    session.scheduledAudioUntil = 0
    session.decodedFrameIndex = 0
    for (const source of session.scheduledSources) source.stop()
    session.scheduledSources.clear()
    session.gain.disconnect()
    session.gain = session.ctx.createGain()
    session.gain.gain.value = this.volume
    session.gain.connect(session.ctx.destination)
    this.renderer?.reset({ keepPicture: true })
    this.onWarning?.({ code: 'discontinuity' })
  }

  async #decode(session, kind, item) {
    session.live?.consume(item)
    const worker = session[kind + 'Worker']
    const generation = session.generation
    if ((worker.generation ?? 0) !== generation) {
      await worker.reset()
      worker.generation = generation
    }
    if (session.stopped || generation !== session.generation) return null
    try {
      const response = await worker.decode(item.data, item.pts ?? 0)
      if (generation !== session.generation) return null
      if (response.audio) response.audio.pts = item.pts
      return response
    } catch (error) {
      if (generation !== session.generation) return null
      if (!session.live || session.stopped || !Number.isInteger(error.code)) throw error
      session.live.discontinuity()
      return null
    }
  }

  #runVideoPump(session) {
    // Threaded AVS2 delivers groups of pictures in bursts around GOP boundaries.
    const threaded = session.videoCodec === 'avs2' && !session.singleThread
    const queueLimit = threaded ? 6 : MAX_DISPLAY_QUEUE
    const pending = []
    const run = async () => {
      try {
        while (!session.stopped) {
          // The Worker processes requests in order. Keep it fed while the main
          // thread renders, but drain outstanding work before a reset or EOF.
          const canAdvance = !(session.paused && session.lastFrame)
            && session.displayQueue.length + pending.length < queueLimit
          const canSend = canAdvance && session.videoEsQueue.length
            && pending.length < (threaded ? 3 : 1)
            && (!pending.length || (session.videoWorker.generation ?? 0) === session.generation)
          if (!canSend) {
            if (pending.length) {
              const { generation, result } = pending.shift()
              const response = await result
              if (!response || session.stopped || generation !== session.generation) continue
              if (threaded && response.threads && response.threads !== session.threads) {
                session.threads = response.threads
                this.onWarning?.({ code: 'avs2-memory-fallback', threads: response.threads })
                if (session.stopped) return
              }
              session.videoBytes = response.heapBytes
              session.intervalFrames += response.frames.length
              session.intervalCopyMs += response.copyMs ?? 0
              for (const frame of response.frames) this.#enqueueDecodedFrame(session, frame)
              continue
            }
            if (canAdvance && session.readerDone && !session.videoEsQueue.length) break
            await new Promise(resolve => { session.wakeVideo = resolve })
            session.wakeVideo = null
            continue
          }
          const item = session.videoEsQueue.shift()
          if (Number.isFinite(item.pts) && item.pts >= 0) {
            if (session.basePts === null) {
              session.basePts = item.pts
            }
            if (session.ptsSamples.length < 64) {
              session.ptsSamples.push(item.pts)
              session.frameDurationTicks = estimateFrameDurationTicks(
                session.ptsSamples,
                FALLBACK_FRAME_TICKS[session.videoCodec] ?? 1800,
              )
            }
          }
          const result = this.#decode(session, 'video', item).catch(error => {
            if (!session.stopped) this.#fail(session, error)
          })
          pending.push({ generation: session.generation, result })
        }
        if (session.stopped) {
          return
        }
        const response = await session.videoWorker.flush()
        if (session.stopped) {
          return
        }
        session.videoFlushed = true
        for (const frame of response.frames) {
          this.#enqueueDecodedFrame(session, frame)
        }
        this.#maybeFinish(session)
      } catch (error) {
        if (!session.stopped) {
          this.#fail(session, error)
        }
      }
    }
    void run()
  }

  #enqueueDecodedFrame(session, frame) {
    const fallbackTimestamp =
      (session.basePts ?? 0) + session.decodedFrameIndex * session.frameDurationTicks
    const framePts = Number.isFinite(frame.pts) && frame.pts > 0 ? frame.pts : null
    let frameTimestamp
    if (framePts !== null) {
      // Prefer the decoder's presentation timestamp so B-frame reordering,
      // leading undecodable frames and PTS gaps stay aligned with audio.
      // Duplicate or backwards PTS (corrupt TS / duplicate frames) are
      // rendered right after the previous frame without accumulating drift;
      // the next valid PTS re-syncs the timeline.
      frameTimestamp = session.lastVideoTimestamp === null
        || framePts > session.lastVideoTimestamp
        ? framePts
        : session.lastVideoTimestamp + 1
    } else if (session.lastVideoTimestamp !== null) {
      frameTimestamp = session.lastVideoTimestamp + session.frameDurationTicks
    } else {
      frameTimestamp = fallbackTimestamp
    }
    if (session.seekTargetPts !== null && frameTimestamp < session.seekTargetPts) {
      if (session.pooled) session.videoWorker.recycle(frame)
      return
    }
    session.lastVideoTimestamp = frameTimestamp
    if (session.firstVideoTimestamp === null) {
      session.firstVideoTimestamp = frameTimestamp
    }
    session.decodedFrameIndex += 1
    session.decodedFrames += 1

    const mode = session.deinterlace
    const shouldRenderFields = frame.bitDepth <= 8 && (
      mode === 'force' || (mode === 'auto' && Boolean(frame.interlaced))
    )
    if (shouldRenderFields) {
      const topFieldFirst = frame.topFieldFirst !== false
      const fieldOrder = topFieldFirst ? [0, 1] : [1, 0]
      const fieldDurationTicks = session.frameDurationTicks / 2
      fieldOrder.forEach((field, index) => {
        session.displayQueue.push({
          frame,
          timestamp: frameTimestamp + index * fieldDurationTicks,
          field,
          deinterlace: true,
        })
      })
      return
    }

    session.displayQueue.push({
      frame,
      timestamp: frameTimestamp,
      field: null,
      deinterlace: false,
    })
  }

  #runAudioPump(session) {
    if (!session.audioWorker) {
      return
    }
    const run = async () => {
      try {
        while (!session.stopped) {
          if (session.paused) {
            await sleep(20)
            continue
          }
          if (session.startCtxTime === null) {
            await sleep(10)
            continue
          }
          if (
            session.scheduledAudioUntil - session.ctx.currentTime
            > AUDIO_LOOKAHEAD_SECONDS
          ) {
            await sleep(10)
            continue
          }
          if (session.audioEsQueue.length === 0) {
            if (session.readerDone) {
              break
            }
            await sleep(5)
            continue
          }
          const item = session.audioEsQueue.shift()
          const response = await this.#decode(session, 'audio', item)
          if (!response) continue
          if (session.stopped) {
            return
          }
          session.audioBytes = response.heapBytes
          if (response.invalidAudio && !session.invalidAudio) {
            session.invalidAudio = new Error(response.invalidAudio)
            this.onWarning?.({ code: 'audio-frame-skipped', error: session.invalidAudio })
          }
          if (response.audio) {
            session.invalidAudio = null
            this.#scheduleAudio(session, response.audio)
          }
        }
        if (session.stopped) {
          return
        }
        const response = await session.audioWorker.flush()
        if (session.stopped) {
          return
        }
        session.audioDone = true
        if (response.audio) {
          this.#scheduleAudio(session, response.audio)
        }
        if (session.audioOnly && !session.audioFrames && session.invalidAudio) throw session.invalidAudio
        this.#maybeFinish(session)
      } catch (error) {
        if (!session.stopped) {
          this.#fail(session, error)
        }
      }
    }
    void run()
  }

  #audioOutputLatency(session) {
    const ctx = session.ctx
    let latency = 0
    try {
      const timestamp = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null
      if (
        timestamp
        && Number.isFinite(timestamp.contextTime)
        && Number.isFinite(timestamp.performanceTime)
      ) {
        const audibleCtxTime = timestamp.contextTime
          + (performance.now() - timestamp.performanceTime) / 1000
        const measured = ctx.currentTime - audibleCtxTime
        if (Number.isFinite(measured) && measured > 0 && measured < 0.5) {
          latency = measured
        }
      }
    } catch {
      // Fall through to browser latency estimates.
    }
    const output = Number.isFinite(ctx.outputLatency) ? ctx.outputLatency : 0
    if (latency) {
      latency = Math.max(latency, output)
    } else {
      const base = Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : 0
      latency = Math.max(0, output + base)
    }
    return Math.min(0.5, Math.max(0, latency))
  }

  #scheduleAudio(session, audio) {
    const { sampleRate, channels, samples } = audio
    if (!samples || !channels || !sampleRate) {
      return
    }
    const pcm = new Float32Array(audio.buffer)
    if (session.audioSampleRate !== sampleRate || session.audioChannels !== channels) {
      session.audioSampleRate = sampleRate
      session.audioChannels = channels
      this.#mediaInfo(session, { audioCodec: session.audioCodec, audioSampleRate: sampleRate, audioChannels: channels })
    }
    const audioBuffer = session.ctx.createBuffer(channels, samples, sampleRate)
    const channelScratch = new Float32Array(samples)
    for (let channel = 0; channel < channels; channel++) {
      for (let i = 0; i < samples; i++) {
        channelScratch[i] = pcm[i * channels + channel]
      }
      audioBuffer.copyToChannel(channelScratch, channel)
    }

    let when
    if (session.timelineStartPts !== null && Number.isFinite(audio.pts)) {
      if (audio.pts < session.timelineStartPts) return
      when = session.startCtxTime + (audio.pts - session.timelineStartPts) / TICKS_PER_SECOND
    } else if (session.scheduledAudioUntil) {
      // A PES can contain multiple LATM frames with only one timestamp.
      // The preceding end time already includes latency and user offset.
      when = session.scheduledAudioUntil
    } else {
      when = session.startCtxTime
    }
    if (session.hasVideo && (Number.isFinite(audio.pts) || !session.scheduledAudioUntil)) {
      when -= this.#audioOutputLatency(session) + session.userOffsetSeconds
    }
    if (when < session.ctx.currentTime + 0.01) {
      when = session.ctx.currentTime + 0.01
    }
    if (when < session.scheduledAudioUntil) {
      when = session.scheduledAudioUntil
    }

    const source = session.ctx.createBufferSource()
    source.buffer = audioBuffer
    source.connect(session.gain)
    session.scheduledSources.add(source)
    source.onended = () => session.scheduledSources.delete(source)
    source.start(when)
    session.scheduledAudioUntil = when + audioBuffer.duration
    session.audioFrames += 1
  }

  #renderTick(session, timestamp) {
    const audioTime = session.ctx.currentTime
    const now = this.smoothing === 'off' || session.paused || session.audioOnly
      ? audioTime : session.clock.time(timestamp, audioTime, performance.now())
    if (session.startCtxTime === null) {
      if (session.displayQueue.length === 0) {
        if (session.videoFlushed && session.decodedFrameIndex === 0) {
          this.#fail(session, new Error('未能从该视频轨解码出画面，请确认视频编码类型是否正确'))
        } else {
          this.#maybeFinish(session)
        }
        return
      }
      const videoStartPts = session.firstVideoTimestamp ?? session.basePts ?? 0
      // Align the playback timeline to the first decodable video frame and
      // drop audio ahead of it (e.g. mid-GOP file starts or audio lead-in).
      session.timelineStartPts = videoStartPts
      session.startCtxTime = audioTime + (session.live?.preRoll ?? PRE_ROLL_SECONDS)
    }
    // A paused seek still needs one picture while the audio clock is suspended.
    if (!session.paused && now < session.startCtxTime) return
    const elapsed = session.paused ? 0 : now - session.startCtxTime
    const currentTicks =
      (session.timelineStartPts ?? session.basePts ?? 0)
      + elapsed * TICKS_PER_SECOND
    let presentationToRender = null
    while (
      session.displayQueue.length > 0
      && session.displayQueue[0].timestamp <= currentTicks
    ) {
      if (presentationToRender !== null) {
        // AudioContext advances in blocks. A second frame that just became
        // due can wait one refresh instead of displacing the first one.
        if (currentTicks - session.displayQueue[0].timestamp < DROP_GRACE_TICKS) break
        if (session.pooled && presentationToRender.frame !== session.lastFrame
          && presentationToRender.frame !== session.displayQueue[0].frame) {
          session.videoWorker.recycle(presentationToRender.frame)
        }
        session.droppedFrames += 1
      }
      presentationToRender = session.displayQueue.shift()
    }
    if (presentationToRender !== null) {
      const started = performance.now()
      this.renderer.render(presentationToRender.frame, {
        deinterlace: presentationToRender.deinterlace,
        field: presentationToRender.field,
      })
      session.intervalRenderMs += performance.now() - started
      session.intervalRenders++
      const frame = presentationToRender.frame
      // Keep the last displayed picture available for pause and redraw.
      if (session.pooled && session.lastFrame && session.lastFrame !== frame) {
        session.videoWorker.recycle(session.lastFrame)
      }
      session.wakeVideo?.()
      if (!session.lastFrame || session.lastFrame.width !== frame.width || session.lastFrame.height !== frame.height) {
        this.#mediaInfo(session, {
          width: frame.width, height: frame.height, bitDepth: frame.bitDepth,
          interlaced: frame.interlaced, sourceFps: 90000 / session.frameDurationTicks,
          videoCodec: session.videoCodec, audioCodec: session.audioCodec,
          threads: session.threads, singleThread: Boolean(session.singleThread),
        })
      }
      session.lastFrame = frame
      session.lastPresentation = presentationToRender
      session.renderedFrames += 1
    }
    this.#maybeFinish(session)
  }

  #maybeFinish(session) {
    if (session.stopped || session.finished) {
      return
    }
    if (!session.videoFlushed || session.displayQueue.length > 0) {
      return
    }
    if (!session.audioDone) {
      return
    }
    if (session.startCtxTime !== null) {
      if (session.ctx.currentTime < session.startCtxTime) {
        return
      }
      if (session.scheduledAudioUntil > session.ctx.currentTime) {
        return
      }
    }
    session.finished = true
    session.stopped = true
    if (session.rafId) {
      cancelAnimationFrame(session.rafId)
      session.rafId = 0
    }
    this.#cleanupSession(session)
    if (this.active === session) {
      this.active = null
    }
    this.onEnded?.()
  }

  #mediaInfo(session, fields) {
    session.mediaInfo = { ...session.mediaInfo, ...fields }
    this.onMediaInfo?.(session.mediaInfo)
  }

  #emitStats(session) {
    if (session.stopped) {
      return
    }
    const now = performance.now()
    const samples = session.rateSamples
    if (session.statsLastAt === 0) {
      session.statsLastAt = now
      samples.length = 0
    }
    // davs2 threads keep decoding between worker requests. Measure completed
    // pictures over wall time, excluding the queue filled before first draw.
    if (session.renderedFrames && !samples.length) {
      samples.push({ time: now, decoded: session.decodedFrames, rendered: session.renderedFrames })
    }
    if (now - session.statsLastAt < STATS_INTERVAL_MS) return
    session.statsLastAt = now
    let decodeFps = null
    let renderedFps = 0
    if (samples.length && now - samples[0].time >= STATS_INTERVAL_MS) {
      while (samples.length > 1 && now - samples[1].time >= RATE_WINDOW_MS) samples.shift()
      const first = samples[0]
      const seconds = (now - first.time) / 1000
      decodeFps = (session.decodedFrames - first.decoded) / seconds
      renderedFps = (session.renderedFrames - first.rendered) / seconds
      samples.push({ time: now, decoded: session.decodedFrames, rendered: session.renderedFrames })
    }
    const frame = session.lastFrame
    this.onStats?.({
      audioOnly: session.audioOnly,
      decodeFps,
      frameCopyMs: session.pooled && session.intervalFrames ? session.intervalCopyMs / session.intervalFrames : null,
      renderSubmitMs: session.intervalRenders ? session.intervalRenderMs / session.intervalRenders : null,
      heapBytes: session.videoBytes + session.audioBytes,
      sourceFps: session.ptsSamples.length > 1 ? 90000 / session.frameDurationTicks : null,
      interlaced: frame?.interlaced,
      colorSpace: frame?.colorSpace,
      renderedFps,
      renderedFrames: session.renderedFrames,
      decodedFrames: session.decodedFrames,
      droppedFrames: session.droppedFrames,
      audioFrames: session.audioFrames,
      audioSampleRate: session.audioSampleRate,
      audioChannels: session.audioChannels,
      displayQueue: session.displayQueue.length,
      bufferedBytes: session.live?.bytes,
      liveLatency: session.live?.latency,
      width: frame?.width ?? 0,
      height: frame?.height ?? 0,
      bitDepth: frame?.bitDepth ?? 0,
      deinterlaced: Boolean(session.lastPresentation?.deinterlace),
      deinterlaceMode: session.deinterlace,
      smoothing: this.smoothing,
      renderBackend: session.audioOnly ? null : this.renderer?.backend ?? null,
      hdrMode: frame ? this.renderer?.hdrMode ?? null : null,
      hdrRequested: Boolean(frame && this.renderer?.hdrRequested),
      elapsed: session.startCtxTime === null
        ? 0
        : Math.max(0, session.ctx.currentTime - session.startCtxTime),
    })
    session.intervalFrames = 0
    session.intervalCopyMs = 0
    session.intervalRenderMs = 0
    session.intervalRenders = 0
  }

  #fail(session, error) {
    if (session.stopped) {
      return
    }
    session.stopped = true
    if (session.rafId) {
      cancelAnimationFrame(session.rafId)
      session.rafId = 0
    }
    this.#cleanupSession(session)
    if (this.active === session) {
      this.active = null
    }
    this.onError?.(error instanceof Error ? error : new Error(String(error)))
  }

  #cleanupSession(session) {
    session.releaseAudioSession?.()
    session.unsubscribeSource?.()
    session.unsubscribeSource = null
    session.controller.abort()
    session.wakeVideo?.()
    session.scheduledSources.clear()
    try {
      session.videoWorker?.close()
    } catch {
      // Ignore cleanup failures.
    }
    try {
      session.audioWorker?.close()
    } catch {
      // Ignore cleanup failures.
    }
    session.videoWorker = null
    session.audioWorker = null
    session.displayQueue.length = 0
    session.videoEsQueue.length = 0
    session.audioEsQueue.length = 0
    if (session.ctx) {
      try {
        const closing = session.ctx.close()
        closing?.catch?.(() => {})
      } catch {
        // AudioContext may already be closed.
      }
      session.ctx = null
    }
  }
}
