// Plays AC-3 / E-AC-3 audio extracted from a TS file with the WASM
// decoder while mpegts.js renders the video track through MSE. The WebAudio
// clock is aligned to the <video> clock using decoded PES timestamps and the
// first video DTS/PTS as the shared media timeline origin.

import { createPlaybackAudio } from '../player/playback-audio.js'
import { DecoderWorkerClient } from '../player/decoder-client.js'
import { TsStreamParser, readFirstPesTiming, readLastPesTiming } from '../player/ts-utils.js'

const TICKS_PER_SECOND = 90000
const READ_CHUNK_SIZE = 1024 * 1024
const MAX_RAW_QUEUE = 120
const MAX_DECODED_QUEUE = 80
const MAX_SCHEDULE_AHEAD_SECONDS = 0.7
const SEEK_MARGIN_BYTES = 1024 * 1024
const MAX_SYNC_OFFSET_DRIFT = 0.04

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class HybridAudioPlayer {
  constructor({ video, onError, onAudioInfo, onLoading } = {}) {
    this.onLoading = onLoading
    this.video = video
    this.onError = onError
    this.onAudioInfo = onAudioInfo
    this.volume = 1
    this.state = null
  }

  setVolume(volume) {
    this.volume = volume
    const current = this.state
    if (current) current.gain.gain.setTargetAtTime(volume, current.ctx.currentTime, 0.01)
  }

  async start({ file, audioTrack, videoPid = null, audioOffsetMs = 0 }) {
    this.stop()
    if (!this.video || !file || !audioTrack) {
      throw new Error('缺少视频元素或音频轨信息')
    }

    const { ctx, gain, resumePromise, releaseAudioSession } = createPlaybackAudio(this.volume, true)
    const state = {
      stopped: false,
      controller: new AbortController(),
      ctx,
      gain,
      releaseAudioSession,
      file,
      audioTrack,
      worker: null,
      originPts: null,
      audioInfo: null,
      scheduledItems: new Set(),
      scheduledUntil: 0,
      syncOffset: null,
      userOffsetSeconds: Number.isFinite(Number(audioOffsetMs)) ? Number(audioOffsetMs) / 1000 : 0,
      seeking: false,
      restarting: false,
      playing: false,
      videoAnchor: null,
      videoFrameCallbackId: null,
      estimatedDuration: null,
      durationPromise: null,
      seekSequence: 0,
      pipeline: null,
      handlers: null,
    }
    this.state = state
    this.#attachVideoEvents(state)
    const { signal } = state.controller
    const videoTiming = Number.isInteger(videoPid)
      ? readFirstPesTiming(file, videoPid, { signal }).catch(() => null)
      : null

    try {
      await resumePromise
      if (!this.#isCurrent(state)) return
      const worker = new DecoderWorkerClient('ac3', { onLoading: this.onLoading })
      state.worker = worker
      await worker.ready
      if (!this.#isCurrent(state)) return

      const timing = await videoTiming
      if (!this.#isCurrent(state)) return
      if (Number.isFinite(timing?.dts)) {
        state.originPts = timing.dts
      } else if (Number.isFinite(timing?.pts)) {
        state.originPts = timing.pts
      }
      if (Number.isInteger(videoPid) && state.originPts !== null) {
        state.durationPromise = readLastPesTiming(file, videoPid, { signal })
          .then((last) => {
            if (!last || !Number.isFinite(last.pts)) return null
            const seconds = (last.pts - state.originPts) / TICKS_PER_SECOND
            return seconds > 0 ? seconds : null
          })
          .catch(() => null)
      }
      this.#startPipeline(state, 0)
    } catch (error) {
      if (this.#isCurrent(state)) {
        this.#fail(state, error)
      }
    }
  }

  stop() {
    const state = this.state
    if (!state) {
      return
    }
    state.stopped = true
    state.controller.abort()
    state.releaseAudioSession?.()
    this.state = null
    if (state.handlers && this.video) {
      for (const [name, handler] of Object.entries(state.handlers)) {
        this.video.removeEventListener(name, handler)
      }
    }
    state.handlers = null
    this.#detachVideoFrameCallback(state)
    this.#stopScheduledSources(state)
    if (state.pipeline) {
      state.pipeline.rawQueue.length = 0
      state.pipeline.decodedQueue.length = 0
      state.pipeline = null
    }
    if (state.worker) {
      state.worker.close()
      state.worker = null
    }
    if (state.ctx && state.ctx.state !== 'closed') {
      state.ctx.close().catch(() => {})
    }
  }

  setAudioOffsetMs(ms) {
    const value = Number(ms)
    if (!this.state || !Number.isFinite(value)) return
    this.state.userOffsetSeconds = value / 1000
  }

  #isCurrent(state) {
    return Boolean(state) && !state.stopped && this.state === state
  }

  #isPipeline(state, pipeline) {
    return this.#isCurrent(state) && state.pipeline === pipeline
  }

  #attachVideoEvents(state) {
    const handlers = {
      playing: () => {
        if (!this.#isCurrent(state)) return
        state.playing = true
        this.#resyncForPlayback(state)
        state.ctx.resume().catch(() => {})
      },
      pause: () => {
        if (!this.#isCurrent(state)) return
        if (!state.playing) return
        state.playing = false
        state.videoAnchor = null
        state.ctx.suspend().catch(() => {})
      },
      waiting: () => {
        if (!this.#isCurrent(state)) return
        if (!state.playing) return
        state.playing = false
        state.videoAnchor = null
        state.ctx.suspend().catch(() => {})
      },
      seeking: () => {
        if (!this.#isCurrent(state)) return
        state.seeking = true
        state.restarting = false
        state.syncOffset = null
        state.videoAnchor = null
        this.#stopScheduledSources(state)
      },
      seeked: () => {
        if (!this.#isCurrent(state)) return
        state.seeking = false
        state.restarting = true
        const sequence = ++state.seekSequence
        void this.#restartAtCurrentTime(state, sequence)
      },
      ended: () => {
        if (!this.#isCurrent(state)) return
        state.playing = false
        state.videoAnchor = null
        this.#stopScheduledSources(state)
        state.ctx.suspend().catch(() => {})
      },
    }
    state.handlers = handlers
    for (const [name, handler] of Object.entries(handlers)) {
      this.video.addEventListener(name, handler)
    }
    this.#attachVideoFrameCallback(state)
  }

  #attachVideoFrameCallback(state) {
    if (typeof this.video.requestVideoFrameCallback !== 'function') return
    const onFrame = (_now, metadata) => {
      if (!this.#isCurrent(state)) return
      const mediaTime = metadata?.mediaTime
      if (Number.isFinite(mediaTime)) {
        const expectedDisplayTime = Number.isFinite(metadata.expectedDisplayTime)
          ? metadata.expectedDisplayTime
          : performance.now()
        state.videoAnchor = { mediaTime, expectedDisplayTime }
      }
      state.videoFrameCallbackId = this.video.requestVideoFrameCallback(onFrame)
    }
    state.videoFrameCallbackId = this.video.requestVideoFrameCallback(onFrame)
  }

  #detachVideoFrameCallback(state) {
    if (
      state.videoFrameCallbackId !== null
      && typeof this.video?.cancelVideoFrameCallback === 'function'
    ) {
      try {
        this.video.cancelVideoFrameCallback(state.videoFrameCallbackId)
      } catch {
        // Ignore cancellation failures.
      }
    }
    state.videoFrameCallbackId = null
    state.videoAnchor = null
  }

  #resyncForPlayback(state) {
    if (state.scheduledItems.size > 0) {
      this.#stopScheduledSources(state, true)
    }
    state.syncOffset = null
  }

  async #restartAtCurrentTime(state, sequence) {
    if (!this.#isCurrent(state)) return
    this.#stopScheduledSources(state)
    state.syncOffset = null
    let duration = this.video.duration
    if ((!Number.isFinite(duration) || duration <= 0) && state.durationPromise) {
      if (state.estimatedDuration === null) {
        state.estimatedDuration = await state.durationPromise
      }
      duration = state.estimatedDuration
    }
    if (!this.#isCurrent(state) || state.seeking || sequence !== state.seekSequence) {
      return
    }
    let byteOffset = 0
    if (Number.isFinite(duration) && duration > 0) {
      const ratio = Math.min(1, Math.max(0, this.video.currentTime / duration))
      const margin = Math.max(SEEK_MARGIN_BYTES, Math.ceil((state.file.size / duration) * 2))
      const estimated = Math.max(0, ratio * state.file.size - margin)
      byteOffset = Math.floor(estimated / 188) * 188
    }
    state.restarting = false
    this.#startPipeline(state, byteOffset)
  }

  #startPipeline(state, byteOffset) {
    this.#stopScheduledSources(state)
    const pipeline = {
      parser: null,
      rawQueue: [],
      decodedQueue: [],
      readerDone: false,
      position: byteOffset,
    }
    pipeline.parser = new TsStreamParser({
      audioPid: state.audioTrack.pid,
      audioCodec: state.audioTrack.codec,
      onAudio: (frame) => {
        if (state.pipeline === pipeline) {
          pipeline.rawQueue.push(frame)
        }
      },
    })
    state.pipeline = pipeline
    state.syncOffset = null
    this.#readerLoop(state, pipeline)
    this.#decodeLoop(state, pipeline)
    this.#scheduleLoop(state, pipeline)
  }

  async #readerLoop(state, pipeline) {
    try {
      while (this.#isPipeline(state, pipeline) && !state.seeking) {
        if (pipeline.readerDone) return
        if (pipeline.rawQueue.length >= MAX_RAW_QUEUE) {
          await sleep(10)
          continue
        }
        if (pipeline.position >= state.file.size) {
          pipeline.parser.flush()
          pipeline.readerDone = true
          return
        }
        const end = Math.min(state.file.size, pipeline.position + READ_CHUNK_SIZE)
        const buffer = await state.file.slice(pipeline.position, end).arrayBuffer(state.controller.signal)
        if (!this.#isPipeline(state, pipeline) || state.seeking) return
        pipeline.position = end
        pipeline.parser.push(new Uint8Array(buffer))
        await sleep(0)
      }
    } catch (error) {
      if (this.#isPipeline(state, pipeline)) {
        this.#fail(state, error)
      }
    }
  }

  async #decodeLoop(state, pipeline) {
    try {
      while (this.#isPipeline(state, pipeline) && !state.seeking) {
        if (pipeline.decodedQueue.length >= MAX_DECODED_QUEUE) {
          await sleep(5)
          continue
        }
        if (pipeline.rawQueue.length === 0) {
          if (pipeline.readerDone) return
          await sleep(5)
          continue
        }
        const frame = pipeline.rawQueue.shift()
        const response = await state.worker.decode(frame.data, frame.pts ?? 0)
        if (!this.#isPipeline(state, pipeline) || state.seeking) return
        const audio = response.audio
        if (!audio) continue
        const pts = Number.isFinite(audio.pts) && audio.pts >= 0
          ? audio.pts
          : Number.isFinite(frame.pts)
            ? frame.pts
            : null
        if (pts === null) continue
        if (state.originPts === null) {
          state.originPts = pts
        }
        pipeline.decodedQueue.push({ ...audio, pts })
        if (!state.audioInfo) {
          state.audioInfo = {
            codec: state.audioTrack.codec,
            sampleRate: audio.sampleRate,
            channels: audio.channels,
          }
          this.onAudioInfo?.(state.audioInfo)
        }
      }
    } catch (error) {
      if (this.#isPipeline(state, pipeline)) {
        this.#fail(state, error)
      }
    }
  }

  async #scheduleLoop(state, pipeline) {
    try {
      while (this.#isPipeline(state, pipeline)) {
        if (!state.playing || state.seeking || state.restarting || this.video.paused || this.video.ended) {
          await sleep(15)
          continue
        }
        if (state.ctx.state !== 'running') {
          await sleep(10)
          continue
        }
        if (state.scheduledUntil > state.ctx.currentTime + MAX_SCHEDULE_AHEAD_SECONDS) {
          await sleep(15)
          continue
        }
        if (pipeline.decodedQueue.length === 0) {
          await sleep(5)
          continue
        }
        if (state.originPts === null) {
          await sleep(10)
          continue
        }

        const frame = pipeline.decodedQueue[0]
        const frameTime = (frame.pts - state.originPts) / TICKS_PER_SECOND
        const nowCtx = state.ctx.currentTime
        const nowPerf = performance.now()
        const videoTime = this.video.currentTime
        let baseOffset
        if (state.videoAnchor) {
          // Align to the media timestamp and presentation time of the frame
          // actually being presented by the browser, not just currentTime.
          baseOffset = nowCtx
            + (state.videoAnchor.expectedDisplayTime - nowPerf) / 1000
            - state.videoAnchor.mediaTime
        } else {
          baseOffset = nowCtx - videoTime
        }
        if (state.syncOffset === null) {
          state.syncOffset = baseOffset
        } else if (Math.abs(baseOffset - state.syncOffset) > MAX_SYNC_OFFSET_DRIFT) {
          this.#stopScheduledSources(state, true)
          state.syncOffset = baseOffset
          await sleep(0)
          continue
        }

        const outputLatency = this.#audioOutputLatency(state)
        const desired = state.syncOffset + frameTime - outputLatency - state.userOffsetSeconds
        if (desired > nowCtx + MAX_SCHEDULE_AHEAD_SECONDS) {
          await sleep(15)
          continue
        }
        pipeline.decodedQueue.shift()
        if (desired < nowCtx - 0.012) {
          continue
        }
        let when = desired
        if (when < nowCtx + 0.002) {
          when = nowCtx + 0.002
        }
        if (when < state.scheduledUntil) {
          if (state.scheduledUntil - when > 0.02) {
            continue
          }
          when = state.scheduledUntil
        }
        this.#scheduleAudioFrame(state, frame, when)
        await sleep(0)
      }
    } catch (error) {
      if (this.#isPipeline(state, pipeline)) {
        this.#fail(state, error)
      }
    }
  }

  #audioOutputLatency(state) {
    const ctx = state.ctx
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
      // Fall through to the browser-provided latency estimates.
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

  #scheduleAudioFrame(state, audio, when) {
    const { sampleRate, channels, samples } = audio
    if (!sampleRate || !channels || !samples || !audio.buffer) {
      return
    }
    const pcm = new Float32Array(audio.buffer)
    const audioBuffer = state.ctx.createBuffer(channels, samples, sampleRate)
    const channelScratch = new Float32Array(samples)
    for (let channel = 0; channel < channels; channel++) {
      for (let i = 0; i < samples; i++) {
        channelScratch[i] = pcm[i * channels + channel]
      }
      audioBuffer.copyToChannel(channelScratch, channel)
    }

    const source = state.ctx.createBufferSource()
    source.buffer = audioBuffer
    source.connect(state.gain)
    const item = { source, frame: audio, when }
    state.scheduledItems.add(item)
    source.onended = () => {
      state.scheduledItems.delete(item)
      try {
        source.disconnect()
      } catch {
        // Source may already be disconnected.
      }
    }
    state.scheduledUntil = Math.max(state.scheduledUntil, when + audioBuffer.duration)
    source.start(when)
  }

  #stopScheduledSources(state, requeue = false) {
    const items = [...state.scheduledItems]
    state.scheduledItems.clear()
    const requeuedFrames = []
    for (const item of items) {
      if (
        requeue
        && state.pipeline
        && item.when > state.ctx.currentTime + 0.001
      ) {
        requeuedFrames.push(item.frame)
      }
      try {
        item.source.onended = null
        item.source.stop()
      } catch {
        // Source may not have started yet.
      }
      try {
        item.source.disconnect()
      } catch {
        // Ignore disconnect failures.
      }
    }
    state.scheduledUntil = 0
    if (requeue && state.pipeline && requeuedFrames.length > 0) {
      requeuedFrames.sort((a, b) => a.pts - b.pts)
      state.pipeline.decodedQueue = [...requeuedFrames, ...state.pipeline.decodedQueue]
    }
  }

  #fail(state, error) {
    this.stop()
    this.onError?.(error instanceof Error ? error : new Error(String(error)))
  }
}
