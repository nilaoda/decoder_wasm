import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { buildTs } from './ts-builder.mjs'
import { splitFrames } from '../src/audio-frames.js'

async function openDemo(t, options) {
  const server = spawn(process.execPath, ['scripts/serve-demo.mjs'], {
    env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  t.after(() => server.kill())
  const url = await new Promise((resolve, reject) => {
    server.on('exit', () => reject(new Error('Demo server exited before startup')))
    let output = ''
    server.stdout.on('data', chunk => {
      output += chunk
      const match = output.match(/http:\/\/localhost:\d+\/demo\//)
      if (match) resolve(match[0].replace('localhost', '127.0.0.1'))
    })
  })
  const browser = await chromium.launch({
    channel: process.env.CHROME_BIN ? undefined : 'chrome',
    executablePath: process.env.CHROME_BIN,
    args: ['--enable-unsafe-swiftshader'],
  })
  t.after(() => browser.close())
  const page = await browser.newPage(options)
  page.setDefaultTimeout(10000)
  return { page, url }
}

async function startLiveServer(t, ts, { duration, dropAfterMs = 0, dropFrom = 1, dropCount = 0 } = {}) {
  const data = Buffer.from(ts)
  const usable = Math.floor(data.length / 188) * 188
  const bitrate = usable / duration
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    const connection = requests
    res.writeHead(200, {
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    })
    let position = 0
    let sent = 0
    const startedAt = Date.now()
    let stopped = false
    let timer = null
    let dropTimer = null
    const close = () => {
      stopped = true
      if (timer) clearTimeout(timer)
      if (dropTimer) clearTimeout(dropTimer)
    }
    res.on('close', close)
    if (dropAfterMs > 0 && connection >= dropFrom
      && (dropCount === 0 || connection < dropFrom + dropCount)) {
      dropTimer = setTimeout(() => {
        close()
        res.destroy()
      }, dropAfterMs)
    }
    const chunkSize = Math.max(188, Math.floor((bitrate * 0.03) / 188) * 188)
    function pump() {
      if (stopped || res.destroyed) return
      if (sent > 0) {
        const wait = startedAt + (sent / bitrate) * 1000 - Date.now()
        if (wait > 2) {
          timer = setTimeout(pump, wait)
          return
        }
      }
      const length = Math.min(chunkSize, usable - position)
      const chunk = data.subarray(position, position + length)
      position = (position + length) % usable
      sent += length
      if (!res.write(chunk)) {
        res.once('drain', pump)
        return
      }
      timer = setTimeout(pump, 0)
    }
    pump()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return {
    url: `http://127.0.0.1:${server.address().port}/live.ts`,
    get requests() {
      return requests
    },
  }
}

test('Offline WASM playback renders video, seeks, stops and releases its workers', { timeout: 45000 }, async (t) => {
  const ts = execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '6', '-c:v', 'mpeg2video', '-g', '12', '-c:a', 'ac3', '-f', 'mpegts', 'pipe:1',
  ], { maxBuffer: 4 * 1024 * 1024 })
  const { page, url } = await openDemo(t)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
  await page.context().setOffline(true)
  await page.reload()
  assert.equal(await page.evaluate(() => crossOriginIsolated), true)
  const modules = await page.evaluate(async () => {
    const cache = await caches.open((await caches.keys())[0])
    return (await cache.keys()).filter(request => request.url.endsWith('.wasm.gz')).length
  })
  assert.equal(modules, 9)
  // Chrome lacks the iOS audio session policy. Exercise its lifetime across
  // playback, worker replacement on seek, and stop using the real audio graph.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'audioSession', { value: { type: 'auto' } })
  })
  const audioSessionType = () => page.evaluate(() => navigator.audioSession.type)
  await page.setInputFiles('#fileInput', { name: 'test.ts', mimeType: 'video/mp2t', buffer: ts })
  await page.selectOption('#engineSelect', 'wasm')
  await page.selectOption('#deinterlaceSelect', 'force')
  await page.click('#btnPlay')
  await page.waitForFunction(() => document.querySelector('#playerOverlay').textContent.includes('160×120'))
  // A fast decoder still delivers 25 pictures per second to a paced queue.
  // The two field submissions per picture count only towards render rate.
  await page.waitForFunction(() => {
    const decoded = Number(document.querySelector('#decodeRate').textContent)
    const rendered = Number(document.querySelector('#renderRate').textContent)
    return decoded >= 22 && decoded <= 28 && rendered >= 44 && rendered <= 56
  })
  assert.equal(page.workers().length, 2)
  assert.equal(await audioSessionType(), 'playback')
  await page.click('#btnPause')
  await page.waitForFunction(() => document.querySelector('#btnPause').textContent === '继续')
  const oldWorkers = page.workers().map(worker => once(worker, 'close'))
  await page.locator('#seekBar').fill('2')
  await Promise.all(oldWorkers)
  await page.waitForFunction(() => document.querySelector('#btnPause').textContent === '继续'
    && !document.querySelector('#seekBar').disabled)
  await page.click('#btnPause')
  await page.waitForFunction(() => document.querySelector('#playerOverlay').textContent.includes('160×120'))
  assert.equal(page.workers().length, 2)
  assert.equal(await audioSessionType(), 'playback')
  const stopped = page.workers().map(worker => once(worker, 'close'))
  await page.click('#btnStop')
  await Promise.all(stopped)
  assert.equal(page.workers().length, 0)
  assert.equal(await audioSessionType(), 'auto')

  // Probe succeeded but the worker cannot load its module. The SDK owns
  // the live reader even before the first playback read.
  const failed = await page.evaluate(async bytes => {
    const { createPlayer } = await import('../player/index.js')
    let cancelled = 0
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(bytes)) },
      cancel() { cancelled++ },
    })
    const player = await createPlayer({
      source: stream,
      canvas: document.createElement('canvas'),
      wasmBaseUrl: new URL('./missing/', location.href),
    })
    try {
      await player.play()
      return null
    } catch {
      return { cancelled, locked: stream.locked }
    } finally {
      player.destroy()
    }
  }, [...ts.subarray(0, 188 * 16)])
  assert.deepEqual(failed, { cancelled: 1, locked: false })
  assert.deepEqual(errors, [])
})

test('HLG adapts highlights to the display and redraws a paused frame', async t => {
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  const pixels = await page.evaluate(async () => {
    const { createVideoRenderer } = await import('../player/yuv-renderer.js')
    const display = new EventTarget()
    display.matches = false
    const matchMedia = window.matchMedia.bind(window)
    window.matchMedia = query => query === '(dynamic-range: high)' ? display : matchMedia(query)
    const canvas = document.createElement('canvas')
    const renderer = await createVideoRenderer(canvas)
    try {
      const plane = (size, value) => ({
        width: size, height: size, data: new Uint16Array(size * size).fill(value),
      })
      renderer.render({
        width: 4, height: 4, bitDepth: 10,
        colorSpace: { colourDescription: true, primaries: 9, matrix: 8, transfer: 14 },
        planes: [plane(4, 764), plane(2, 510), plane(2, 534)],
      })
      if (renderer.backend !== 'webgpu' || !renderer.hdrMode) return null
      const output = document.createElement('canvas').getContext('2d')
      function sample() {
        output.drawImage(canvas, 0, 0)
        return [...output.getImageData(1, 1, 1, 1).data]
      }
      const sdr = sample()
      display.matches = true
      display.dispatchEvent(new Event('change'))
      const hdr = sample()
      renderer.hlgBrightness = 'sdr'
      renderer.redrawHlg()
      return { sdr, hdr, manual: sample() }
    } finally {
      window.matchMedia = matchMedia
      renderer.dispose()
    }
  })
  if (!pixels) return t.skip('requires an extended WebGPU canvas')
  const [red, green, blue] = pixels.sdr
  assert.ok(red > blue && blue > green && green > 200 && green < 245, pixels.sdr.join(','))
  assert.ok(pixels.hdr[1] > green)
  assert.deepEqual(pixels.manual, pixels.sdr)
})

test('Packed AVS2 matches padded planar YUV at native and reduced canvas sizes', async t => {
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  const result = await page.evaluate(async () => {
    const { createVideoRenderer } = await import('../player/yuv-renderer.js')
    const { loadAvs2SingleDecoder } = await import('../src/avs2-single-decoder.js')
    const canvas = document.createElement('canvas')
    const renderer = await createVideoRenderer(canvas)
    try {
      if (renderer.backend !== 'webgpu') return null
      const { module } = await loadAvs2SingleDecoder()
      const width = 48
      const height = 24
      const pitch = 64
      const bytes = pitch * height * 2
      const y = module._malloc(bytes * 3)
      const u = y + bytes
      const v = u + bytes / 4
      const out = v + bytes / 4
      const data = new Uint16Array(module.HEAPU8.buffer, y, bytes * 3 / 4)
      for (let i = 0; i < data.length; i++) data[i] = (i * 109 + 71) % 1024
      module._avs2w_pack_420(out, y, u, v, pitch, pitch / 2, width, height / 2)
      const plane = (ptr, width, height, stride) => ({
        width, height, stride, data: module.HEAPU8.slice(ptr, ptr + height * stride),
      })
      const planar = [
        plane(y, width, height, pitch * 2),
        plane(u, width / 2, height / 2, pitch),
        plane(v, width / 2, height / 2, pitch),
      ]
      const packed = [plane(out, width / 2, height / 2, width * 4)]
      module._free(y)
      const context = document.createElement('canvas').getContext('2d')
      function render(planes) {
        renderer.render({ width, height, bitDepth: 10, planes, packed420: planes === packed })
        context.drawImage(canvas, 0, 0)
        return context.getImageData(0, 0, canvas.width, canvas.height).data
      }
      return [width, width / 2, width / 3].map(limit => {
        renderer.setCanvasLimit(limit)
        const reference = render(planar)
        const actual = render(packed)
        return reference.some(value => value > 0 && value < 255)
          && actual.every((value, i) => value === reference[i])
      })
    } finally {
      renderer.dispose()
    }
  })
  if (!result) return t.skip('requires WebGPU')
  assert.deepEqual(result, [true, true, true])
})

test('SDK canvas limits apply on open and redraw a paused frame', async t => {
  const ts = execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25',
    '-t', '2', '-c:v', 'mpeg2video', '-f', 'mpegts', 'pipe:1',
  ])
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  const sizes = await page.evaluate(async bytes => {
    const { createPlayer } = await import('../player/index.js')
    const canvas = document.createElement('canvas')
    const size = () => [canvas.width, canvas.height]
    const player = await createPlayer({ canvas, canvasLimit: 128, renderBackend: 'webgl2' })
    try {
      await player.open(new Blob([new Uint8Array(bytes)]))
      await player.play()
      for (let i = 0; i < 120 && canvas.width === 300; i++) {
        await new Promise(requestAnimationFrame)
      }
      player.pause()
      const initial = size()
      player.setCanvasLimit(64)
      const reduced = size()
      player.setCanvasLimit(Infinity)
      return [initial, reduced, size()]
    } finally {
      player.destroy()
    }
  }, [...ts])
  assert.deepEqual(sizes, [[96, 72], [48, 36], [160, 120]])
})

test('Default video backend falls back when WebGPU has no adapter', async t => {
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  assert.equal(await page.inputValue('#renderBackendSelect'), 'webgpu')
  const results = await page.evaluate(async () => {
    const { createPlayer } = await import('../player/index.js')
    let requests = 0
    Object.defineProperty(navigator, 'gpu', {
      value: { async requestAdapter() { requests++; return null } },
    })
    const warnings = []
    for (const renderBackend of [undefined, 'webgl2']) {
      const canvas = document.createElement('canvas')
      const player = await createPlayer({
        canvas, renderBackend, videoTrack: { codec: 'mpeg2', pid: 256 },
        onWarning: event => warnings.push(event.code),
      })
      player.destroy()
    }
    return { requests, warnings }
  })
  assert.deepEqual(results, { requests: 1, warnings: ['webgpu-fallback'] })
})

test('Playback skips an invalid AC-3 packet and schedules the following audio', { timeout: 20000 }, async t => {
  const audio = execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '1', '-c:a', 'ac3', '-f', 'ac3', 'pipe:1',
  ])
  const frames = splitFrames(audio, 'ac3').frames.map(frame => frame.data)
  frames[0].fill(0, 6) // Preserve the sync word and frame length.
  const ts = buildTs({ frames, streamType: 0x81 })
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  const result = await page.evaluate(async bytes => {
    const { createPlayer } = await import('../player/index.js')
    const warnings = []
    let scheduled = 0
    const done = Promise.withResolvers()
    const player = await createPlayer({
      source: new Blob([new Uint8Array(bytes)]),
      onWarning: event => warnings.push(event.code),
      onStats: stats => { scheduled = stats.audioFrames },
      onStateChange: state => { if (state.status === 'ended') done.resolve() },
      onError: done.reject,
    })
    try {
      await player.play()
      await done.promise
      return { warnings, scheduled }
    } finally {
      player.destroy()
    }
  }, [...ts])
  assert.deepEqual(result.warnings, ['audio-frame-skipped'])
  assert.ok(result.scheduled > 0)
})

test('Threaded AVS2 playback recycles pictures across pause and resume', {
  skip: !process.env.AVS2_SAMPLE_TS && 'set AVS2_SAMPLE_TS to a playable recording',
  timeout: 45000,
}, async t => {
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  await page.setInputFiles('#fileInput', process.env.AVS2_SAMPLE_TS)
  await page.waitForFunction(() => !document.querySelector('#threadsSelect').disabled)
  assert.equal(await page.inputValue('#threadsSelect'), 'auto')
  await page.selectOption('#threadsSelect', '4')
  await page.selectOption('#avs2ModeSelect', 'skip')
  await page.click('#btnPlay')
  await page.waitForFunction(() => {
    const timing = document.querySelector('#frameTiming')
    return !timing.hidden && !timing.textContent.includes('—')
      && document.querySelector('#playbackStatus').textContent.includes('4 线程·跳帧')
  })
  await page.click('#btnPause')
  await page.waitForFunction(() => document.querySelector('#btnPause').textContent === '继续')
  const before = await page.locator('#playerInfo').evaluate(element =>
    Number(element.textContent.match(/渲染 (\d+)/)[1]))
  await page.click('#btnPause')
  await page.waitForFunction(previous => {
    const current = document.querySelector('#playerInfo').textContent
    return Number(current.match(/渲染 (\d+)/)?.[1]) > previous + 6
  }, before)
  await page.click('#btnStop')
})

test('MSE lazy loading preserves AAC timestamps across automatic range resumes', { timeout: 40000 }, async t => {
  const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg'
  const encoders = execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  if (!encoders.includes('libx264')) return t.skip('requires FFmpeg with libx264')
  const ts = execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '12', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25',
    '-c:a', 'eac3', '-f', 'mpegts', 'pipe:1',
  ], { maxBuffer: 8 * 1024 * 1024 })
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  await page.route('**/recording.ts', route => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range)
    const end = Math.min(Number(to) + 1, ts.length)
    return route.fulfill({
      status: 206,
      headers: { 'Content-Range': `bytes ${from}-${end - 1}/${ts.length}` },
      body: ts.subarray(Number(from), end),
    })
  })

  const result = await page.evaluate(async () => {
    const sdk = await import('../player/index.js')
    const url = new URL('recording.ts', location.href).href
    const source = await sdk.openTsSource(url)
    const { video: [videoTrack], audio: [audioTrack] } = await source.probe()
    const Loader = sdk.createRemuxAudioLoader(mpegts, source.file, videoTrack, audioTrack)
    let opens = 0
    const pts = []
    const parser = new sdk.TsStreamParser({
      audioPid: audioTrack.pid, audioCodec: 'aac', onAudio: frame => pts.push(frame.pts),
    })
    class ObservedLoader extends Loader {
      open(dataSource, range) {
        opens++
        const deliver = this.onDataArrival
        this.onDataArrival = (bytes, start, length) => {
          parser.push(bytes)
          deliver(bytes, start, length)
        }
        super.open(dataSource, range)
      }
    }
    const video = document.createElement('video')
    video.muted = true
    document.body.append(video)
    const player = mpegts.createPlayer({ type: 'mse', isLive: false, url }, {
      enableWorker: false, lazyLoad: true, lazyLoadMaxDuration: 2,
      lazyLoadRecoverDuration: 0.5, autoCleanupSourceBuffer: true, customLoader: ObservedLoader,
    })
    try {
      const ended = new Promise((resolve, reject) => {
        video.onended = resolve
        player.on(mpegts.Events.ERROR, (type, detail) => reject(new Error(`${type}: ${detail}`)))
      })
      player.attachMediaElement(video)
      player.load()
      await video.play()
      await ended
      parser.flush()
      return {
        opens, ranges: video.buffered.length, time: video.currentTime, frames: pts.length,
        continuous: pts.every((value, i) => !i || value - pts[i - 1] === 1920),
      }
    } finally {
      player.destroy()
      source.close()
    }
  })
  assert.ok(result.opens >= 3)
  assert.equal(result.ranges, 1)
  assert.ok(result.time >= 11.9)
  assert.ok(result.frames >= 560 && result.continuous)
})

test('Live WASM stream probes and plays on one connection, reconnects and stops cleanly', { timeout: 60000 }, async (t) => {
  const ts = execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '6', '-c:v', 'mpeg2video', '-g', '12', '-c:a', 'ac3', '-f', 'mpegts', 'pipe:1',
  ], { maxBuffer: 4 * 1024 * 1024 })
  const live = await startLiveServer(t, ts, { duration: 6, dropAfterMs: 3500, dropCount: 1 })
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.evaluate(() => {
    window.__statuses = []
    const node = document.querySelector('#playbackStatus')
    new MutationObserver(() => window.__statuses.push(node.textContent))
      .observe(node, { childList: true, characterData: true, subtree: true })
  })
  await page.click('#dropZone [data-open-live]')
  await page.waitForFunction(() => document.querySelector('#streamDialog').open)
  await page.fill('#streamUrlInput', `${live.url}?token=LIVE_SECRET`)
  await page.press('#streamUrlInput', 'Enter')
  await page.waitForFunction(() => !document.querySelector('#streamDialog').open)
  await page.waitForFunction(() => document.querySelector('#playerOverlay').textContent.includes('160×120'))
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent.includes('播放中'))
  assert.equal(live.requests, 1)
  const ui = await page.evaluate(() => ({
    title: document.querySelector('#dropTitle').textContent,
    secretVisible: document.body.innerText.includes('LIVE_SECRET'),
    badgeState: document.querySelector('#liveBadge').dataset.state,
    badgeHidden: document.querySelector('#liveBadge').hidden,
    timeline: getComputedStyle(document.querySelector('.timeline')).display,
    liveMetricsHidden: document.querySelector('#liveReadings').hidden,
    liveMode: document.body.classList.contains('live-mode'),
  }))
  assert.equal(ui.title.includes('LIVE_SECRET'), false)
  assert.equal(ui.title.includes('token=***'), true)
  assert.equal(ui.secretVisible, false)
  assert.equal(ui.badgeState, 'live')
  assert.equal(ui.badgeHidden, false)
  assert.equal(ui.timeline, 'none')
  assert.equal(ui.liveMetricsHidden, false)
  assert.equal(ui.liveMode, true)
  await page.waitForFunction(() => window.__statuses.some(text => text.includes('重连')), null, { timeout: 10000 })
  await page.waitForFunction(() => {
    const text = document.querySelector('#playbackStatus').textContent
    const match = /渲染 (\d+)/.exec(document.querySelector('#playerInfo').textContent)
    return text.includes('播放中') && match && Number(match[1]) > 30
  }, null, { timeout: 20000 })
  assert.ok(live.requests >= 2)
  const closed = page.workers().map(worker => once(worker, 'close'))
  await page.click('#btnStop')
  await Promise.all(closed)
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent === '已停止')
  const requests = live.requests
  await page.waitForTimeout(800)
  assert.equal(live.requests, requests)
  assert.equal(page.workers().length, 0)
  assert.equal(await page.evaluate(() => document.querySelector('#liveReadings').hidden), true)
  assert.deepEqual(errors, [])
})

test('Live MSE remux stream reconnects with a fresh session and keeps AAC audio', { timeout: 60000 }, async (t) => {
  const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg'
  const encoders = execFileSync(ffmpeg, ['-hide_banner', '-encoders'], { encoding: 'utf8' })
  if (!encoders.includes('libx264')) return t.skip('requires FFmpeg with libx264')
  const ts = execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '6', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25',
    '-map', '0:v', '-map', '1:a', '-map', '1:a',
    '-c:a:0', 'eac3', '-c:a:1', 'aac', '-f', 'mpegts', 'pipe:1',
  ], { maxBuffer: 16 * 1024 * 1024 })
  const live = await startLiveServer(t, ts, {
    duration: 6, dropAfterMs: 2500, dropFrom: 2, dropCount: 1,
  })
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(url)
  await page.evaluate(() => {
    window.__statuses = []
    const node = document.querySelector('#playbackStatus')
    new MutationObserver(() => window.__statuses.push(node.textContent))
      .observe(node, { childList: true, characterData: true, subtree: true })
  })
  await page.click('#dropZone [data-open-live]')
  await page.waitForFunction(() => document.querySelector('#streamDialog').open)
  await page.fill('#streamUrlInput', `${live.url}?token=SECRET`)
  await page.press('#streamUrlInput', 'Enter')
  await page.waitForFunction(() => !document.querySelector('#streamDialog').open)
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent.includes('播放中'))
  await page.selectOption('#engineSelect', 'mpegts')
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent.includes('E-AC-3→AAC'))
  await page.waitForFunction(() => document.querySelector('#mseVideo').currentTime > 0.2)
  assert.equal(await page.evaluate(() => document.querySelector('#audioRoute').textContent.includes('AAC-LC')), true)
  await page.waitForFunction(() => window.__statuses.some(text => text.includes('重连')), null, { timeout: 10000 })
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent.includes('E-AC-3→AAC')
    && document.querySelector('#mseVideo').currentTime > 0.5, null, { timeout: 25000 })
  assert.ok(live.requests >= 3)
  // Switch from transcoding to the second, native AAC track.
  await page.selectOption('#audioTrackSelect', { index: 2 })
  await page.waitForFunction(() => document.querySelector('#mseVideo').currentTime > 0.5
    && document.querySelector('#mseVideo').webkitAudioDecodedByteCount > 0
    && !document.querySelector('#playbackStatus').textContent.includes('E-AC-3'))
  assert.equal(await page.locator('#audioTrackSelect').evaluate(el => el.selectedIndex), 2)
  await page.click('#btnStop')
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent === '已停止')
  const requests = live.requests
  await page.waitForTimeout(700)
  assert.equal(live.requests, requests)
  assert.deepEqual(errors, [])
})

test('Network recordings seek over Range or play once when the server ignores Range', { timeout: 35000 }, async t => {
  const ts = execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
    '-t', '5', '-c:v', 'mpeg2video', '-b:v', '2M', '-g', '12', '-muxrate', '3M', '-f', 'mpegts', 'pipe:1',
  ], { maxBuffer: 4 * 1024 * 1024 })
  const { page, url } = await openDemo(t, { serviceWorkers: 'block' })
  await page.goto(url)
  const tail = Promise.withResolvers()
  const ranges = []
  let sequential = 0
  await page.route('**/movie?*', async route => {
    if (route.request().url().includes('plain')) {
      sequential++
      return route.fulfill({ status: 200, body: ts })
    }
    const [, start, last] = /bytes=(\d+)-(\d+)/.exec(route.request().headers().range)
    const end = Math.min(Number(last) + 1, ts.length)
    ranges.push(Number(start))
    // Hold the packet-aligned tail probe while the player reads from the start.
    if (end === ts.length && Number(start) % 188 === 0) await tail.promise
    return route.fulfill({
      status: 206,
      headers: { 'Content-Range': `bytes ${start}-${end - 1}/${ts.length}` },
      body: ts.subarray(Number(start), end),
    })
  })
  async function play(query) {
    await page.click('[data-open-live]:visible')
    await page.fill('#streamUrlInput', new URL('movie?token=' + query, url).href)
    await page.press('#streamUrlInput', 'Enter')
    await page.waitForFunction(() => !document.querySelector('#streamDialog').open
      && document.querySelector('#playerOverlay').textContent.includes('320×180'))
    assert.equal(await page.isVisible('#liveBadge'), false)
    assert.equal(await page.locator('#dropTitle').textContent(), url + 'movie?token=***')
  }
  await play('seekable')
  assert.equal(await page.isDisabled('#seekBar'), true)
  tail.resolve()
  await page.waitForFunction(() => !document.querySelector('#seekBar').disabled)
  assert.ok(ranges.some(start => start > 0))
  await page.locator('#seekBar').fill('2')
  await page.waitForFunction(() => Number(document.querySelector('#seekBar').value) >= 2
    && !document.querySelector('#seekBar').disabled)
  await page.click('#btnStop')
  await play('plain')
  assert.equal(await page.isDisabled('#seekBar'), true)
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent === '播放完成')
  assert.equal(sequential, 1)
  await page.click('#btnPlay')
  await page.waitForFunction(() => document.querySelector('#playbackStatus').textContent.includes('播放中'))
  await page.click('#btnStop')
  assert.equal(sequential, 2)
})
