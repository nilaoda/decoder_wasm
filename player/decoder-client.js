// Main-thread RPC client for player/decoder-worker.js.

function toTransferableBuffer(data) {
  if (data instanceof ArrayBuffer) {
    return data
  }
  const view = data instanceof Uint8Array
    ? data
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (
    view.byteOffset === 0
    && view.byteLength === view.buffer.byteLength
    && view.buffer instanceof ArrayBuffer
  ) {
    return view.buffer
  }
  return view.slice().buffer
}

export class DecoderWorkerClient {
  constructor(kind, { workerUrl, wasmBaseUrl, onLoading, ...options } = {}) {
    if (wasmBaseUrl) options.moduleOptions = { wasmBaseUrl: String(wasmBaseUrl) }
    this.worker = new Worker(workerUrl ?? new URL('./decoder-worker.js', import.meta.url), { type: 'module' })
    this.nextId = 1
    this.pending = new Map()
    this.recycled = []
    this.closed = false

    this.worker.onmessage = (event) => {
      const message = event.data
      const entry = this.pending.get(message.id)
      if (!entry) {
        return
      }
      this.pending.delete(message.id)
      if (message.ok) {
        entry.resolve(message)
      } else {
        const error = new Error(message.error || 'Decoder worker failed')
        error.code = message.code
        entry.reject(error)
      }
    }
    this.worker.onerror = (event) => {
      const error = new Error(event.message || 'Decoder worker crashed')
      this.#rejectAll(error)
      this.close()
    }

    this.ready = this.#request({ type: 'init', kind, options })
    onLoading?.(kind, this.ready)
  }

  #request(message, transfer = []) {
    if (this.closed) {
      return Promise.reject(new Error('Decoder worker is closed'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.worker.postMessage({ ...message, id }, transfer)
      this.pending.set(id, { resolve, reject })
    })
  }

  #rejectAll(error) {
    for (const entry of this.pending.values()) {
      entry.reject(error)
    }
    this.pending.clear()
  }

  recycle(frame) {
    if (this.recycled.length < 18) {
      for (const plane of frame.planes) this.recycled.push(plane.buffer)
    }
  }

  decode(data, pts = 0) {
    const buffer = toTransferableBuffer(data)
    if (this.recycled.length) {
      const recycled = this.recycled
      this.recycled = []
      return this.#request({ type: 'decode', data: buffer, pts, recycled }, [buffer, ...recycled])
    }
    return this.#request({ type: 'decode', data: buffer, pts }, [buffer])
  }

  reset() {
    return this.#request({ type: 'reset' })
  }

  flush() {
    return this.#request({ type: 'flush' })
  }

  benchmark(frames) {
    const transfer = []
    const items = frames.map((frame) => {
      const buffer = toTransferableBuffer(frame.data)
      transfer.push(buffer)
      return { data: buffer, pts: frame.pts ?? 0 }
    })
    return this.#request({ type: 'benchmark', frames: items }, transfer)
  }

  close() {
    if (this.closed) {
      return
    }
    this.closed = true
    this.recycled.length = 0
    try {
      this.worker.postMessage({ type: 'close' })
    } catch {
      // Worker may already be gone.
    }
    this.#rejectAll(new Error('Decoder worker is closed'))
    this.worker.terminate()
  }
}
