// mpegts.js loaders for continuous MPEG-TS live sources. Both loaders keep
// byte offsets monotonic across reconnects and replay buffered output when
// mpegts.js pauses reading because the MSE SourceBuffer is full.
import { createAudioRemuxer, createTrackFilter } from './audio-remuxer.js'

const HISTORY_BYTES = 4 * 1024 * 1024
const BUFFER_WAIT_MS = 60

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function asBytes(data) {
  if (data instanceof Uint8Array) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  throw new TypeError('Expected TS data to be a Uint8Array or ArrayBuffer')
}

function buildLiveLoader(mpegts, options, createPipeline) {
  const { BaseLoader, LoaderStatus, LoaderErrors } = mpegts
  const {
    source,
    getBufferedAhead,
    maxBufferedSeconds = 3,
    name = 'live-ts-loader',
  } = options
  if (!source) throw new TypeError('A live TS source is required')

  // One factory owns one sequential source. mpegts.js replaces its Loader
  // synchronously on resume, but that must not restart the reader or encoder.
  let owner = null
  let started = false
  let closed = false
  let pipeline = null
  const waiters = new Set()
  function wake() {
    for (const resolve of waiters) resolve()
    waiters.clear()
  }
  let delivery = null
  let produced = 0
  let delivered = 0
  const history = []

  function close() {
    if (closed) return
    closed = true
    wake()
    history.length = 0
    source.close()
    pipeline?.close()
  }

  function fail(error) {
    if (closed) return
    const loader = owner
    close()
    if (!loader) return
    loader._status = LoaderStatus.kError
    const info = { code: -1, msg: error.message || String(error) }
    if (typeof error.code === 'string') info.liveCode = error.code
    if (Number.isFinite(error.status)) info.liveStatus = error.status
    loader.onError?.(LoaderErrors.EXCEPTION, info)
  }

  async function waitCapacity() {
    while (!closed) {
      if (!owner?.active) {
        await new Promise(resolve => waiters.add(resolve))
      } else if (maxBufferedSeconds > 0 && getBufferedAhead?.() > maxBufferedSeconds) {
        await sleep(BUFFER_WAIT_MS)
      } else {
        return
      }
    }
  }

  async function deliver() {
    while (!closed && delivered < produced) {
      await waitCapacity()
      if (closed) return
      if (!owner?.active) continue
      // Most calls deliver the newest entry; only a stash rewind needs a search.
      const entry = history.findLast(item => item.start <= delivered)
      if (!entry) throw new Error('Live resume offset is outside buffered history')
      const start = delivered
      const piece = entry.data.subarray(start - entry.start)
      delivered += piece.byteLength
      const buffer = piece.byteLength === piece.buffer.byteLength ? piece.buffer : piece.slice().buffer
      owner.onDataArrival?.(buffer, start, delivered - owner.from)
    }
  }

  function drain() {
    if (!delivery) {
      delivery = deliver().catch(fail).finally(() => {
        delivery = null
        if (!closed && delivered < produced) return drain()
      })
    }
    return delivery
  }

  async function append(data) {
    if (closed || !data.byteLength) return
    const bytes = asBytes(data).slice()
    history.push({ start: produced, data: bytes })
    produced += bytes.byteLength
    // Never discard pending output, even if one remux push exceeds the history.
    while (history.length > 1 && history[1].start <= delivered
        && produced - history[1].start >= HISTORY_BYTES) history.shift()
    await drain()
  }

  async function pump() {
    try {
      pipeline = await createPipeline(append)
      if (closed) {
        pipeline.close()
        return
      }
      if (owner?.active) owner._status = LoaderStatus.kBuffering
      const iterator = source.chunks()[Symbol.asyncIterator]()
      while (!closed) {
        await waitCapacity()
        if (closed) return
        if (delivered < produced) await drain()
        if (closed) return
        const result = await iterator.next()
        if (closed) return
        if (result.done && source.live === false) {
          await pipeline.flush?.()
          if (closed) return
          pipeline.close()
          pipeline = null
          await waitCapacity()
          if (closed) return
          const loader = owner
          loader._status = LoaderStatus.kComplete
          loader.onContentLengthKnown?.(produced)
          if (loader.active) loader.onComplete?.(loader.from, produced - 1)
          return
        }
        if (result.done) {
          const error = new Error('Live stream ended')
          error.code = 'STREAM_ENDED'
          throw error
        }
        if (result.value?.byteLength) await pipeline.push(result.value)
      }
    } catch (error) {
      fail(error)
    }
  }

  return class LiveLoader extends BaseLoader {
    constructor() {
      super(name)
      this._needStash = false
      this.active = false
    }

    open(_dataSource, range) {
      if (closed) throw new Error('Live source has been closed')
      this.from = Math.max(0, Number(range?.from) || 0)
      owner = this
      if (this.from > produced || this.from < (history[0]?.start ?? 0)) {
        fail(new Error('Live resume offset is outside buffered history'))
        return
      }
      delivered = this.from
      this.active = true
      this._status = started ? LoaderStatus.kBuffering : LoaderStatus.kConnecting
      wake()
      if (!started) {
        started = true
        void pump()
      } else if (delivered < produced) {
        void drain()
      }
    }

    abort() {
      this.active = false
      if (this._status !== LoaderStatus.kError) this._status = LoaderStatus.kIdle
    }

    destroy() {
      this.abort()
      if (!owner || owner === this) {
        owner = null
        queueMicrotask(() => {
          if (!owner) close()
        })
      }
      super.destroy()
    }
  }
}

export function createLiveTsLoader(mpegts, options = {}) {
  return buildLiveLoader(mpegts, { ...options, name: 'live-ts-loader' }, append => {
    if (options.videoTrack) return createTrackFilter(options.videoTrack, options.audioTrack, append)
    return { push: append, close() {} }
  })
}

export function createLiveRemuxAudioLoader(mpegts, options = {}) {
  const { videoTrack, audioTrack, onLoading, wasmBaseUrl } = options
  if (!videoTrack || !audioTrack) {
    throw new TypeError('Video and AC-3/E-AC-3 audio tracks are required')
  }
  return buildLiveLoader(mpegts, { ...options, name: 'live-remux-audio-loader' }, async append => {
    const mux = await createAudioRemuxer({
      videoTrack,
      audioTrack,
      onLoading,
      wasmBaseUrl,
      onData: append,
    })
    return {
      push: chunk => mux.push(chunk),
      flush: () => mux.flush(),
      close: () => mux.destroy(),
    }
  })
}
