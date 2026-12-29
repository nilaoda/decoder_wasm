// mpegts.js adapter for seekable TS sources. The loader is short-lived, but
// PES assembly, PCM left over from downmixing and AAC delay span range reads.
import { readFirstPesTiming } from './ts-utils.js'
import { createAudioRemuxer } from './audio-remuxer.js'

export { isAacTranscodeSupported } from './audio-remuxer.js'

const READ_CHUNK_SIZE = 188 * 2048

export function createRemuxAudioLoader(mpegts, file, videoTrack, audioTrack, onLoading) {
  const { BaseLoader, LoaderStatus, LoaderErrors } = mpegts
  const handoffs = new WeakMap()

  async function createStream(signal) {
    const timing = await readFirstPesTiming(file, videoTrack.pid, { signal })
    signal.throwIfAborted()
    const stream = {
      position: 0,
      outputEnd: 0,
      lastOutput: new Uint8Array(0),
      pending: null,
      finished: false,
    }
    // A request abort cancels just the read. Only retiring the entire stream
    // should close the decoder and encoder.
    stream.mux = await createAudioRemuxer({
      videoTrack, audioTrack, firstVideoPts: timing?.pts, onLoading,
      onData(data) {
        stream.lastOutput = data
        stream.outputEnd += data.byteLength
      },
    })
    return stream
  }

  return class RemuxAudioLoader extends BaseLoader {
    constructor() {
      super('remux-audio-loader')
      this._needStash = false
      this._request = null
      this._stream = null
      this._dataSource = null
    }

    open(dataSource, range) {
      this.abort()
      const from = Math.max(0, range?.from ?? 0)
      const previous = this._stream ?? handoffs.get(dataSource)
      handoffs.delete(dataSource)
      // mpegts.js may rewind to the beginning of its unconsumed stash.
      // Older offsets require a deterministic replay from the beginning.
      const resume = previous && from > 0 && from <= previous.outputEnd
        && from >= previous.outputEnd - previous.lastOutput.length
      this._stream = resume ? previous : null
      if (!resume) previous?.mux.destroy()
      this._dataSource = dataSource
      this._request = new AbortController()
      this._status = LoaderStatus.kConnecting
      void this.#pump(this._request.signal, from)
    }

    abort() {
      this._request?.abort()
      this._request = null
      this._status = LoaderStatus.kIdle
    }

    destroy() {
      this.abort()
      const stream = this._stream
      const source = this._dataSource
      if (stream) {
        // IOController destroys and reopens synchronously on lazy-load resume.
        // If no replacement claims this stream, this is a real teardown.
        handoffs.set(source, stream)
        queueMicrotask(() => {
          if (handoffs.get(source) !== stream) return
          handoffs.delete(source)
          stream.mux.destroy()
        })
      }
      this._stream = null
      this._dataSource = null
      super.destroy()
    }

    async #pump(signal, from) {
      try {
        const stream = this._stream ?? await createStream(signal)
        if (signal.aborted) {
          stream.mux.destroy()
          return
        }
        this._stream = stream
        this._status = LoaderStatus.kBuffering
        let cursor = from
        while (!signal.aborted) {
          // Finish any push started by the previous request before dispatching
          // output. A loader callback can itself synchronously pause input.
          if (stream.pending) await stream.pending
          if (signal.aborted) return
          if (cursor < stream.outputEnd) {
            const start = cursor
            const bytes = stream.lastOutput.slice(start - stream.outputEnd)
            cursor = stream.outputEnd
            this.onDataArrival?.(bytes.buffer, start, cursor - from)
            if (signal.aborted) return
          }
          if (stream.finished) {
            this._status = LoaderStatus.kComplete
            this._stream = null
            stream.mux.destroy()
            this.onContentLengthKnown?.(stream.outputEnd)
            if (!signal.aborted) this.onComplete?.(from, cursor - 1)
            return
          }

          if (stream.position < file.size) {
            const end = Math.min(file.size, stream.position + READ_CHUNK_SIZE)
            const buffer = await file.slice(stream.position, end).arrayBuffer(signal)
            if (signal.aborted) return
            stream.position = end
            stream.pending = stream.mux.push(buffer)
          } else {
            stream.finished = true
            stream.pending = stream.mux.flush()
          }
        }
      } catch (error) {
        if (signal.aborted) return
        this._stream?.mux.destroy()
        this._stream = null
        this._status = LoaderStatus.kError
        this.onError?.(LoaderErrors.EXCEPTION, {
          code: -1,
          msg: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
}
