import { dom, formatPlaybackTime, setPlaybackStatus } from './demo-ui.js'
import { setIcon } from './appearance.js'

function selectPanel(button, panel, otherButton, otherPanel) {
  button.setAttribute('aria-pressed', true)
  otherButton.setAttribute('aria-pressed', false)
  panel.hidden = false
  otherPanel.hidden = true
}

export function setTransport(active, paused = false) {
  dom.playerCard.classList.toggle('active', active)
  dom.btnPause.hidden = !active
  dom.btnPlay.hidden = active
  dom.btnPause.classList.toggle('paused', paused)
  dom.btnPause.textContent = paused ? '继续' : '暂停'
  dom.pip.hidden = !active || dom.mseVideo.hidden || !document.pictureInPictureEnabled
  document.body.classList.toggle('playing', active && !paused)
}

export function volumeLevel() {
  return Number(dom.volume.value) / 100
}

export function bindControls({ seek, changeVolume, beforeTabChange }) {
  dom.playerTab.onclick = () => {
    selectPanel(dom.playerTab, dom.playerPage, dom.benchTab, dom.benchmarkPage)
  }
  dom.benchTab.onclick = () => {
    if (!dom.benchmarkPage.hidden) return
    beforeTabChange()
    selectPanel(dom.benchTab, dom.benchmarkPage, dom.playerTab, dom.playerPage)
  }
  dom.settingsTab.onclick = () => {
    selectPanel(dom.settingsTab, dom.settingsPanel, dom.infoTab, dom.infoPanel)
  }
  dom.infoTab.onclick = () => {
    selectPanel(dom.infoTab, dom.infoPanel, dom.settingsTab, dom.settingsPanel)
  }
  dom.settingsButton.onclick = () => {
    dom.settingsTab.click()
    dom.engineSelect.focus()
  }

  let lastVolume = 100
  function updateVolume() {
    const volume = volumeLevel()
    if (volume > 0) lastVolume = dom.volume.value
    dom.volume.style.setProperty('--fill', dom.volume.value + '%')
    setIcon(dom.mute.querySelector('i'), volume === 0 ? 'muted' : 'volume')
    dom.mute.setAttribute('aria-pressed', volume === 0)
    dom.mseVideo.volume = volume
    changeVolume(volume)
  }
  dom.volume.oninput = updateVolume
  dom.mute.onclick = () => {
    dom.volume.value = volumeLevel() > 0 ? 0 : lastVolume
    updateVolume()
  }
  dom.pip.onclick = async () => {
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture()
      else await dom.mseVideo.requestPictureInPicture()
    } catch {
      setPlaybackStatus('浏览器无法开启画中画', 'warn')
    }
  }
  dom.seekBar.onpointermove = (event) => {
    if (dom.seekBar.disabled) return
    const rect = dom.seekBar.getBoundingClientRect()
    const x = Math.max(0, Math.min(rect.width, event.clientX - rect.left))
    dom.preview.hidden = false
    dom.preview.style.left = Math.max(24, Math.min(x, rect.width - 24)) + 'px'
    dom.preview.textContent = formatPlaybackTime(x / rect.width * Number(dom.seekBar.max))
  }
  dom.seekBar.onpointerleave = () => { dom.preview.hidden = true }

  window.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey || dom.playerPage.hidden) return
    if (event.target.closest('input,select,textarea,[contenteditable],[popover]')) return
    switch (event.key.toLowerCase()) {
      case ' ':
        if (event.target.closest('button,summary') && event.target.matches(':focus-visible')) return
        if (!event.repeat) (dom.btnPlay.hidden ? dom.btnPause : dom.btnPlay).click()
        break
      case 'arrowleft':
      case 'arrowright':
        if (!dom.seekBar.disabled) seek(Number(dom.seekBar.value) + (event.key === 'ArrowLeft' ? -5 : 5))
        break
      case 'f':
        if (!event.repeat) dom.btnFullscreen.click()
        break
      case 'm':
        if (!event.repeat) dom.mute.click()
        break
      default:
        return
    }
    event.preventDefault()
  })
  dom.copyResults.onclick = async () => {
    const text = [dom.benchResults, dom.comparison].map(el => el.innerText).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      dom.benchStatus.textContent = '测试结果已复制'
    } catch {
      dom.benchStatus.textContent = '浏览器未允许访问剪贴板，请选中结果复制'
    }
  }
}
