import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import {
  createLiveRemuxAudioLoader, createLiveTsLoader, openLiveTsSource, redactUrl, TsProbe,
} from '../player/index.js'
import { buildTs } from './ts-builder.mjs'

const audioTs = buildTs({ frames: [new Uint8Array(512)], streamType: 0x04 })
const ac3Ts = buildTs({ frames: [new Uint8Array(512)], streamType: 0x81 })

async function listen(t, handler) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${server.address().port}/live`
}

function waitFor(predicate, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() - started > timeout) {
        clearInterval(timer)
        reject(new Error('Timed out waiting for condition'))
      }
    }, 10)
  })
}

test('live source probes once per connection, replays bytes and reconnects in place', async t => {
  assert.equal(
    redactUrl('https://example.com/live.ts?token=secret&user=alice#frag'),
    'https://example.com/live.ts?token=***&user=***#***',
  )
  let requests = 0
  const url = await listen(t, (req, res) => {
    requests++
    res.writeHead(200, { 'Content-Type': 'video/mp2t' })
    if (requests === 1) {
      res.end(audioTs)
    } else {
      res.write(audioTs)
    }
  })
  const statuses = []
  const events = []
  const source = await openLiveTsSource(url, {
    onStatus: event => statuses.push(event.status),
    reconnect: { minDelay: 10, maxDelay: 20, stallTimeout: 0 },
  })
  source.subscribe(event => events.push(event.type))
  const info = await source.probe()
  assert.equal(info.audio[0].codec, 'mpeg-audio')
  const received = []
  const iterator = source.chunks()[Symbol.asyncIterator]()
  while (Buffer.concat(received.map(chunk => Buffer.from(chunk))).length < audioTs.length * 2) {
    const result = await iterator.next()
    assert.equal(result.done, false)
    received.push(result.value)
  }
  assert.ok(requests >= 2)
  assert.ok(source.bytesReceived >= audioTs.length * 2)
  assert.ok(statuses.includes('connecting'))
  assert.ok(statuses.includes('probing'))
  assert.ok(statuses.includes('buffering'))
  assert.ok(statuses.includes('reconnecting'))
  assert.deepEqual(events.filter(type => type === 'reconnect'), ['reconnect'])
  assert.deepEqual(Buffer.concat(received.slice(0, 2).map(chunk => Buffer.from(chunk))), Buffer.concat([Buffer.from(audioTs), Buffer.from(audioTs)]))
  source.close()
  const tail = await iterator.next()
  assert.equal(tail.done, true)
})

test('live probe deadline includes HTTP headers and consumers release the connection', { timeout: 5000 }, async t => {
  let requests = 0
  let closed = 0
  const url = await listen(t, (req, res) => {
    requests++
    res.on('close', () => closed++)
    if (requests === 3) res.write(audioTs)
  })
  const stalled = await openLiveTsSource(url, { probeTimeout: 300 })
  await assert.rejects(stalled.probe(), { code: 'PROBE_TIMEOUT' })
  await waitFor(() => closed === 1)

  const pending = await openLiveTsSource(url)
  const controller = new AbortController()
  const first = pending.chunks({ signal: controller.signal }).next()
  await waitFor(() => requests === 2)
  controller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  await waitFor(() => closed === 2)

  const source = await openLiveTsSource(url)
  const reader = source.chunks()
  assert.equal((await reader.next()).done, false)
  await reader.return()
  await waitFor(() => closed === 3)
})

test('live source reconnects after a stalled connection', { timeout: 5000 }, async t => {
  let requests = 0
  const url = await listen(t, (req, res) => {
    requests++
    res.writeHead(200, { 'Content-Type': 'video/mp2t' })
    res.write(audioTs)
    // Keep the first connection open without sending more data.
    if (requests > 1) res.end()
  })
  const statuses = []
  const source = await openLiveTsSource(url, {
    stallTimeout: 120,
    reconnect: { minDelay: 10, maxDelay: 20 },
    onStatus: event => statuses.push(event),
  })
  await source.probe()
  const iterator = source.chunks()[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  const secondPromise = iterator.next()
  const second = await secondPromise
  assert.equal(second.done, false)
  assert.equal(requests, 2)
  assert.ok(statuses.some(event => event.status === 'reconnecting'))
  source.close()
  const tail = await iterator.next()
  assert.equal(tail.done, true)
})

test('live source reports changed tracks and treats 4xx as fatal', async t => {
  let requests = 0
  const changedUrl = await listen(t, (req, res) => {
    requests++
    res.writeHead(200, { 'Content-Type': 'video/mp2t' })
    res.end(requests === 1 ? audioTs : ac3Ts)
  })
  const source = await openLiveTsSource(changedUrl, {
    reconnect: { minDelay: 10, maxDelay: 20, stallTimeout: 0 },
  })
  await source.probe()
  const iterator = source.chunks()[Symbol.asyncIterator]()
  const first = await iterator.next()
  assert.equal(first.done, false)
  await assert.rejects(iterator.next(), error => error.code === 'LIVE_TRACKS_CHANGED'
    && error.info.audio[0].codec === 'ac3')

  let missingRequests = 0
  const missingUrl = await listen(t, (req, res) => {
    missingRequests++
    res.writeHead(404)
    res.end('missing')
  })
  const missing = await openLiveTsSource(missingUrl, {
    reconnect: { minDelay: 10, maxDelay: 20 },
  })
  await assert.rejects(missing.probe(), error => error.code === 'HTTP_ERROR' && error.status === 404)
  assert.equal(missingRequests, 1)
})

test('closing a live source cancels an in-flight reconnect wait', async t => {
  let requests = 0
  const url = await listen(t, (req, res) => {
    requests++
    if (requests === 1) {
      res.writeHead(200, { 'Content-Type': 'video/mp2t' })
      res.end(audioTs)
    } else {
      res.writeHead(503)
      res.end()
    }
  })
  const source = await openLiveTsSource(url, {
    reconnect: { minDelay: 300, maxDelay: 300, stallTimeout: 0 },
  })
  await source.probe()
  const iterator = source.chunks()[Symbol.asyncIterator]()
  let received = 0
  while (received < audioTs.length) {
    const result = await iterator.next()
    assert.equal(result.done, false)
    received += result.value.byteLength
  }
  const waiting = iterator.next()
  await waitFor(() => source.status === 'reconnecting')
  source.close()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(requests, 1)
})

test('live loaders deliver continuous offsets and replay after pause', { timeout: 10000 }, async t => {
  const ts = buildTs({
    frames: Array.from({ length: 24 }, () => new Uint8Array(700)),
    streamType: 0x1b,
    framesPerPes: 1,
  })
  const url = await listen(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' })
    res.write(ts)
  })
  const source = await openLiveTsSource(url, { reconnect: false })
  const info = await source.probe()
  const videoTrack = info.video[0]
  const audioTrack = { pid: 0x102, codec: 'ac3' }
  const mpegts = {
    BaseLoader: class {
      constructor(type) { this.type = type }
      destroy() {}
    },
    LoaderStatus: { kIdle: 0, kConnecting: 1, kBuffering: 2, kComplete: 3, kError: 4 },
    LoaderErrors: { EXCEPTION: 'Exception' },
  }
  const Loader = createLiveTsLoader(mpegts, { source })
  const loader = new Loader()
  const received = []
  let delivered = 0
  loader.onDataArrival = (data, start, length) => {
    received.push({ start, length, data: data.slice() })
    delivered += data.byteLength
  }
  loader.onError = (type, info) => assert.fail(`${type}: ${info.msg}`)
  loader.open({}, { from: 0 })
  await waitFor(() => delivered >= ts.length)
  assert.equal(received[0].start, 0)
  let offset = 0
  for (const item of received) {
    assert.equal(item.start, offset)
    offset += item.data.byteLength
    assert.equal(item.length, offset)
  }
  loader.abort()
  const beforeReplay = received.length
  const replacement = new Loader()
  replacement.onDataArrival = loader.onDataArrival
  replacement.onError = loader.onError
  loader.destroy()
  replacement.open({}, { from: 188 })
  await waitFor(() => delivered >= ts.length * 2 - 188)
  const replay = received.slice(beforeReplay)
  assert.equal(replay[0].start, 188)
  assert.deepEqual(
    Buffer.concat(replay.map(item => Buffer.from(item.data))),
    Buffer.from(ts.subarray(188)),
  )
  assert.equal(source.signal.aborted, false)
  replacement.destroy()
  await waitFor(() => source.signal.aborted)

  const remuxSource = await openLiveTsSource(await listen(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' })
    res.write(ts)
  }), { reconnect: false })
  const remuxInfo = await remuxSource.probe()
  const RemuxLoader = createLiveRemuxAudioLoader(mpegts, {
    source: remuxSource,
    videoTrack: remuxInfo.video[0],
    audioTrack,
  })
  const remux = new RemuxLoader()
  const output = []
  let outputBytes = 0
  remux.onDataArrival = (data, start, length) => {
    assert.equal(start, outputBytes)
    output.push(Buffer.from(data))
    outputBytes += data.byteLength
    assert.equal(length, outputBytes)
  }
  remux.onError = (type, info) => assert.fail(`${type}: ${info.msg}`)
  remux.open({}, { from: 0 })
  await waitFor(() => outputBytes >= 188 * 20)
  const probe = new TsProbe()
  probe.push(Buffer.concat(output))
  assert.deepEqual(probe.getTracks().map(track => track.codec), ['h264', 'aac'])
  remux.destroy()
  assert.equal(videoTrack.pid, remuxInfo.video[0].pid)
})
