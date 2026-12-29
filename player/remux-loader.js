// mpegts.js adapter for seekable files. Only this adapter needs byte offset mapping.
import { readFirstPesTiming } from './ts-utils.js'
import { createAudioRemuxer } from './audio-remuxer.js'

export { isAacTranscodeSupported } from './audio-remuxer.js'

const TS_PACKET_SIZE = 188
const READ_CHUNK_SIZE = TS_PACKET_SIZE * 2048

export function createRemuxAudioLoader(mpegts, file, videoTrack, audioTrack, onLoading) {
  const { BaseLoader, LoaderStatus, LoaderErrors } = mpegts
  const videoPid = videoTrack.pid
  const shared = {
    offsetMap: [],
    audioCc: { cc: 0 },
    patCc: 0,
    pmtCc: 0,
    sourceOffset: 0,
  }

  return class RemuxAudioLoader extends BaseLoader {
    constructor(seekHandler, config) {
      super('remux-audio-loader')
      this.TAG = 'RemuxAudioLoader'
      this._seekHandler = seekHandler
      this._config = config
      this._needStash = false
      this._dataSource = null
      this._range = null
      this._aborted = false
      this._token = 0
      this._outputPosition = 0
      this._shared = shared
      this._activeCleanup = null
    }

    open(dataSource, range) {
      this.abort()
      this._dataSource = dataSource
      this._range = range || { from: 0, to: -1 }
      this._aborted = false
      const token = ++this._token
      const from = Math.max(0, this._range.from || 0)

      let resumeInputPosition = null
      const sharedMap = this._shared.offsetMap
      if (from > 0 && sharedMap.length > 0) {
        let bestIndex = -1
        for (let i = 0; i < sharedMap.length; i++) {
          const entry = sharedMap[i]
          if (entry.outEnd <= from && (bestIndex < 0 || entry.outEnd > sharedMap[bestIndex].outEnd)) {
            bestIndex = i
          }
        }
        if (bestIndex >= 0) {
          const best = sharedMap[bestIndex]
          resumeInputPosition = best.inputEnd
          this._shared.offsetMap = sharedMap.slice(0, bestIndex + 1)
          this._shared.audioCc.cc = best.audioCc ?? 0
        }
      }
      if (resumeInputPosition === null) {
        this._shared.offsetMap = []
        this._shared.audioCc.cc = 0
        this._shared.patCc = 0
        this._shared.pmtCc = 0
        this._shared.sourceOffset = 0
      }
      this._outputPosition = from
      this._status = LoaderStatus.kConnecting
      this.onContentLengthKnown?.(file.size)
      if (token !== this._token) return
      if (resumeInputPosition !== null && resumeInputPosition >= file.size) {
        this._status = LoaderStatus.kComplete
        this.onComplete?.(from, from - 1)
        return
      }
      this._status = LoaderStatus.kBuffering
      void this.#pump(token, from, resumeInputPosition)
    }

    abort() {
      this._aborted = true
      this._token += 1
      this._activeCleanup?.()
      this._activeCleanup = null
      if (this._status === LoaderStatus.kConnecting || this._status === LoaderStatus.kBuffering) {
        this._status = LoaderStatus.kIdle
      }
    }

    destroy() {
      this.abort()
      this._dataSource = null
      this._status = LoaderStatus.kIdle
      super.destroy()
    }

    async #pump(token, outputStart, resumeInputPosition) {
      const isCurrent = () => !this._aborted && this._token === token && this._status === LoaderStatus.kBuffering
      const controller = new AbortController()
      const cleanup = () => controller.abort()
      let firstVideoPts = null
      this._activeCleanup = cleanup
      try {
        const freshStart = resumeInputPosition === null
        if (freshStart) {
          // Align to TS packet boundary (standard files start at 0).
          const probe = new Uint8Array(await file.slice(0, 4 * TS_PACKET_SIZE).arrayBuffer(controller.signal))
          if (!isCurrent()) return
          let alignment = 0
          if (probe[0] !== 0x47) {
            for (let i = 0; i < TS_PACKET_SIZE; i++) {
              if (probe[i] === 0x47 && probe[i + TS_PACKET_SIZE] === 0x47 && probe[i + TS_PACKET_SIZE * 2] === 0x47) {
                alignment = i
                break
              }
            }
          }
          this._shared.sourceOffset = alignment
          const timing = await readFirstPesTiming(file, videoPid, { signal: controller.signal })
          firstVideoPts = timing?.pts ?? null
        }
        if (!isCurrent()) return

        let position = resumeInputPosition ?? this._shared.sourceOffset
        const remuxer = await createAudioRemuxer({
          videoTrack, audioTrack, firstVideoPts, onLoading,
          signal: controller.signal,
          counters: this._shared,
          resumed: !freshStart,
          onData: (data) => {
            if (!isCurrent()) return
            const start = this._outputPosition
            this._outputPosition += data.byteLength
            const offsets = this._shared.offsetMap
            offsets.push({ outEnd: this._outputPosition, inputEnd: position, audioCc: this._shared.audioCc.cc })
            if (offsets.length > 512) offsets.shift()
            this.onDataArrival?.(data.buffer, start, data.byteLength)
          },
        })
        while (isCurrent() && position < file.size) {
          const end = Math.min(file.size, position + READ_CHUNK_SIZE)
          const buffer = await file.slice(position, end).arrayBuffer(controller.signal)
          if (!isCurrent()) return
          position = end
          await remuxer.push(new Uint8Array(buffer))
          await new Promise(resolve => setTimeout(resolve, 2))
        }
        if (!isCurrent()) return
        await remuxer.flush()
        if (isCurrent()) {
          this._status = LoaderStatus.kComplete
          this.onComplete?.(outputStart, this._outputPosition - 1)
        }
      } catch (error) {
        if (isCurrent()) {
          this._status = LoaderStatus.kError
          this.onError?.(LoaderErrors.EXCEPTION, {
            code: -1,
            msg: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        if (this._activeCleanup === cleanup) {
          this._activeCleanup = null
          cleanup()
        }
      }
    }
  }
}
