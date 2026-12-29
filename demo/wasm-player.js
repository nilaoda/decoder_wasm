// WASM playback engine: streams TS from a File, extracts video/audio ES,
// decodes in Workers, renders YUV frames on canvas and plays AC-3/E-AC-3 via
// WebAudio. The AudioContext clock drives both audio scheduling and video
// presentation timing.

import { DecoderWorkerClient } from './decoder-client.js'
import { TsStreamParser, estimateFrameDurationTicks } from './ts-utils.js'

const TICKS_PER_SECOND = 90000
const READ_CHUNK_SIZE = 1024 * 1024
const MAX_DISPLAY_QUEUE = 4
const RENDER_WINDOW_MS = 2000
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
    onState,
    onStats,
    onEnded,
    onError,
    deinterlace = 'auto',
  }) {
    this.renderer = renderer
    this.onState = onState
    this.onStats = onStats
    this.onEnded = onEnded
    this.onError = onError
    this.deinterlaceMode = normalizeDeinterlaceMode(deinterlace)
    this.volume = 1
    this.active = null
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

  setVolume(volume) {
    this.volume = volume
    const current = this.active
    if (current) current.gain.gain.setTargetAtTime(volume, current.ctx.currentTime, 0.01)
  }

  async start({
    file,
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

    const ctx = new AudioContext()
    const gain = ctx.createGain()
    gain.gain.value = this.volume
    gain.connect(ctx.destination)
    const resumePromise = ctx.state === 'running' ? Promise.resolve() : ctx.resume()
    const session = {
      stopped: false,
      paused: false,
      finished: false,
      audioOnly: !hasVideo,
      hasVideo,
      ctx,
      gain,
      file,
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
      audioSyntheticOffset: 0,
      audioFrames: 0,
      audioSampleRate: 0,
      audioChannels: 0,
      readerDone: false,
      videoFlushed: !hasVideo,
      audioDone: !audioTrack,
      rafId: 0,
      lastFrame: null,
      lastPresentation: null,
      bytesRead: 0,
      statsLastAt: 0,
      renderSamples: [],
      videoBytes: 0,
      audioBytes: 0,
      intervalFrames: 0,
      intervalDecodeMs: 0,
    }
    this.active = session
    this.onState?.({
      status: 'loading',
      videoCodec: session.videoCodec,
      audioCodec: session.audioCodec,
      threads,
      singleThread: Boolean(session.singleThread),
    })

    try {
      await resumePromise
      if (session.stopped) return
      if (hasVideo) {
        const autoSingleThread = (
          typeof SharedArrayBuffer === 'undefined' || !globalThis.crossOriginIsolated
        )
        const singleThread = videoCodec === 'avs2' && (
          avs2SingleThread === undefined ? autoSingleThread : Boolean(avs2SingleThread)
        )
        const resolvedSkip = skipNonReferenceFrames === undefined
          ? (singleThread ? 'auto' : false)
          : skipNonReferenceFrames
        session.videoWorker = new DecoderWorkerClient(
          videoDecoderKind(videoCodec),
          {
            threads,
            singleThread,
            skipNonReferenceFrames: videoCodec === 'avs2' && singleThread ? resolvedSkip : false,
          },
        )
        const readyInfo = await session.videoWorker.ready
        session.singleThread = Boolean(readyInfo?.info?.singleThread)
        if (session.stopped) {
          session.videoWorker?.close()
          return
        }
      }
      if (audioTrack) {
        session.audioWorker = new DecoderWorkerClient('ac3', {})
        await session.audioWorker.ready
        if (session.stopped) {
          session.videoWorker?.close()
          session.audioWorker?.close()
          return
        }
      }
    } catch (error) {
      if (!session.stopped) {
        this.#fail(session, error)
      }
      return
    }

    session.parser = new TsStreamParser({
      videoPid: hasVideo ? videoTrack.pid : null,
      videoCodec: hasVideo ? videoDecoderKind(videoCodec) : null,
      audioPid: audioTrack?.pid ?? null,
      audioCodec: audioTrack?.codec ?? null,
      onVideo: (frame) => session.videoEsQueue.push(frame),
      onAudio: (frame) => session.audioEsQueue.push(frame),
    })

    if (session.audioOnly) {
      // Audio-only mode schedules PCM sequentially on the AudioContext clock.
      session.startCtxTime = ctx.currentTime + PRE_ROLL_SECONDS
    }

    this.onState?.({
      status: 'playing',
      videoCodec: session.videoCodec,
      audioCodec: session.audioCodec,
      threads,
      singleThread: Boolean(session.singleThread),
    })

    this.#runReader(session)
    if (hasVideo) {
      this.#runVideoPump(session)
    }
    this.#runAudioPump(session)
    const renderTick = () => {
      if (session.stopped) {
        return
      }
      session.rafId = requestAnimationFrame(renderTick)
      if (!session.paused || (session.hasVideo && !session.lastFrame)) {
        this.#renderTick(session)
      }
      if (!session.paused) this.#emitStats(session)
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
    if (paused) {
      session.ctx.suspend().catch(() => {})
    } else {
      session.statsLastAt = 0
      session.ctx.resume().catch(() => {})
    }
    this.onState?.({
      status: paused ? 'paused' : 'playing',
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

  #runReader(session) {
    const file = session.file
    let position = 0
    const run = async () => {
      try {
        while (!session.stopped) {
          if (session.paused && (session.audioOnly || session.lastFrame)) {
            await sleep(30)
            continue
          }
          if (
            session.videoEsQueue.length >= VIDEO_ES_QUEUE_LIMIT
            || session.audioEsQueue.length >= AUDIO_ES_QUEUE_LIMIT
          ) {
            await sleep(10)
            continue
          }
          if (position >= file.size) {
            session.parser.flush()
            session.readerDone = true
            return
          }
          const end = Math.min(file.size, position + READ_CHUNK_SIZE)
          const buffer = await file.slice(position, end).arrayBuffer()
          if (session.stopped) {
            return
          }
          position = end
          session.bytesRead = position
          session.parser.push(new Uint8Array(buffer))
          await sleep(0)
        }
      } catch (error) {
        if (!session.stopped) {
          this.#fail(session, error)
        }
      }
    }
    void run()
  }

  #runVideoPump(session) {
    // Threaded AVS2 delivers groups of pictures in bursts around GOP boundaries.
    const queueLimit = session.videoCodec === 'avs2' && !session.singleThread ? 6 : MAX_DISPLAY_QUEUE
    const run = async () => {
      try {
        while (!session.stopped) {
          if (session.paused && session.lastFrame) {
            await sleep(20)
            continue
          }
          if (session.displayQueue.length >= queueLimit) {
            await sleep(5)
            continue
          }
          if (session.videoEsQueue.length === 0) {
            if (session.readerDone) {
              break
            }
            await sleep(5)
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
          const response = await session.videoWorker.decode(item.data, item.pts ?? 0)
          if (session.stopped) {
            return
          }
          session.videoBytes = response.heapBytes
          session.intervalFrames += response.frames.length
          session.intervalDecodeMs += response.decodeMs
          for (const frame of response.frames) {
            this.#enqueueDecodedFrame(session, frame)
          }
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
          const response = await session.audioWorker.decode(item.data, item.pts ?? 0)
          if (session.stopped) {
            return
          }
          session.audioBytes = response.heapBytes
          if (response.audio) {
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
    session.audioSampleRate = sampleRate
    session.audioChannels = channels
    const audioBuffer = session.ctx.createBuffer(channels, samples, sampleRate)
    const channelScratch = new Float32Array(samples)
    for (let channel = 0; channel < channels; channel++) {
      for (let i = 0; i < samples; i++) {
        channelScratch[i] = pcm[i * channels + channel]
      }
      audioBuffer.copyToChannel(channelScratch, channel)
    }

    let when
    if (
      session.timelineStartPts !== null
      && audio.pts !== null
      && Number.isFinite(audio.pts)
    ) {
      if (audio.pts < session.timelineStartPts) {
        return
      }
      when = session.startCtxTime
        + (audio.pts - session.timelineStartPts) / TICKS_PER_SECOND
    } else {
      when = session.startCtxTime + session.audioSyntheticOffset
      session.audioSyntheticOffset += audioBuffer.duration
    }
    if (session.hasVideo) {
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
    source.start(when)
    session.scheduledAudioUntil = when + audioBuffer.duration
    session.audioFrames += 1
  }

  #renderTick(session) {
    const now = session.ctx.currentTime
    if (session.startCtxTime === null) {
      if (session.displayQueue.length === 0) {
        if (session.videoFlushed && session.decodedFrames === 0) {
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
      session.startCtxTime = now + PRE_ROLL_SECONDS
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
        session.droppedFrames += 1
      }
      presentationToRender = session.displayQueue.shift()
    }
    if (presentationToRender !== null) {
      this.renderer.render(presentationToRender.frame, {
        deinterlace: presentationToRender.deinterlace,
        field: presentationToRender.field,
      })
      session.lastFrame = presentationToRender.frame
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
      if (session.scheduledAudioUntil > session.ctx.currentTime + 0.05) {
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

  #emitStats(session) {
    if (session.stopped) {
      return
    }
    const now = performance.now()
    const samples = session.renderSamples
    if (session.statsLastAt === 0) {
      session.statsLastAt = now
      samples.length = 0
    }
    if (session.renderedFrames && !samples.length) {
      samples.push({ time: now, count: session.renderedFrames })
    }
    if (now - session.statsLastAt < 300) return
    session.statsLastAt = now
    let renderedFps = 0
    if (samples.length && now > samples[0].time) {
      while (samples.length > 1 && now - samples[1].time >= RENDER_WINDOW_MS) samples.shift()
      const first = samples[0]
      renderedFps = 1000 * (session.renderedFrames - first.count) / (now - first.time)
      samples.push({ time: now, count: session.renderedFrames })
    }
    const frame = session.lastFrame
    this.onStats?.({
      audioOnly: session.audioOnly,
      decodeFps: session.intervalDecodeMs > 0 ? 1000 * session.intervalFrames / session.intervalDecodeMs : null,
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
      width: frame?.width ?? 0,
      height: frame?.height ?? 0,
      bitDepth: frame?.bitDepth ?? 0,
      deinterlaced: Boolean(session.lastPresentation?.deinterlace),
      deinterlaceMode: session.deinterlace,
      hdrMode: this.renderer?.hdrMode ?? null,
      hdrRequested: Boolean(this.renderer?.hdrRequested),
      elapsed: session.startCtxTime === null
        ? 0
        : Math.max(0, session.ctx.currentTime - session.startCtxTime),
    })
    session.intervalFrames = 0
    session.intervalDecodeMs = 0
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
