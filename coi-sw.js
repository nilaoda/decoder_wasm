// Keep this worker at the project root so it controls demo/, src/ and dist/.
const revision = '16'
const scope = self.registration.scope
const cachePrefix = `decoder-wasm:${scope}:`
const cacheName = cachePrefix + revision
const codecs = [
  'aac_encoder', 'aac_decoder', 'mpeg_audio_decoder', 'ac3_decoder', 'avs_plus_decoder', 'avs2_decoder',
  'avs2_single_decoder', 'h264_decoder', 'mpeg2_decoder',
]
const files = [
  'demo/index.html', 'demo/demo.css', 'demo/manifest.webmanifest',
  'demo/favicon.svg', 'demo/icon-192.png', 'demo/icon-512.png', 'demo/vendor/mpegts.js',
  ...[
    'appearance', 'benchmark', 'coi-serviceworker', 'controls', 'demo', 'demo-ui',
    'fullscreen', 'hybrid-audio-player', 'live-dialog', 'monitor', 'mpegts-file-loader',
  ].map(name => `demo/${name}.js`),
  ...[
    'index', 'audio-remuxer', 'decoder-client', 'decoder-worker', 'live-buffer', 'live-loader',
    'live-source', 'playback-audio', 'remux-loader', 'source', 'ts-seek', 'ts-utils',
    'wasm-player', 'presentation-clock', 'yuv-renderer', 'webgpu-renderer',
  ].map(name => `player/${name}.js`),
  ...[
    'audio-decoder', 'aac-encoder', 'ac3-decoder', 'audio-frames', 'avs-plus-decoder', 'avs2-decoder',
    'avs2-single-decoder', 'avs2-frames', 'avs2-reference-filter', 'avs2-refresh', 'decoder',
    'h264-decoder', 'mpeg2-decoder', 'ts-demuxer', 'wasm-loader',
  ].map(name => `src/${name}.js`),
  ...codecs.flatMap(name => [`dist/${name}.js`, `dist/${name}.wasm.gz`]),
]
const assets = new Set(files.map(file => new URL(file, scope).href))
const player = new URL('demo/', scope).href

self.addEventListener('install', event => {
  // addAll commits the whole set together. A failed update leaves the active cache intact.
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName)
    const requests = [...assets].map(url => new Request(url, { cache: 'reload', redirect: 'error' }))
    try {
      await cache.addAll(requests)
    } catch (error) {
      if (!(await cache.keys()).length) await caches.delete(cacheName)
      throw error
    }
  })())
})

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys()
    const obsolete = keys.filter(key => key.startsWith(cachePrefix) && key !== cacheName)
    await Promise.all(obsolete.map(key => caches.delete(key)))
    await self.clients.claim()
  })())
})

self.addEventListener('message', event => {
  if (event.data === 'offline-status') {
    event.waitUntil((async () => {
      const cache = await caches.open(cacheName)
      const cached = await cache.keys()
      const ready = cached.length === assets.size && cached.every(request => assets.has(request.url))
      event.source.postMessage(ready ? 'offline-ready' : 'offline-missing')
    })())
    return
  }
  if (event.data !== 'apply-update') return
  event.waitUntil((async () => {
    // Other player windows may still be decoding with the previous JS and WASM.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    if (windows.some(client => client.id !== event.source.id && client.url.startsWith(player))) {
      event.source.postMessage('other-windows-open')
      return
    }
    await self.skipWaiting()
  })())
})

function isolated(response) {
  if (!response.ok) return response
  const headers = new Headers(response.headers)
  headers.set('Cross-Origin-Opener-Policy', 'same-origin')
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || !url.href.startsWith(scope)) return
  url.search = ''
  if (url.href === player) url.pathname += 'index.html'
  if (!assets.has(url.href)) return

  event.respondWith((async () => {
    const cached = await caches.match(url.href, { cacheName })
    return isolated(cached || await fetch(request))
  })())
})
