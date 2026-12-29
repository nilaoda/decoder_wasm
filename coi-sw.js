// Service worker that injects cross-origin isolation headers for same-origin
// responses. GitHub Pages cannot send COOP/COEP headers directly, but AVS2
// pthreads need SharedArrayBuffer and therefore a cross-origin isolated page.

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    return
  }
  event.respondWith((async () => {
    const response = await fetch(event.request)
    const requestUrl = new URL(event.request.url)
    if (requestUrl.origin !== self.location.origin) {
      return response
    }
    // Let the browser follow redirects and errors (e.g. directory URLs without
    // a trailing slash) instead of rebuilding an opaque redirect response.
    if (response.type === 'opaqueredirect' || response.status < 200 || response.status >= 300) {
      return response
    }
    const headers = new Headers(response.headers)
    headers.set('Cross-Origin-Opener-Policy', 'same-origin')
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp')
    headers.set('Cross-Origin-Resource-Policy', 'same-origin')
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  })())
})
