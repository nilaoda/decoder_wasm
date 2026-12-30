// Reconnecting HTTP(S) MPEG-TS live source. Each connection probes PAT/PMT
// and replays the probed bytes, so probing and playback share one request.
import { openTsSource, TsSourceError } from './source.js'

const DEFAULT_RECONNECT = {
  minDelay: 500,
  maxDelay: 5000,
  factor: 2,
  stallTimeout: 8000,
  probeTimeout: 12000,
}

export class LiveSourceError extends Error {
  constructor(message, code, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'LiveSourceError'
    this.code = code
    if (details.status !== undefined) this.status = details.status
    if (details.info !== undefined) this.info = details.info
  }
}

export function redactUrl(value) {
  try {
    const url = new URL(String(value), globalThis.location?.href)
    const query = [...url.searchParams.entries()]
      .map(([key]) => `${encodeURIComponent(key)}=***`)
      .join('&')
    return `${url.protocol}//${url.host}${url.pathname}${query ? `?${query}` : ''}${url.hash ? '#***' : ''}`
  } catch {
    return '[无效地址]'
  }
}

function normalizeUrl(input) {
  let url
  try {
    url = new URL(String(input), globalThis.location?.href)
  } catch {
    throw new LiveSourceError('Invalid live stream URL', 'INVALID_URL')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LiveSourceError('Live stream URL must use http or https', 'INVALID_URL')
  }
  return url.href
}

function trackSignature(tracks) {
  return tracks
    .filter(track => track.kind === 'video' || track.kind === 'audio')
    .map(track => `${track.programNumber ?? ''}:${track.pid}:${track.kind}:${track.codec}`)
    .sort()
    .join('|')
}

function isFatal(error) {
  if (error?.code === 'LIVE_TRACKS_CHANGED') return true
  if (error?.code === 'HTTP_ERROR') {
    return error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429
  }
  return false
}

function normalizeError(error) {
  if (error instanceof LiveSourceError) return error
  if (error instanceof DOMException && error.name === 'AbortError') return error
  if (error instanceof TsSourceError) {
    return new LiveSourceError(error.message, error.code, {
      status: error.status,
      cause: error.cause ?? error,
    })
  }
  if (error?.name === 'AbortError') return error
  return new LiveSourceError(
    error instanceof Error ? error.message : String(error),
    'CONNECTION_FAILED',
    { cause: error },
  )
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function validateLimits(limits) {
  const { minDelay, maxDelay, factor, stallTimeout, probeTimeout } = limits
  const delays = [minDelay, maxDelay, stallTimeout, probeTimeout]
  if (delays.some(value => !Number.isFinite(value) || value < 0 || value > 2147483647)
      || maxDelay < minDelay || !Number.isFinite(factor) || factor < 1) {
    throw new RangeError('Invalid reconnect limits')
  }
}

export async function openLiveTsSource(input, options = {}) {
  const {
    headers,
    maxProbeBytes,
    reconnect = true,
    onStatus,
    stallTimeout,
    probeTimeout,
    minDelay,
    maxDelay,
    factor,
    signal,
  } = options
  signal?.throwIfAborted()
  const url = normalizeUrl(input)
  let initialStream = options.initialStream
  let reconnectEnabled = reconnect !== false
  const limits = {
    ...DEFAULT_RECONNECT,
    ...(typeof reconnect === 'object' && reconnect ? reconnect : {}),
  }
  if (stallTimeout !== undefined) limits.stallTimeout = stallTimeout
  if (probeTimeout !== undefined) limits.probeTimeout = probeTimeout
  if (minDelay !== undefined) limits.minDelay = minDelay
  if (maxDelay !== undefined) limits.maxDelay = maxDelay
  if (factor !== undefined) limits.factor = factor
  validateLimits(limits)

  const controller = new AbortController()
  const listeners = new Set()
  let closed = false
  let consumed = false
  let initialInfo = null
  let initialSignature = null
  let initialPromise = null
  let current = null
  let bytesReceived = 0
  let currentStatus = 'idle'

  function abortReason() {
    return controller.signal.reason ?? new DOMException('Aborted', 'AbortError')
  }

  function emitStatus(status, extra = {}) {
    if (closed) return
    currentStatus = status
    const event = { status, ...extra }
    try {
      onStatus?.(event)
    } catch {
      // Status observers must not break the stream.
    }
    for (const listener of [...listeners]) {
      try {
        listener({ type: 'status', ...event })
      } catch {
        // Ignore listener failures.
      }
    }
  }

  function emitEvent(event) {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // Ignore listener failures.
      }
    }
  }

  function closeConnection(connection, reason) {
    if (!connection) return
    connection.cleanup()
    try {
      connection.inner.close(reason)
    } catch {
      // Ignore close failures.
    }
    connection.conn.abort(reason)
  }

  function close(reason) {
    if (closed) return
    closed = true
    const value = reason ?? new DOMException('Stream closed', 'AbortError')
    signal?.removeEventListener('abort', onParentAbort)
    initialStream?.cancel(value).catch(() => {})
    initialStream = null
    closeConnection(current, value)
    current = null
    controller.abort(value)
    listeners.clear()
  }

  const onParentAbort = () => close(signal.reason)
  if (signal?.aborted) {
    close(signal.reason)
  } else {
    signal?.addEventListener('abort', onParentAbort, { once: true })
  }

  async function connect(attempt) {
    abortReasonThrow()
    if (attempt === 0) emitStatus('connecting', { attempt })
    abortReasonThrow()
    const conn = new AbortController()
    const abortFromParent = () => conn.abort(controller.signal.reason)
    controller.signal.addEventListener('abort', abortFromParent, { once: true })
    const cleanup = () => controller.signal.removeEventListener('abort', abortFromParent)
    // One deadline covers both waiting for HTTP headers and parsing PAT/PMT.
    const timer = limits.probeTimeout > 0 ? setTimeout(() => {
      conn.abort(new LiveSourceError('Live stream probe timed out', 'PROBE_TIMEOUT'))
    }, limits.probeTimeout) : null
    let inner = null
    try {
      const input = initialStream ?? url
      initialStream = null
      inner = await openTsSource(input, {
        live: true, headers, maxProbeBytes, signal: conn.signal,
      })
      controller.signal.throwIfAborted()
      emitStatus('probing', { attempt })
      const info = await inner.probe()
      conn.signal.throwIfAborted()
      if (initialSignature !== null && trackSignature(info.tracks) !== initialSignature) {
        throw new LiveSourceError('Live stream tracks changed', 'LIVE_TRACKS_CHANGED', { info })
      }
      return { inner, info, conn, cleanup }
    } catch (error) {
      cleanup()
      try {
        inner?.close(error)
      } catch {
        // Ignore close failures.
      }
      if (conn.signal.aborted) throw conn.signal.reason
      conn.abort(error)
      if (!inner || error instanceof LiveSourceError) throw normalizeError(error)
      throw new LiveSourceError('Live stream probe failed', 'PROBE_FAILED', { cause: error })
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function abortReasonThrow() {
    if (closed || controller.signal.aborted) {
      throw abortReason()
    }
  }

  async function readNext(iterator, connection) {
    if (!(limits.stallTimeout > 0)) return iterator.next()
    let timer = null
    try {
      return await Promise.race([
        iterator.next(),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new LiveSourceError('Live stream stalled', 'STALL_TIMEOUT')
            connection.conn.abort(error)
            reject(error)
          }, limits.stallTimeout)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function reconnectDelay(attempt) {
    return Math.min(limits.maxDelay, limits.minDelay * limits.factor ** (attempt - 1))
  }

  async function probe() {
    abortReasonThrow()
    if (consumed) throw new Error('Stream already in use')
    if (!initialPromise) {
      initialPromise = (async () => {
        try {
          const connection = await connect(0)
          if (closed) {
            closeConnection(connection, abortReason())
            throw abortReason()
          }
          current = connection
          initialInfo = connection.info
          initialSignature = trackSignature(initialInfo.tracks)
          return initialInfo
        } catch (error) {
          if (!closed) close(error)
          throw error
        }
      })()
    }
    return initialPromise
  }

  async function* chunks({ offset = 0, signal: local } = {}) {
    if (offset !== 0) throw new RangeError('Live streams only support offset 0')
    abortReasonThrow()
    if (local?.aborted) throw local.reason ?? new DOMException('Aborted', 'AbortError')
    if (consumed) throw new Error('Sequential streams can only be read once from the start')
    const stopLocal = () => close(local.reason)
    local?.addEventListener('abort', stopLocal, { once: true })
    let reading = false
    try {
      await probe()
      abortReasonThrow()
      if (consumed) throw new Error('Sequential streams can only be read once from the start')
      consumed = true
      reading = true
      let attempt = 0
      emitStatus('buffering', { reconnect: false })
      while (!closed) {
        abortReasonThrow()
        const connection = current
        if (!connection) return
        const startedAt = Date.now()
        try {
          const iterator = connection.inner.chunks()[Symbol.asyncIterator]()
          while (!closed) {
            const result = await readNext(iterator, connection)
            if (result.done) break
            if (closed) return
            bytesReceived += result.value.byteLength
            yield result.value
          }
          if (closed) return
          if (!reconnectEnabled) return
          throw new LiveSourceError('Live stream ended', 'STREAM_ENDED')
        } catch (error) {
          if (closed) throw abortReason()
          const normalized = normalizeError(error)
          closeConnection(connection, normalized)
          if (current === connection) current = null
          if (!reconnectEnabled || isFatal(normalized)) throw normalized
          if (Date.now() - startedAt >= 3000) attempt = 0
          let lastError = normalized
          while (!closed) {
            attempt += 1
            const delay = reconnectDelay(attempt)
            emitStatus('reconnecting', { attempt, delay, error: lastError })
            await sleep(delay, controller.signal)
            try {
              const next = await connect(attempt)
              if (closed) {
                closeConnection(next, abortReason())
                return
              }
              current = next
              emitEvent({ type: 'reconnect', info: next.info, attempt })
              emitStatus('buffering', { reconnect: true, attempt })
              break
            } catch (error) {
              if (controller.signal.aborted) throw abortReason()
              const mapped = normalizeError(error)
              if (isFatal(mapped)) throw mapped
              lastError = mapped
            }
          }
        }
      }
    } finally {
      local?.removeEventListener('abort', stopLocal)
      // A consumer may break out of for-await without calling close().
      if (reading) {
        closeConnection(current)
        current = null
        signal?.removeEventListener('abort', onParentAbort)
      }
    }
  }

  return {
    live: true,
    file: null,
    signal: controller.signal,
    redactedUrl: redactUrl(url),
    get status() {
      return currentStatus
    },
    get bytesReceived() {
      return bytesReceived
    },
    probe,
    chunks,
    close,
    setReconnect(value = true) {
      if (consumed) throw new Error('Cannot change reconnect after reading started')
      if (value && typeof value === 'object') {
        validateLimits({ ...limits, ...value })
        Object.assign(limits, value)
      }
      reconnectEnabled = value !== false
      return reconnectEnabled
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
