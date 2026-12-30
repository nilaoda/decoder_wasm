import { dom, codecLabel, formatPlaybackTime, formatBytes } from './demo-ui.js'

const samples = []

function plot(canvas, key) {
  const ctx = canvas.getContext('2d')
  const { width, height } = canvas
  ctx.clearRect(0, 0, width, height)
  const max = Math.max(1, ...samples.map(point => point[key] ?? 0))
  ctx.strokeStyle = '#ff793e'
  ctx.lineWidth = 5
  ctx.beginPath()
  for (const [index, point] of samples.entries()) {
    const x = width * index / Math.max(1, samples.length - 1)
    const y = height - 8 - (point[key] ?? 0) / max * (height - 16)
    ctx.lineTo(x, y)
  }
  ctx.stroke()
}

export function showPerformance(stats = {}) {
  dom.frameTiming.hidden = stats.frameCopyMs == null
  if (!dom.frameTiming.hidden) {
    const render = stats.renderSubmitMs?.toFixed(2) ?? '—'
    dom.frameTiming.textContent = `每帧平均 · 画面复制 ${stats.frameCopyMs.toFixed(2)} ms · 渲染提交 ${render} ms`
  }
  dom.decodeRate.textContent = stats.decodeFps?.toFixed(1) ?? '—'
  dom.renderRate.textContent = stats.renderedFps?.toFixed(1) ?? '—'
  dom.rateUnit.textContent = stats.deinterlaced ? '场/s' : 'fps'
  dom.dropLabel.textContent = stats.deinterlaced ? '丢场' : '丢帧'
  dom.queueUnit.textContent = stats.deinterlaced ? '场' : '帧'
  dom.dropped.textContent = stats.droppedFrames ?? '—'
  dom.heap.textContent = stats.heapBytes ? (stats.heapBytes / 1048576).toFixed(0) : '—'
  dom.queue.textContent = stats.displayQueue ?? '—'
  if (stats.renderedFps == null) {
    samples.length = 0
  } else {
    const time = performance.now()
    while (samples.length && time - samples[0].time > 30000) samples.shift()
    samples.push({ time, decode: stats.decodeFps, render: stats.renderedFps })
  }
  plot(dom.decodePlot, 'decode')
  plot(dom.renderPlot, 'render')
}

let videoFrameRequest = null

export function stopMseMonitor() {
  if (videoFrameRequest === null) return
  dom.mseVideo.cancelVideoFrameCallback(videoFrameRequest)
  videoFrameRequest = null
}

export function startMseMonitor() {
  stopMseMonitor()
  const video = dom.mseVideo
  if (!video.requestVideoFrameCallback) return
  const history = []
  // The first picture can be shown well before its PTS during MSE preroll.
  let firstPicture = true
  function sample(now, { presentedFrames, expectedDisplayTime }) {
    videoFrameRequest = video.requestVideoFrameCallback(sample)
    if (firstPicture) {
      firstPicture = false
      return
    }
    const last = history.at(-1)
    if (last && (expectedDisplayTime <= last.time || presentedFrames < last.count)) history.length = 0
    if (history.length && expectedDisplayTime - last.time < 300) return
    // Callbacks may be coalesced. Count frames submitted to the compositor.
    history.push({ time: expectedDisplayTime, count: presentedFrames })
    while (history.length > 2 && expectedDisplayTime - history[1].time >= 2000) history.shift()
    const elapsed = expectedDisplayTime - history[0].time
    if (elapsed < 1000) return
    const renderedFps = 1000 * (presentedFrames - history[0].count) / elapsed
    showPerformance({
      renderedFps,
      droppedFrames: video.getVideoPlaybackQuality?.().droppedVideoFrames ?? dom.dropped.textContent,
    })
  }
  videoFrameRequest = video.requestVideoFrameCallback(sample)
}

const previousRows = new WeakMap()

function showRows(container, rows) {
  const previous = previousRows.get(container)
  if (previous?.length === rows.length && rows.every(([, value], i) => previous[i][1] === value)) return
  previousRows.set(container, rows)
  container.replaceChildren()
  for (const [label, value] of rows) {
    if (value == null || value === false) continue
    const row = document.createElement('div')
    const name = document.createElement('dt')
    const detail = document.createElement('dd')
    name.textContent = label
    detail.textContent = value
    row.append(name, detail)
    container.append(row)
  }
}

export function showFile(file, duration) {
  dom.infoEmpty.hidden = Boolean(file)
  dom.mediaDetails.hidden = !file
  dom.benchOpen.hidden = Boolean(file)
  if (!file) return
  showRows(dom.fileDetails, [
    ['容器', file.sequentialUrl ? 'MPEG-TS · 顺序播放，不支持拖动' : 'MPEG-TS'],
    ['大小', file.size && formatBytes(file.size)],
    ['时长', duration > 0 && formatPlaybackTime(duration)],
    ['平均码率', duration > 0 && (file.size * 8 / duration / 1e6).toFixed(2) + ' Mbps'],
  ])
}

export function showLiveSource(redactedUrl) {
  dom.infoEmpty.hidden = true
  dom.mediaDetails.hidden = false
  dom.benchOpen.hidden = true
  showRows(dom.fileDetails, [
    ['容器', 'MPEG-TS 直播流'],
    ['地址', redactedUrl],
  ])
}

export function showLiveMetrics(metrics) {
  dom.liveReadings.hidden = !metrics
  if (!metrics) {
    dom.networkRate.textContent = '—'
    dom.bufferDuration.textContent = '—'
    return
  }
  dom.networkRate.textContent = Number.isFinite(metrics.mbps) ? metrics.mbps.toFixed(2) : '—'
  dom.bufferDuration.textContent = Number.isFinite(metrics.buffer)
    ? metrics.buffer.toFixed(2)
    : '—'
}

function trackRows(track) {
  if (!track) return [['轨道', '未选择']]
  return [
    ['编码', codecLabel(track.codec)],
    ['PID', '0x' + track.pid.toString(16).toUpperCase().padStart(4, '0')],
  ]
}

export function showTracks(video, audio, stats = {}) {
  const color = stats.colorSpace
  const transfer = color?.transfer === 16 ? 'PQ' : color?.transfer === 14 ? 'HLG' : null
  showRows(dom.videoDetails, [
    ...trackRows(video),
    ['分辨率', stats.width > 0 && `${stats.width} × ${stats.height}`],
    ['帧率', stats.sourceFps > 0 && Number(stats.sourceFps).toFixed(2) + ' fps'],
    ['位深', stats.bitDepth > 0 && stats.bitDepth + '-bit'],
    ['扫描方式', stats.interlaced == null ? null : stats.interlaced ? '隔行' : '逐行'],
    ['色彩空间', color?.primaries === 9 && 'BT.2020'],
    ['传递特性', transfer],
  ])
  showRows(dom.audioDetails, [
    ...trackRows(audio),
    ['采样率', stats.audioSampleRate > 0 && stats.audioSampleRate + ' Hz'],
    ['声道数', stats.audioChannels > 0 && stats.audioChannels],
    ['播放输出', stats.output],
  ])
}

export function showComparison(results) {
  dom.comparison.replaceChildren()
  dom.comparison.hidden = !results.length
  if (!results.length) return
  const heading = document.createElement('h3')
  const mode = results[0].skipNonReferenceFrames ? '跳帧' : '完整'
  heading.textContent = `AVS2 ${mode} · 解码吞吐 / 纯解码（fps）`
  dom.comparison.append(heading)
  const max = Math.max(1, ...results.map(r => r.fps))
  for (const result of results) {
    const row = document.createElement('div')
    row.className = 'compare-bar'
    const bar = document.createElement('span')
    bar.style.width = (100 * result.fps / max) + '%'
    row.append(result.threads + ' 线程', bar, `${result.fps.toFixed(1)} / ${result.rawFps.toFixed(1)}`)
    dom.comparison.append(row)
  }
}
