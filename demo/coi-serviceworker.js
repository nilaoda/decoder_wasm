// Registers coi-sw.js at the site root (one level above demo/) on static hosts
// such as GitHub Pages that cannot configure COOP/COEP response headers, then
// reloads once so the page becomes crossOriginIsolated and SharedArrayBuffer/AVS2 pthreads work.
(function () {
  window.__coiPending = false
  window.__coiFailed = false

  if (window.crossOriginIsolated === true) {
    try {
      sessionStorage.removeItem('decoder-wasm-coi-reloaded')
    } catch {
      // sessionStorage may be unavailable in restrictive browsing modes
    }
    return
  }
  if (!('serviceWorker' in navigator)) {
    window.__coiFailed = true
    return
  }

  window.__coiPending = true
  const swUrl = new URL('../coi-sw.js', document.baseURI).href
  const scope = new URL('../', document.baseURI).pathname

  const reloadOnce = () => {
    if (window.crossOriginIsolated) {
      return false
    }
    if (sessionStorage.getItem('decoder-wasm-coi-reloaded') === '1') {
      window.__coiFailed = true
      window.__coiPending = false
      return false
    }
    sessionStorage.setItem('decoder-wasm-coi-reloaded', '1')
    window.location.reload()
    return true
  }

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!window.crossOriginIsolated) {
      reloadOnce()
    }
  })

  const register = async () => {
    try {
      const registration = await navigator.serviceWorker.register(swUrl, { scope })
      await navigator.serviceWorker.ready
      if (window.crossOriginIsolated) {
        return
      }
      if (navigator.serviceWorker.controller) {
        window.setTimeout(() => {
          if (!window.crossOriginIsolated) reloadOnce()
        }, 300)
      } else {
        window.setTimeout(() => {
          if (!window.crossOriginIsolated && navigator.serviceWorker.controller) {
            reloadOnce()
          } else if (!window.crossOriginIsolated) {
            window.__coiFailed = true
            window.__coiPending = false
          }
        }, 1500)
      }
      void registration
    } catch (error) {
      window.__coiFailed = true
      window.__coiPending = false
      console.warn('COI service worker registration failed:', error)
    }
  }

  if (document.readyState === 'complete') {
    void register()
  } else {
    window.addEventListener('load', () => {
      void register()
    })
  }
})()
