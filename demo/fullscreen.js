import { dom, setPlaybackStatus } from './demo-ui.js'

export function bindFullscreen(isSeeking) {
  let fullscreenChromeTimer = null
  const FULLSCREEN_CHROME_HIDE_MS = 2600

  function fullscreenElement() {
    return document.fullscreenElement || document.webkitFullscreenElement || null
  }

  function isPlayerFullscreen() {
    return Boolean(dom.playerCard && fullscreenElement() === dom.playerCard)
  }

  function clearFullscreenChromeTimer() {
    if (fullscreenChromeTimer != null) {
      window.clearTimeout(fullscreenChromeTimer)
      fullscreenChromeTimer = null
    }
  }

  function scheduleFullscreenChromeHide() {
    clearFullscreenChromeTimer()
    if (!isPlayerFullscreen()) return
    fullscreenChromeTimer = window.setTimeout(() => {
      fullscreenChromeTimer = null
      if (!isPlayerFullscreen() || isSeeking()) return
      if (dom.seekRow?.matches(':hover') || dom.seekRow.querySelector(':focus-visible')) return
      dom.playerCard.classList.add('chrome-hidden')
    }, FULLSCREEN_CHROME_HIDE_MS)
  }

  function showFullscreenChrome() {
    if (!isPlayerFullscreen()) return
    dom.playerCard.classList.remove('chrome-hidden')
    scheduleFullscreenChromeHide()
  }

  function toggleFullscreen() {
    const card = dom.playerCard
    if (!card) return
    if (fullscreenElement()) {
      if (document.exitFullscreen) {
        void document.exitFullscreen().catch(() => {})
      } else {
        document.webkitExitFullscreen?.()
      }
      return
    }
    if (typeof card.requestFullscreen !== 'function') {
      setPlaybackStatus('当前浏览器不支持全屏', 'warn')
      return
    }
    void card.requestFullscreen().catch(() => {
      setPlaybackStatus('无法进入全屏', 'warn')
    })
  }

  function syncFullscreenButton() {
    const fullscreen = isPlayerFullscreen()
    if (dom.playerCard) {
      dom.playerCard.classList.toggle('is-fullscreen', fullscreen)
      if (!fullscreen) {
        clearFullscreenChromeTimer()
        dom.playerCard.classList.remove('chrome-hidden')
      } else {
        dom.playerCard.classList.remove('chrome-hidden')
        scheduleFullscreenChromeHide()
      }
    }
    if (!dom.btnFullscreen) return
    const supported = typeof dom.playerCard?.requestFullscreen === 'function'
    dom.btnFullscreen.disabled = !supported
    dom.btnExitFullscreen.disabled = !supported
  }

  dom.btnFullscreen.addEventListener('click', () => {
    toggleFullscreen()
  })
  dom.btnExitFullscreen.addEventListener('click', () => {
    toggleFullscreen()
  })
  document.addEventListener('fullscreenchange', () => {
    syncFullscreenButton()
  })
  document.addEventListener('webkitfullscreenchange', () => {
    syncFullscreenButton()
  })
  dom.playerCard.addEventListener('pointermove', () => {
    if (isPlayerFullscreen()) showFullscreenChrome()
  })
  dom.playerCard.addEventListener('pointerdown', () => {
    if (isPlayerFullscreen()) showFullscreenChrome()
  })
  dom.seekRow.addEventListener('pointerenter', () => {
    if (!isPlayerFullscreen()) return
    clearFullscreenChromeTimer()
    dom.playerCard.classList.remove('chrome-hidden')
  })
  dom.seekRow.addEventListener('pointerleave', () => {
    if (isPlayerFullscreen()) scheduleFullscreenChromeHide()
  })
  dom.stage.addEventListener('dblclick', () => {
    toggleFullscreen()
  })

  syncFullscreenButton()
  return showFullscreenChrome
}
