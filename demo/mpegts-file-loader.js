// Read local File/Blob and HTTP RangeFile slices through the same mpegts.js loader.

export function createFileBlobLoader(mpegts, file) {
  const { BaseLoader, LoaderStatus, LoaderErrors } = mpegts

  return class FileBlobLoader extends BaseLoader {
    static isSupported() {
      return typeof File !== 'undefined' && typeof File.prototype.slice === 'function'
    }

    constructor(seekHandler, config) {
      super('file-blob-loader')
      this.TAG = 'FileBlobLoader'
      this._seekHandler = seekHandler
      this._config = config
      this._needStash = false
      this._dataSource = null
      this._range = null
      this._file = null
      this._total = 0
      this._position = 0
      this._controller = null
    }

    open(dataSource, range) {
      this._dataSource = dataSource
      this._range = range || { from: 0, to: -1 }
      this._controller?.abort()
      this._controller = new AbortController()

      const sourceFile = file || dataSource.file
      if (!sourceFile || typeof sourceFile.slice !== 'function') {
        this._status = LoaderStatus.kError
        this._onError?.(LoaderErrors.EXCEPTION, {
          code: -1,
          msg: 'FileBlobLoader requires a File or Blob',
        })
        return
      }

      this._file = sourceFile
      this._total = sourceFile.size
      this._position = Math.max(0, this._range.from || 0)
      this._status = LoaderStatus.kConnecting
      this._onContentLengthKnown?.(this._total)

      if (this._position >= this._total) {
        this._status = LoaderStatus.kComplete
        this._onComplete?.(this._range.from || 0, this._total - 1)
        return
      }

      this._status = LoaderStatus.kBuffering
      void this.#pump(this._controller.signal)
    }

    abort() {
      this._controller?.abort()
      if (this._status === LoaderStatus.kConnecting || this._status === LoaderStatus.kBuffering) {
        this._status = LoaderStatus.kIdle
      }
    }

    destroy() {
      this.abort()
      this._file = null
      this._dataSource = null
      this._status = LoaderStatus.kIdle
      super.destroy()
    }

    async #pump(signal) {
      // TS packets are 188 bytes; use a multiple of 188 per read and yield
      // between chunks so MSE/demuxer work and UI events can run.
      const chunkSize = 188 * 2048
      try {
        while (!signal.aborted && this._position < this._total) {
          const start = this._position
          const end = Math.min(start + chunkSize, this._total)
          const buffer = await this._file.slice(start, end).arrayBuffer(signal)
          if (signal.aborted) {
            return
          }
          this._position = end
          this.onDataArrival?.(buffer, start, end - (this._range.from || 0))
          await new Promise((resolve) => setTimeout(resolve, 8))
        }
        if (signal.aborted) {
          return
        }
        this._status = LoaderStatus.kComplete
        this.onComplete?.(this._range.from || 0, this._total - 1)
      } catch (error) {
        if (signal.aborted) {
          return
        }
        this._status = LoaderStatus.kError
        this.onError?.(LoaderErrors.EXCEPTION, {
          code: -1,
          msg: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
}
