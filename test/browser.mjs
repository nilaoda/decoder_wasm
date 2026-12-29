import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { chromium } from 'playwright-core'

test('Offline WASM playback renders video, seeks, stops and releases its workers', { timeout: 45000 }, async (t) => {
  const ts = execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
    '-t', '6', '-c:v', 'mpeg2video', '-g', '12', '-c:a', 'ac3', '-f', 'mpegts', 'pipe:1',
  ], { maxBuffer: 4 * 1024 * 1024 })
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
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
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
  await page.setInputFiles('#fileInput', { name: 'test.ts', mimeType: 'video/mp2t', buffer: ts })
  await page.selectOption('#engineSelect', 'wasm')
  await page.click('#btnPlay')
  await page.waitForFunction(() => document.querySelector('#playerOverlay').textContent.includes('160×120'))
  assert.equal(page.workers().length, 2)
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
  const stopped = page.workers().map(worker => once(worker, 'close'))
  await page.click('#btnStop')
  await Promise.all(stopped)
  assert.equal(page.workers().length, 0)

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
