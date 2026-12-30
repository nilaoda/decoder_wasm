import { TsProbe } from './ts-utils.js'

const BLOCK_SIZE = 512 * 1024

export class TsSourceError extends Error {
  constructor(message, code, { cause, status } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'TsSourceError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

// A downstream sink or an AudioContext waiting for permission may never settle.
// Remove the abort listener after each operation, including on long live streams.
export function waitForResult(result, signal) {
  if (!signal) return result
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(result).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function asBytes(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw new TypeError('Expected Uint8Array or ArrayBuffer')
}

// Random-access readers use half-open intervals, just like Blob.slice().
export class RangeFile {
  constructor(size, readRange) {
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError('Invalid source size')
    this.size = size
    this.readRange = readRange
  }

  slice(start = 0, end = this.size) {
    const from = Math.max(0, Math.min(this.size, start))
    const to = Math.max(from, Math.min(this.size, end))
    return new RangeFile(to - from, (a, b, signal) => this.readRange(from + a, from + b, signal))
  }

  async arrayBuffer(signal) {
    if (!this.size) return new ArrayBuffer(0)
    signal?.throwIfAborted()
    const bytes = asBytes(await this.readRange(0, this.size, signal))
    signal?.throwIfAborted()
    if (bytes.length !== this.size) throw new Error('Short range read')
    return bytes.byteOffset || bytes.length !== bytes.buffer.byteLength ? bytes.slice().buffer : bytes.buffer
  }
}

// In auto mode a server may ignore Range and start sending a continuous
// stream. Hand that response to the caller without reading it to EOF.
export async function openHttpInput(url, { headers, signal, allowStream = false } = {}) {
  async function request(start, end, cancel, initial = false) {
    const fields = new Headers(headers)
    fields.set('Range', `bytes=${start}-${end - 1}`)
    let response = await fetch(url, { headers: fields, signal: cancel, cache: 'no-store' })
    if (allowStream && initial) {
      // A partial body without a CORS-visible range cannot be used as a file.
      // Start a plain GET so the recording is still playable to the end.
      const hiddenRange = response.status === 206 && !response.headers.has('Content-Range')
      if (hiddenRange || response.status === 416) {
        await response.body?.cancel()
        response = await fetch(url, { headers, signal: cancel, cache: 'no-store' })
      }
      if (response.status === 200 && response.body) {
        const size = Number(response.headers.get('Content-Length')) || null
        return { stream: response.body, size, live: !hiddenRange && !size }
      }
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '')
    if (response.status !== 206 || !match || +match[1] !== start || +match[2] !== Math.min(end, +match[3]) - 1) {
      await response.body?.cancel()
      if (allowStream && !response.ok) {
        throw new TsSourceError(`HTTP ${response.status}`, 'HTTP_ERROR', { status: response.status })
      }
      if (allowStream) {
        throw new TsSourceError('Invalid HTTP byte range', 'RANGE_ERROR')
      }
      throw new Error(`Expected HTTP 206 with a matching Content-Range, received ${response.status}`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length !== +match[2] - start + 1) throw new Error('Incomplete HTTP range')
    return { bytes, size: +match[3] }
  }

  const first = await request(0, BLOCK_SIZE, signal, true)
  if (first.stream) return first
  // Duration probing, first-PTS lookup and playback all overlap at the
  // beginning of the recording. Retain at most the 2 MiB duration probe.
  const prefixLimit = 2 * 1024 * 1024
  let prefix = first.bytes
  return new RangeFile(first.size, async (start, end, cancel) => {
    signal?.throwIfAborted()
    if (end <= prefix.length) return prefix.slice(start, end)
    const from = Math.max(start, prefix.length)
    const active = cancel && signal ? AbortSignal.any([signal, cancel]) : cancel ?? signal
    const result = await request(from, end, active)
    if (result.size !== first.size) throw new Error('Recording size changed')
    if (from <= prefix.length && end <= prefixLimit && end > prefix.length) {
      const extended = new Uint8Array(end)
      extended.set(prefix)
      extended.set(result.bytes, from)
      prefix = extended
      return prefix.slice(start, end)
    }
    if (start === from) return result.bytes
    const bytes = new Uint8Array(end - start)
    bytes.set(prefix.subarray(start, from))
    bytes.set(result.bytes, from - start)
    return bytes
  })
}

export async function* readChunks(file, { signal, blockSize = BLOCK_SIZE } = {}) {
  for (let position = 0; position < file.size; position += blockSize) {
    signal?.throwIfAborted()
    const part = file.slice(position, Math.min(file.size, position + blockSize))
    const data = await part.arrayBuffer(signal)
    signal?.throwIfAborted()
    yield new Uint8Array(data)
  }
}

export async function openTsSource(input, { live, sequential = false, headers, signal, maxProbeBytes = 16 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(maxProbeBytes) || maxProbeBytes < 188) throw new RangeError('Invalid probe limit')
  const controller = new AbortController()
  const cancel = controller.signal
  let file = null
  let reader = null
  let pending = []
  let probing = null
  let consumed = false

  function close(reason) {
    if (cancel.aborted) return
    controller.abort(reason)
    pending = []
    signal?.removeEventListener('abort', abort)
    if (reader) {
      reader.cancel(reason).catch(() => {})
      reader.releaseLock()
      reader = null
    }
  }
  const abort = () => close(signal.reason)
  signal?.throwIfAborted()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    if (typeof input === 'string' || input instanceof URL) {
      if (live || sequential) {
        let response
        try {
          response = await fetch(input, { headers, signal: cancel, cache: 'no-store' })
        } catch (error) {
          cancel.throwIfAborted()
          throw new TsSourceError('TS stream connection failed', 'CONNECTION_FAILED', { cause: error })
        }
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          throw new TsSourceError(`TS stream HTTP ${response.status}`, 'HTTP_ERROR', { status: response.status })
        }
        input = response.body
      } else {
        file = await openHttpInput(input, { headers, signal: cancel })
      }
    }
    if (input?.getReader) reader = input.getReader()
    else if (input instanceof Blob) file = input
    else if (input?.readRange) {
      file = new RangeFile(input.size, async (start, end, local) => {
        const active = local ? AbortSignal.any([cancel, local]) : cancel
        active.throwIfAborted()
        const bytes = await waitForResult(input.readRange(start, end, active), active)
        active.throwIfAborted()
        return bytes
      })
    }
    if (!file && !reader) throw new TypeError('Expected a URL, Blob, ReadableStream or range reader')
    cancel.throwIfAborted()
  } catch (error) {
    close(error)
    throw error
  }

  async function probe() {
    const parser = new TsProbe()
    let block
    let used = 0
    let bytesRead = 0
    while (bytesRead < maxProbeBytes) {
      cancel.throwIfAborted()
      let bytes
      if (file) {
        if (bytesRead >= file.size) break
        const end = Math.min(bytesRead + BLOCK_SIZE, maxProbeBytes, file.size)
        bytes = new Uint8Array(await file.slice(bytesRead, end).arrayBuffer(cancel))
      } else {
        const result = await reader.read()
        cancel.throwIfAborted()
        if (result.done) break
        bytes = asBytes(result.value)
        if (!bytes.length) continue
        // Keep the connection and replay all probed bytes, including this chunk's tail.
        if (bytes.length >= 65536) {
          pending.push(bytes)
          block = null
        } else {
          if (!block || used + bytes.length > block.length) {
            block = new Uint8Array(65536)
            pending.push(block)
            used = 0
          }
          block.set(bytes, used)
          used += bytes.length
          pending[pending.length - 1] = block.subarray(0, used)
        }
      }
      cancel.throwIfAborted()
      parser.push(bytes.subarray(0, maxProbeBytes - bytesRead))
      bytesRead += bytes.length
      if (parser.complete) break
    }
    const tracks = parser.getTracks()
    if (!tracks.length) throw new Error('No TS tracks found within probe limit')
    return { tracks, bytesRead, video: tracks.filter(t => t.kind === 'video'), audio: tracks.filter(t => t.kind === 'audio') }
  }

  return {
    live: live ?? (!file && !sequential),
    file,
    signal: cancel,
    close,
    async probe() {
      cancel.throwIfAborted()
      if (consumed && !probing) throw new Error('Stream already in use')
      probing ??= probe().catch(error => {
        close(error)
        throw error
      })
      return probing
    },
    async *chunks({ offset = 0, signal: local } = {}) {
      cancel.throwIfAborted()
      local?.throwIfAborted()
      if (!Number.isSafeInteger(offset) || offset < 0 || (file && offset > file.size)) {
        throw new RangeError('Invalid byte offset')
      }
      if (file) {
        const active = local ? AbortSignal.any([cancel, local]) : cancel
        yield* readChunks(file.slice(offset), { signal: active })
        return
      }
      if (consumed || offset) throw new Error('Sequential streams can only be read once from the start')
      consumed = true
      const stop = () => close(local.reason)
      local?.addEventListener('abort', stop, { once: true })
      try {
        if (probing) await probing
        for (const bytes of pending) {
          cancel.throwIfAborted()
          yield bytes
        }
        pending = []
        while (true) {
          cancel.throwIfAborted()
          const result = await reader.read()
          cancel.throwIfAborted()
          if (result.done) return
          if (result.value.byteLength) yield asBytes(result.value)
        }
      } finally {
        local?.removeEventListener('abort', stop)
        if (reader) {
          reader.cancel().catch(() => {})
          reader.releaseLock()
          reader = null
        }
      }
    },
  }
}
