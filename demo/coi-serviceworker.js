// Capture the browser's install prompt before the player finishes loading.
(function () {
  const workers = navigator.serviceWorker
  const standalone = matchMedia('(display-mode: standalone)')
  const scope = new URL('../', document.baseURI)
  const workerUrl = new URL('coi-sw.js', scope).href
  const reloadKey = 'decoder-wasm-coi:' + scope.pathname
  let prompt = null
  let waiting = null
  let applying = false

  window.__coiPending = Boolean(workers && !window.crossOriginIsolated)
  window.__coiFailed = false

  function showInstallButton() {
    const button = document.getElementById('installApp')
    if (button) button.hidden = !prompt || standalone.matches || navigator.standalone === true
  }

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault()
    prompt = event
    showInstallButton()
  })
  window.addEventListener('appinstalled', () => {
    prompt = null
    showInstallButton()
  })
  standalone.addEventListener('change', showInstallButton)

  window.addEventListener('load', async () => {
    const install = document.getElementById('installApp')
    const notice = document.getElementById('appNotice')
    const message = document.getElementById('appMessage')
    const update = document.getElementById('updateApp')
    const offline = document.createElement('span')
    document.getElementById('capabilityChips').append(offline)

    function status(text, ready = false) {
      offline.className = ready ? 'chip ok' : 'chip warn'
      offline.textContent = text
    }

    function notify(text, action) {
      message.textContent = text
      update.textContent = action
      notice.hidden = false
      update.disabled = false
    }

    install.onclick = async () => {
      const request = prompt
      prompt = null
      showInstallButton()
      if (!request) return
      try {
        await request.prompt()
      } catch (error) {
        console.warn('Install prompt unavailable:', error)
      }
    }
    showInstallButton()
    if (!workers) {
      status('离线使用不可用')
      return
    }

    function unavailable() {
      window.__coiPending = false
      window.__coiFailed = true
      status('离线缓存失败，请联网刷新')
      if (!window.crossOriginIsolated) {
        const warning = document.getElementById('envWarning')
        warning.textContent = '离线缓存失败，请联网刷新以启用 AVS2 多线程。'
        warning.hidden = false
      }
    }

    function showUpdate(worker) {
      waiting = worker
      if (!applying) notify('新版本已就绪', '立即更新')
      worker.addEventListener('statechange', () => {
        if (worker.state === 'redundant' && waiting === worker) {
          waiting = null
          notice.hidden = true
        }
      })
    }

    update.onclick = async () => {
      if (!waiting) {
        location.reload()
        return
      }
      applying = true
      update.disabled = true
      update.textContent = '正在检查更新…'
      // A newer build may have arrived while the update prompt was visible.
      const registration = await workers.ready
      try {
        await registration.update()
      } catch {
        // Offline: the already installed update is still usable.
      }
      const installing = registration.installing
      if (installing) {
        await new Promise(resolve => {
          function check() {
            if (installing.state === 'installing') return
            installing.removeEventListener('statechange', check)
            resolve()
          }
          installing.addEventListener('statechange', check)
          check()
        })
      }
      if (registration.waiting) registration.waiting.postMessage('apply-update')
      else location.reload()
    }
    workers.addEventListener('message', event => {
      if (event.source === workers.controller && event.data === 'offline-ready') {
        status('离线资源已就绪', true)
      }
      if (event.source === workers.controller && event.data === 'offline-missing') {
        status('离线资源不完整')
      }
      if (event.data === 'other-windows-open') {
        applying = false
        notify('请先关闭其他播放器窗口', '重试更新')
      }
    })

    function controlled() {
      if (workers.controller?.scriptURL !== workerUrl) return
      workers.controller.postMessage('offline-status')
      if (applying) {
        location.reload()
        return
      }
      if (window.crossOriginIsolated) {
        try {
          sessionStorage.removeItem(reloadKey)
        } catch {
          // Storage may be disabled.
        }
        return
      }
      // Only the first visit on a host without COOP/COEP needs a reload.
      if (!document.getElementById('fileMeta').hidden) {
        notify('刷新后可启用 AVS2 多线程', '刷新页面')
        return
      }
      try {
        if (sessionStorage.getItem(reloadKey)) return
        sessionStorage.setItem(reloadKey, '1')
        location.reload()
      } catch {
        notify('刷新后可启用 AVS2 多线程', '刷新页面')
      }
    }

    workers.addEventListener('controllerchange', controlled)
    status('正在缓存离线资源…')
    try {
      const registration = await workers.register(workerUrl, {
        scope: scope.pathname,
        updateViaCache: 'none',
      })
      if (workers.controller) controlled()
      if (registration.waiting) showUpdate(registration.waiting)

      let installing = null
      function watchInstall() {
        const worker = registration.installing
        if (!worker || worker === installing) return
        installing = worker
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && registration.active) showUpdate(worker)
          if (worker.state === 'redundant' && !registration.active) unavailable()
        })
      }
      registration.addEventListener('updatefound', watchInstall)
      watchInstall()
      // Browsers also check on navigation. Recheck long-lived installed windows.
      const check = () => registration.update().catch(() => {})
      window.addEventListener('online', check)
      setInterval(check, 60 * 60 * 1000)
    } catch (error) {
      unavailable()
      console.warn('Service worker registration failed:', error)
    }
  })
})()
