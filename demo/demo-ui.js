import { enableHdrOutput } from '../player/yuv-renderer.js'
import { CODEC_LABELS } from '../player/ts-utils.js'

export const dom = {}

export function cacheDom() {
  for (const element of document.querySelectorAll('[id]')) {
    dom[element.id] = element
  }
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return '0 B'
  }
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : value >= 100 ? 0 : 1)} ${units[unit]}`
}

export function formatPlaybackTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) {
    return '--:--'
  }
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (n) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`
}

export function codecLabel(codec) {
  return CODEC_LABELS[codec] || codec
}

export function setPlaybackStatus(text, kind = '') {
  dom.playbackStatus.textContent = text
  dom.playbackStatus.dataset.kind = kind
}

export function showStagePlaceholder(text) {
  dom.mseVideo.hidden = true
  dom.wasmCanvas.hidden = true
  dom.stagePlaceholder.hidden = false
  dom.stagePlaceholder.textContent = text
  dom.playerOverlay.hidden = true
}

export function setStage(kind) {
  if (kind === 'video') {
    dom.mseVideo.hidden = false
    dom.wasmCanvas.hidden = true
    dom.stagePlaceholder.hidden = true
  } else if (kind === 'canvas') {
    dom.mseVideo.hidden = true
    dom.wasmCanvas.hidden = false
    dom.stagePlaceholder.hidden = true
  } else {
    dom.mseVideo.hidden = true
    dom.wasmCanvas.hidden = true
    dom.stagePlaceholder.hidden = false
    dom.playerOverlay.hidden = true
  }
}

export function initCapabilities() {
  const chips = dom.capabilityChips
  chips.replaceChildren()
  const addChip = (label, ok, title) => {
    const chip = document.createElement('span')
    chip.className = `chip ${ok ? 'ok' : 'warn'}`
    chip.textContent = label
    if (title) chip.title = title
    chips.append(chip)
  }

  const hasSharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined'
  const crossOriginIsolated = window.crossOriginIsolated === true
  let gl = null
  try {
    gl = document.createElement('canvas').getContext('webgl2')
  } catch {
    // WebGL may be disabled.
  }
  const hasWebGl2 = Boolean(gl)
  const mpegtsLoaded = Boolean(window.mpegts)
  let mpegtsVersion = '未加载'
  if (mpegtsLoaded) {
    try {
      mpegtsVersion = window.mpegts.version || '已加载'
    } catch {
      mpegtsVersion = '已加载'
    }
  }

  addChip(`mpegts.js ${mpegtsVersion}`, mpegtsLoaded)
  addChip('SharedArrayBuffer', hasSharedArrayBuffer)
  addChip('跨源隔离', crossOriginIsolated, 'COOP/COEP 跨源隔离')
  addChip('WebGL2', hasWebGl2)
  addChip('WebGPU API', Boolean(navigator.gpu), '实际渲染后端和 HDR 画布状态见播放画面')
  const hdrModes = []
  if (gl && enableHdrOutput(gl, 'rec2100-hlg')) hdrModes.push('HLG')
  if (gl && enableHdrOutput(gl, 'rec2100-pq')) hdrModes.push('PQ')
  addChip(
    hdrModes.length ? `WebGL HDR · ${hdrModes.join(' / ')}` : 'WebGL HDR 不可用',
    hdrModes.length > 0,
    'WebGL2 输出 HDR 需要浏览器支持 Rec.2100 色彩空间和扩展动态范围',
  )

  const warnings = []
  if (location.protocol === 'file:') {
    warnings.push('当前以 file:// 直接打开页面，ES Module 与 WASM 无法加载；请通过 HTTP/HTTPS 访问本页。')
  }
  if (!hasSharedArrayBuffer) {
    warnings.push('当前环境未提供 SharedArrayBuffer（需 HTTPS/localhost 且开启跨源隔离），AVS2 将使用单线程模式。')
  } else if (!crossOriginIsolated) {
    if (window.__coiPending && !window.__coiFailed && !navigator.serviceWorker?.controller) {
      warnings.push('正在通过 Service Worker 启用跨源隔离（首次访问会自动刷新页面）…')
    } else if (navigator.serviceWorker?.controller) {
      warnings.push('当前环境无法通过 Service Worker 启用跨源隔离，AVS2 将使用单线程模式（多线程需要跨源隔离）。')
    } else {
      warnings.push('当前页面未开启跨源隔离，AVS2 将使用单线程模式（多线程需要跨源隔离）。')
    }
  }
  if (!hasWebGl2 && !navigator.gpu) {
    warnings.push('当前环境缺少 WebGPU 和 WebGL2，WASM 视频无法渲染。')
  }
  if (!mpegtsLoaded) {
    warnings.push('mpegts.js 未加载，通用 MSE 播放不可用。')
  }
  dom.runtimeLabel.textContent = (hasWebGl2 || navigator.gpu) && hasSharedArrayBuffer && crossOriginIsolated
    ? 'WASM 多线程可用'
    : '运行环境'
  dom.runtime.classList.toggle('warn', warnings.length > 0)
  dom.envWarning.hidden = warnings.length === 0
  dom.envWarning.textContent = warnings.join(' ')
}

function createMetricCard(container, title, rows) {
  container.replaceChildren()
  container.hidden = false
  const heading = document.createElement('h3')
  heading.textContent = title
  container.append(heading)
  const list = document.createElement('dl')
  list.className = 'metrics'
  for (const [label, value] of rows) {
    const item = document.createElement('div')
    const term = document.createElement('dt')
    term.textContent = label
    const detail = document.createElement('dd')
    detail.textContent = value
    item.append(term, detail)
    list.append(item)
  }
  container.append(list)
}

export function renderVideoBenchmarkResult(result) {
  const rows = [
    ['编码 / 线程', result.codec === 'avs2'
      ? `${codecLabel(result.codec)} · ${result.avs2Label || (result.singleThread ? '单线程' : `${result.threads} 线程`)}`
      : codecLabel(result.codec)],
    ['输入 / 输出帧', `${result.inputFrames} / ${result.outputFrames}`],
    ['解码及整理耗时', `${result.decodeMs.toFixed(1)} ms`],
    [result.inputFps != null ? '输出速度' : '解码速度', `${result.fps.toFixed(1)} fps`],
    ...(result.inputFps != null ? [['输入处理速度', `${result.inputFps.toFixed(1)} fps`]] : []),
    [result.inputFps != null ? '输入相对实时' : '相对实时', `${result.realtimeMultiple.toFixed(2)} ×（源约 ${result.sourceFps.toFixed(1)} fps）`],
    ['画面', result.width ? `${result.width}×${result.height} · ${result.bitDepth}-bit` : '无输出帧'],
    ['WASM 堆内存', `${(result.heapBytes / 1048576).toFixed(1)} MB`],
    ['提取信息', `解复用 ${result.extractMs.toFixed(0)} ms · 读取 ${formatBytes(result.bytesRead)}（不计入解码耗时）`],
  ]
  if (result.rawFps != null) rows.push(['纯解码速度', `${result.rawFps.toFixed(1)} fps`])
  if (result.copyMs != null && result.outputFrames) {
    rows.push(['画面复制', `${(result.copyMs / result.outputFrames).toFixed(2)} ms / 帧`])
  }
  createMetricCard(dom.benchVideoResult, `视频解码 · ${codecLabel(result.codec)}`, rows)
}

export function renderAudioBenchmarkResult(result) {
  const rows = [
    ['编码', codecLabel(result.codec)],
    ['输入 / 输出帧', `${result.inputFrames} / ${result.outputFrames}`],
    ['纯解码耗时', `${result.decodeMs.toFixed(2)} ms`],
    ['音频时长', `${result.audioSeconds.toFixed(2)} s`],
    ['相对实时', `${result.realtimeMultiple.toFixed(1)} ×`],
    ['采样参数', `${result.sampleRate} Hz · ${result.channels} 声道`],
    ['WASM 堆内存', `${(result.heapBytes / 1048576).toFixed(1)} MB`],
    ['提取信息', `解复用 ${result.extractMs.toFixed(0)} ms · 读取 ${formatBytes(result.bytesRead)}（不计入解码耗时）`],
  ]
  createMetricCard(dom.benchAudioResult, `音频解码 · ${codecLabel(result.codec)}`, rows)
}

export function bindDropZone(handleFileSelected, openLiveDialog) {
  // iOS Files can classify .ts as source code. iPadOS may identify as a Mac.
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  if (isIOS) dom.fileInput.removeAttribute('accept')

  const open = () => dom.fileInput.click()
  for (const button of document.querySelectorAll('[data-open]')) button.onclick = open
  for (const button of document.querySelectorAll('[data-open-live]')) {
    button.onclick = () => openLiveDialog?.()
  }
  dom.dropZone.onclick = (event) => {
    if (!event.target.closest('button')) open()
  }
  window.addEventListener('dragover', (event) => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    document.body.classList.add('drag-over')
  })
  window.addEventListener('dragleave', (event) => {
    if (!event.relatedTarget) document.body.classList.remove('drag-over')
  })
  window.addEventListener('drop', (event) => {
    event.preventDefault()
    document.body.classList.remove('drag-over')
    handleFileSelected(event.dataTransfer?.files[0])
  })
  dom.fileInput.onchange = () => {
    const file = dom.fileInput.files[0]
    dom.fileInput.value = ''
    handleFileSelected(file)
  }
}
