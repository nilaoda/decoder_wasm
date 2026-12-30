import {
  probeTsFile,
  readFirstPesTiming,
  TRACK_KIND_LABELS,
} from '../player/ts-utils.js'
import { autoAvs2Threads, WasmPlayer } from '../player/wasm-player.js'
import { createVideoRenderer } from '../player/yuv-renderer.js'
import {
  audioCodecs, createLiveRemuxAudioLoader, createLiveTsLoader, createRemuxAudioLoader,
  isAacTranscodeSupported, openLiveTsSource, redactUrl,
} from '../player/index.js'
import { openHttpInput, openTsSource } from '../player/source.js'
import { HybridAudioPlayer } from './hybrid-audio-player.js'
import { createFileBlobLoader } from './mpegts-file-loader.js'
import {
  dom, cacheDom, initCapabilities, bindDropZone, formatBytes, formatPlaybackTime,
  codecLabel, setPlaybackStatus, showStagePlaceholder, setStage,
  renderVideoBenchmarkResult, renderAudioBenchmarkResult,
} from './demo-ui.js'
import { initAppearance, setIcon } from './appearance.js'
import { bindControls, setTransport, volumeLevel } from './controls.js'
import {
  showFile, showLiveSource, showLiveMetrics, showPerformance, showTracks, showComparison,
  startMseMonitor, stopMseMonitor,
} from './monitor.js'
import {
  bindLiveDialog, closeLiveDialog, describeLiveError, openLiveDialog, setLiveDialogStatus,
} from './live-dialog.js'
import { bindFullscreen } from './fullscreen.js'
import { readTsDuration, resolveSeek } from '../player/ts-seek.js'
import { runVideoBenchmark, runAudioBenchmark } from './benchmark.js'

const WASM_AUDIO_CODECS = new Set(audioCodecs)
const TRANSCODE_AUDIO_CODECS = new Set(['ac3', 'eac3'])
const WASM_VIDEO_CODECS = new Set(['avs+', 'avs2', 'mpeg2video', 'h264'])
const BROWSER_FRIENDLY_VIDEO_CODECS = new Set(['h264', 'hevc'])

let showFullscreenChrome

let currentFile = null
let networkRequest = null
let sequentialSource = null
let seekRequest = null
let timingRequest = null
let currentLive = null
let liveSource = null
let pendingConnection = null
let liveWaiting = false
let liveLastProgress = { rendered: 0, audio: 0 }
let liveWasmStats = null
let liveByteSamples = []
let liveMetricsSource = null
let liveTrackRestarts = { at: 0, count: 0 }
let liveReconnectTimer = null
let liveReconnectAttempt = 0
let liveWatchPosition = -1
let liveWatchStuckSince = 0
let liveWatchBytes = 0
let tracks = []
let loadSequence = 0
let renderer = null
let wasmPlayer = null
let mpegtsPlayer = null
let hybridAudioPlayer = null
let playbackEngine = null
let wasmPaused = false
let mpegtsPaused = false
let benchmarkRunning = false
let activeWasmInfo = null
let mpegtsBaseStatus = ''
let pendingAacCheck = null
let pendingWasmLoad = null
let fileDuration = null
let fileFirstVideoPts = null
let playbackSeekBaseSeconds = 0
let seekDragging = false
let seekInProgress = false
let seekFrameRequest = null

let defaultAudioHelp

function currentPlaybackSeconds() {
  if (playbackEngine === 'mpegts' && mpegtsPlayer) {
    return playbackSeekBaseSeconds + (Number.isFinite(dom.mseVideo.currentTime) ? dom.mseVideo.currentTime : 0)
  }
  if (playbackEngine === 'wasm' && wasmPlayer) {
    return playbackSeekBaseSeconds + wasmPlayer.currentTime
  }
  return null
}

function sourceName() {
  return currentLive?.redactedUrl || currentFile?.name || ''
}

function liveConfig() {
  const target = Number(dom.liveBufferSelect.value)
  return { targetLatency: Number.isFinite(target) ? target : 0.5 }
}

function setLiveBadge(state) {
  if (!currentLive) {
    dom.liveBadge.hidden = true
    return
  }
  dom.liveBadge.hidden = false
  dom.liveBadge.dataset.state = state
}

function setLiveMode(enabled) {
  document.body.classList.toggle('live-mode', enabled)
  dom.liveBufferField.hidden = !enabled
  if (!enabled) {
    dom.liveBadge.hidden = true
    showLiveMetrics(null)
  }
}

function clearLiveSource() {
  const source = liveSource
  liveSource = null
  liveMetricsSource = null
  liveByteSamples = []
  liveWasmStats = null
  if (pendingConnection) {
    const pending = pendingConnection
    pendingConnection = null
    pending.abort(new DOMException('Cancelled', 'AbortError'))
  }
  if (source) {
    try {
      source.close()
    } catch {
      // Ignore close failures.
    }
  }
  showLiveMetrics(null)
}

function resetLiveMetrics() {
  liveWatchPosition = -1
  liveWatchStuckSince = 0
  liveByteSamples = []
  liveMetricsSource = null
  liveWasmStats = null
  liveWaiting = false
  liveLastProgress = { rendered: 0, audio: 0 }
  showLiveMetrics(null)
}

function updateLiveWatchdog() {
  if (!currentLive || playbackEngine !== 'mpegts' || !liveSource || mpegtsPaused) {
    liveWatchPosition = -1
    liveWatchStuckSince = 0
    return
  }
  const video = dom.mseVideo
  if (video.paused || video.ended) {
    liveWatchPosition = video.currentTime
    liveWatchStuckSince = 0
    return
  }
  const position = Number.isFinite(video.currentTime) ? video.currentTime : 0
  if (liveWatchPosition < 0 || Math.abs(position - liveWatchPosition) > 0.02) {
    if (position >= 3) liveReconnectAttempt = 0
    liveWatchPosition = position
    liveWatchStuckSince = 0
    return
  }
  const now = performance.now()
  if (!liveWatchStuckSince) {
    liveWatchStuckSince = now
    liveWatchBytes = liveSource.bytesReceived
    return
  }
  const timeout = video.readyState === HTMLMediaElement.HAVE_NOTHING ? 12000 : 6000
  if (now - liveWatchStuckSince >= timeout && liveSource.bytesReceived > liveWatchBytes + 64 * 1024) {
    liveWatchStuckSince = 0
    const error = new Error('Live playback stalled')
    error.code = 'STREAM_ENDED'
    handleMseLiveError(error)
  }
}

function updateLiveMetrics() {
  updateLiveWatchdog()
  if (!currentLive || !playbackEngine || !liveSource) {
    if (!playbackEngine) showLiveMetrics(null)
    return
  }
  const now = performance.now()
  const bytes = liveSource.bytesReceived
  if (liveMetricsSource !== liveSource) {
    liveMetricsSource = liveSource
    liveByteSamples = []
  }
  const samples = liveByteSamples
  if (samples.length && bytes < samples[samples.length - 1].bytes) samples.length = 0
  samples.push({ time: now, bytes })
  while (samples.length > 2 && now - samples[1].time >= 2000) samples.shift()
  let mbps = null
  if (samples.length > 1) {
    const first = samples[0]
    const seconds = (now - first.time) / 1000
    if (seconds >= 0.5) mbps = Math.max(0, (bytes - first.bytes) * 8 / seconds / 1e6)
  }
  let buffer = null
  if (playbackEngine === 'wasm') {
    buffer = Number.isFinite(liveWasmStats?.liveLatency) ? liveWasmStats.liveLatency : null
  } else if (playbackEngine === 'mpegts') {
    const video = dom.mseVideo
    const buffered = video.buffered
    if (buffered.length) {
      const end = buffered.end(buffered.length - 1)
      const current = Number.isFinite(video.currentTime) ? video.currentTime : 0
      buffer = Math.max(0, end - current)
    }
  }
  showLiveMetrics({ mbps, buffer })
}

function wasmPlaybackStatusText(videoCodec, audioCodec, singleThread, threads) {
  const audioText = audioCodec ? codecLabel(audioCodec) : '无声'
  if (videoCodec === 'avs2') {
    const label = activeWasmInfo?.avs2Label || (singleThread ? '单线程' : `${threads} 线程`)
    return `WASM AVS2 ${label}播放中 · 音频 ${audioText}`
  }
  if (videoCodec === 'avsplus') return `WASM AVS+ 播放中 · 音频 ${audioText}`
  if (videoCodec === 'mpeg2') return `WASM MPEG-2 播放中 · 音频 ${audioText}`
  if (videoCodec === 'h264') return `WASM H.264 播放中 · 音频 ${audioText}`
  return `WASM 音频播放中 · ${audioText}`
}

function clearLiveReconnect() {
  if (liveReconnectTimer !== null) {
    clearTimeout(liveReconnectTimer)
    liveReconnectTimer = null
  }
}

function isRetryableLiveError(error) {
  const code = error?.code
  if (code === 'HTTP_ERROR') {
    const status = error.status
    return !(status >= 400 && status < 500 && status !== 408 && status !== 429)
  }
  return code === 'CONNECTION_FAILED'
    || code === 'STREAM_ENDED'
    || code === 'STALL_TIMEOUT'
    || code === 'PROBE_TIMEOUT'
    || code === 'PROBE_FAILED'
    || code === 'LIVE_TRACKS_CHANGED'
}

function scheduleLiveReconnect(attempt) {
  if (!currentLive) return
  liveReconnectAttempt = Math.max(1, attempt)
  stopPlaybackInternal()
  clearLiveReconnect()
  const delay = Math.min(5000, 500 * 2 ** (liveReconnectAttempt - 1))
  showStagePlaceholder('直播重连中…')
  setPlaybackStatus(`直播重连中（第 ${liveReconnectAttempt} 次，${(delay / 1000).toFixed(1)} 秒后重试）…`)
  setLiveBadge('reconnecting')
  dom.btnStop.disabled = false
  dom.btnPlay.disabled = true
  dom.btnPause.disabled = true
  const sequence = loadSequence
  liveReconnectTimer = setTimeout(() => {
    liveReconnectTimer = null
    if (!currentLive || sequence !== loadSequence) return
    void startLivePlayback({
      preserveSelection: true,
      fromReconnect: true,
      reconnectAttempt: liveReconnectAttempt,
    })
  }, delay)
}

function handleMseLiveError(error) {
  if (!currentLive) return
  if (isRetryableLiveError(error)) {
    scheduleLiveReconnect(liveReconnectAttempt + 1)
    return
  }
  handleLivePlaybackError(error)
}

function showLivePlayingStatus() {
  if (!currentLive) return
  liveWaiting = false
  if (playbackEngine === 'wasm') liveReconnectAttempt = 0
  clearLiveReconnect()
  if (playbackEngine === 'wasm' && activeWasmInfo) {
    const text = wasmPlaybackStatusText(
      activeWasmInfo.videoCodec,
      activeWasmInfo.audioCodec,
      activeWasmInfo.singleThread,
      activeWasmInfo.threads,
    )
    setPlaybackStatus(`直播 · ${text}`)
  } else if (playbackEngine === 'mpegts') {
    setPlaybackStatus(mpegtsBaseStatus || '直播播放中 · mpegts.js')
  }
  setLiveBadge('live')
}

function handleLiveSourceStatus(event) {
  if (!currentLive) return
  if (event.status === 'connecting' || event.status === 'probing') {
    if (liveReconnectAttempt > 0) {
      setPlaybackStatus(`直播重连中（第 ${liveReconnectAttempt} 次）…`)
      setLiveBadge('reconnecting')
      setLiveDialogStatus('重连中…')
    } else if (event.status === 'connecting') {
      setPlaybackStatus('直播连接中…')
      setLiveBadge('connecting')
      setLiveDialogStatus('连接中…')
    } else {
      setPlaybackStatus('探测直播流…')
      setLiveBadge('connecting')
      setLiveDialogStatus('探测中…')
    }
  } else if (event.status === 'reconnecting') {
    liveWaiting = true
    const attempt = event.attempt ? `（第 ${event.attempt} 次）` : ''
    setPlaybackStatus(`直播重连中${attempt}…`)
    setLiveBadge('reconnecting')
    setLiveDialogStatus('重连中…')
  } else if (event.status === 'buffering') {
    liveWaiting = true
    setPlaybackStatus('直播缓冲中…')
    setLiveBadge('buffering')
    setLiveDialogStatus('缓冲中…')
  }
}

function updateSeekDisplay() {
  if (!dom.seekBar || !dom.seekTime) return
  const duration = Number.isFinite(fileDuration) && fileDuration > 0 ? fileDuration : 0
  const current = currentPlaybackSeconds()
  dom.seekBar.disabled = !(duration > 0 && playbackEngine !== null && !pendingAacCheck && !seekInProgress)
  if (duration > 0) {
    dom.seekBar.max = String(duration)
  }
  if (!seekDragging) {
    dom.seekBar.value = String(Math.min(duration, Math.max(0, current ?? 0)))
  }
  dom.seekBar.style.setProperty('--fill', (duration ? 100 * Number(dom.seekBar.value) / duration : 0) + '%')
  const displayCurrent = seekDragging
    ? Number(dom.seekBar.value)
    : (current ?? 0)
  const total = duration > 0 || !networkRequest ? formatPlaybackTime(duration) : '--:--'
  const elapsed = formatPlaybackTime(Number.isFinite(displayCurrent) ? displayCurrent : 0)
  dom.seekTime.textContent = currentFile?.sequentialUrl ? `${elapsed} · 顺序播放` : `${elapsed} / ${total}`
}

function selectedVideoTrack() {
  const pid = Number(dom.videoTrackSelect.value)
  if (!pid) return null
  return tracks.find((track) => track.pid === pid) || null
}

function selectedAudioTrack() {
  if (!dom.audioTrackSelect.value) return null
  const pid = Number(dom.audioTrackSelect.value)
  return tracks.find((track) => track.pid === pid) || null
}

function resolveWasmVideoCodec() {
  const selected = dom.wasmCodecSelect.value
  if (selected === 'audio') return null
  if (selected === 'avsplus') return 'avsplus'
  if (selected === 'avs2') return 'avs2'
  if (selected === 'mpeg2') return 'mpeg2'
  if (selected === 'h264') return 'h264'
  const track = selectedVideoTrack()
  if (!track) return null
  if (track.codec === 'avs2') return 'avs2'
  if (track.codec === 'avs+') return 'avsplus'
  if (track.codec === 'mpeg2video') return 'mpeg2'
  if (track.codec === 'h264') return 'h264'
  return null
}

function wasmCodecLabel(codec) {
  if (codec === 'avs2') return 'AVS2'
  if (codec === 'mpeg2') return 'MPEG-2'
  if (codec === 'h264') return 'H.264'
  return 'AVS+'
}

function canUseAvs2Threads() {
  return typeof SharedArrayBuffer !== 'undefined' && window.crossOriginIsolated === true
}

function selectedThreads() {
  return dom.threadsSelect.value === 'auto' ? autoAvs2Threads() : Number(dom.threadsSelect.value)
}

function resolveAvs2PlaybackMode() {
  const threads = selectedThreads()
  const single = !canUseAvs2Threads() || threads === 1
  const mode = dom.avs2ModeSelect.value
  const label = single ? '单线程' : `${threads} 线程`
  if (mode === 'skip') return { single, skip: true, label: label + '·跳帧' }
  if (mode === 'full') return { single, skip: false, label: label + '·完整' }
  return { single, skip: single ? 'auto' : undefined, label }
}

function updatePlayerInfo() {
  if (!currentFile && !currentLive) {
    dom.playerInfo.textContent = '尚未加载文件'
    return
  }
  const videoTrack = selectedVideoTrack()
  const audioTrack = selectedAudioTrack()
  const engine = dom.engineSelect.value
  const parts = [currentLive ? `直播 ${sourceName()}` : currentFile.name]
  if (engine === 'wasm') {
    const codec = resolveWasmVideoCodec()
    if (codec === 'avs2') {
      parts.push(`引擎 WASM ${wasmCodecLabel(codec)} ${resolveAvs2PlaybackMode().label}`)
    } else {
      parts.push(codec ? `引擎 WASM ${wasmCodecLabel(codec)}` : '引擎 WASM 仅音频')
    }
    if (codec) {
      const mode = dom.deinterlaceSelect.value
      const modeText = mode === 'off' ? '关' : mode === 'force' ? '强制 50 场' : '自动'
      parts.push(`去隔行 ${modeText}`)
    }
    if (audioTrack && WASM_AUDIO_CODECS.has(audioTrack.codec)) {
      parts.push(`音频 ${codecLabel(audioTrack.codec)} → PCM`)
    } else {
      parts.push('音频：无可用音轨')
    }
  } else {
    parts.push('引擎 mpegts.js')
    if (videoTrack) parts.push(`视频 ${codecLabel(videoTrack.codec)}`)
    if (audioTrack) {
      const transcode = videoTrack && TRANSCODE_AUDIO_CODECS.has(audioTrack.codec)
      parts.push(`音频 ${codecLabel(audioTrack.codec)}${transcode ? '（优先转为 AAC）' : ''}`)
    }
  }
  dom.playerInfo.textContent = parts.join(' · ')
}

function updateTrackControlsState() {
  const videoTrack = selectedVideoTrack()
  const audioTrack = selectedAudioTrack()
  const videoSupported = Boolean(videoTrack && resolveWasmVideoCodec() !== null)
  const audioSupported = Boolean(audioTrack && WASM_AUDIO_CODECS.has(audioTrack.codec))
  const avs2Selected = resolveWasmVideoCodec() === 'avs2'
  const wasm = dom.engineSelect.value === 'wasm'
  dom.renderLabel.textContent = wasm ? '绘制提交' : '合成提交'
  dom.renderMetric.hidden = !wasm && (!videoTrack || !dom.mseVideo.requestVideoFrameCallback)
  const hasTracks = tracks.length > 0
  const benchmarking = !dom.benchmarkPage.hidden
  dom.liveBufferField.hidden = !currentLive || benchmarking
  dom.engineSelect.closest('label').hidden = benchmarking
  const showThreads = !hasTracks || (avs2Selected && (wasm || benchmarking))
  dom.threadsSelect.closest('label').hidden = !showThreads
  dom.avs2ModeSelect.closest('label').hidden = !showThreads || !avs2Selected
  const hideRenderer = benchmarking || !wasm || (hasTracks && !videoSupported)
  dom.renderBackendSelect.closest('label').hidden = hideRenderer
  dom.canvasResolution.closest('label').hidden = hideRenderer
  dom.smoothingSelect.closest('label').hidden = hideRenderer
  dom.deinterlaceSelect.closest('label').hidden = benchmarking || !wasm || (hasTracks && (!videoSupported || avs2Selected))
  dom.wasmCodecSelect.closest('label').hidden = !wasm && dom.benchmarkPage.hidden
  dom.audioOffsetInput.closest('label').hidden = benchmarking || (hasTracks && (!audioSupported || (!wasm && !hybridAudioPlayer)))
  dom.compareRow.hidden = !avs2Selected || !canUseAvs2Threads()
  const transcodable = TRANSCODE_AUDIO_CODECS.has(audioTrack?.codec)
  dom.audioHint.hidden = benchmarking || (hasTracks && (!audioSupported || (!wasm && !transcodable)))
  if (audioSupported) {
    const source = codecLabel(audioTrack.codec)
    dom.audioHintTitle.textContent = `${source} 音频`
    dom.audioRoute.textContent = !wasm && videoTrack && transcodable
      ? `${source} → AAC-LC 立体声 · 192 kbps，随视频同步播放。编码器不可用时${currentLive || currentFile?.sequentialUrl ? '静音播放' : '回退到 Web Audio'}。`
      : `${source} → PCM · Web Audio 直接播放。`
    if (wasm && transcodable) dom.audioRoute.textContent += 'mpegts.js 模式可转为 AAC-LC 立体声。'
  } else {
    dom.audioHintTitle.textContent = 'AC-3 / E-AC-3 音频'
    dom.audioRoute.textContent = defaultAudioHelp
  }
  showTracks(videoTrack, audioTrack)
  const avs2ThreadsAvailable = canUseAvs2Threads()
  dom.benchDoVideo.disabled = !videoSupported || !currentFile || Boolean(networkRequest)
  dom.benchDoAudio.disabled = !audioSupported || !currentFile || Boolean(networkRequest)
  dom.wasmCodecSelect.disabled = tracks.length === 0
  dom.threadsSelect.disabled = !avs2Selected || !avs2ThreadsAvailable
  dom.avs2ModeSelect.disabled = !avs2Selected
  updatePlayerInfo()
}

function isSelectableAudio(track) {
  return track.kind === 'audio' && track.codec !== 'dra'
}

function applyAutomaticEngine(chosenVideo, chosenAudio, supportNote = []) {
  const audioSupported = Boolean(chosenAudio && WASM_AUDIO_CODECS.has(chosenAudio.codec))
  if (chosenVideo) {
    if (chosenVideo.codec === 'avs2') {
      dom.engineSelect.value = 'wasm'
      dom.wasmCodecSelect.value = 'avs2'
    } else if (chosenVideo.codec === 'avs+') {
      dom.engineSelect.value = 'wasm'
      dom.wasmCodecSelect.value = 'avsplus'
    } else if (chosenVideo.codec === 'mpeg2video') {
      dom.engineSelect.value = 'wasm'
      dom.wasmCodecSelect.value = 'mpeg2'
    } else if (chosenVideo.codec === 'h264') {
      if (TRANSCODE_AUDIO_CODECS.has(chosenAudio?.codec) || !chosenAudio) {
        dom.engineSelect.value = 'wasm'
        dom.wasmCodecSelect.value = 'h264'
        supportNote.push('H.264 使用 WASM 解码（支持隔行识别与 50 场去隔行）')
      } else {
        dom.engineSelect.value = 'mpegts'
        dom.wasmCodecSelect.value = 'auto'
        supportNote.push(`H.264 默认使用 mpegts.js（${codecLabel(chosenAudio.codec)} 音频由浏览器 MSE 解码，可手动切换 WASM 解码）`)
      }
    } else if (
      !BROWSER_FRIENDLY_VIDEO_CODECS.has(chosenVideo.codec)
      && audioSupported
    ) {
      dom.engineSelect.value = 'wasm'
      dom.wasmCodecSelect.value = 'audio'
      supportNote.push(
        `视频 ${codecLabel(chosenVideo.codec)} 不走 WASM 视频解码，默认仅解码 ${codecLabel(chosenAudio.codec)} 音频`,
      )
    } else {
      dom.engineSelect.value = 'mpegts'
      dom.wasmCodecSelect.value = 'auto'
      supportNote.push(`视频轨为 ${codecLabel(chosenVideo.codec)}，默认使用 mpegts.js 播放`)
    }
  } else if (audioSupported) {
    dom.engineSelect.value = 'wasm'
    dom.wasmCodecSelect.value = 'audio'
    supportNote.push(`无视频轨，使用 WASM 仅音频解码 ${codecLabel(chosenAudio.codec)}`)
  }
  if (chosenAudio && !WASM_AUDIO_CODECS.has(chosenAudio.codec)) {
    supportNote.push(`音频轨为 ${codecLabel(chosenAudio.codec)}，仅 mpegts.js 可能支持`)
  }
  return supportNote
}

function populateTracks(probedTracks, { preserveSelection = false } = {}) {
  const previous = preserveSelection ? {
    video: dom.videoTrackSelect.value,
    audio: dom.audioTrackSelect.value,
    videoTrack: selectedVideoTrack(),
    audioTrack: selectedAudioTrack(),
    engine: dom.engineSelect.value,
    wasmCodec: dom.wasmCodecSelect.value,
  } : null
  tracks = probedTracks
  dom.videoTrackSelect.replaceChildren()
  dom.audioTrackSelect.replaceChildren()
  dom.trackTable.tBodies[0].replaceChildren()

  const videoTracks = tracks.filter((track) => track.kind === 'video')
  const audioTracks = tracks.filter(isSelectableAudio)

  for (const track of videoTracks) {
    const option = document.createElement('option')
    option.value = String(track.pid)
    option.textContent = `节目 ${track.programNumber} · PID ${track.pid} · ${codecLabel(track.codec)}`
    dom.videoTrackSelect.append(option)
  }
  if (videoTracks.length === 0) {
    const option = document.createElement('option')
    option.value = ''
    option.textContent = '无视频轨'
    dom.videoTrackSelect.append(option)
    dom.videoTrackSelect.disabled = true
  } else {
    dom.videoTrackSelect.disabled = false
  }

  const noAudioOption = document.createElement('option')
  noAudioOption.value = ''
  noAudioOption.textContent = '静音（不使用音频）'
  dom.audioTrackSelect.append(noAudioOption)
  for (const track of audioTracks) {
    const option = document.createElement('option')
    option.value = String(track.pid)
    option.textContent = `节目 ${track.programNumber} · PID ${track.pid} · ${codecLabel(track.codec)}`
    dom.audioTrackSelect.append(option)
  }
  dom.audioTrackSelect.disabled = audioTracks.length === 0

  const tbody = dom.trackTable.tBodies[0]
  for (const track of tracks) {
    const row = document.createElement('tr')
    const cells = [
      String(track.programNumber),
      String(track.pid),
      TRACK_KIND_LABELS[track.kind] || track.kind,
      codecLabel(track.codec),
      `0x${track.streamType.toString(16).padStart(2, '0')}`,
    ]
    for (const text of cells) {
      const cell = document.createElement('td')
      cell.textContent = text
      row.append(cell)
    }
    tbody.append(row)
  }

  // Prefer a program with a WASM-decodable video track, then the first program.
  const preferredVideo = videoTracks.find((track) => WASM_VIDEO_CODECS.has(track.codec)) || videoTracks[0] || null
  if (preferredVideo) {
    dom.videoTrackSelect.value = String(preferredVideo.pid)
  }

  if (preferredVideo) {
    const programAudios = audioTracks.filter((track) => track.programNumber === preferredVideo.programNumber)
    const preferredAudio = programAudios.find((track) => WASM_AUDIO_CODECS.has(track.codec))
      || programAudios[0]
      || (currentLive ? null : audioTracks.find(track => WASM_AUDIO_CODECS.has(track.codec)) || audioTracks[0])
    dom.audioTrackSelect.value = preferredAudio ? String(preferredAudio.pid) : ''
  } else if (audioTracks.length > 0) {
    const preferredAudio = audioTracks.find((track) => WASM_AUDIO_CODECS.has(track.codec)) || audioTracks[0]
    dom.audioTrackSelect.value = String(preferredAudio.pid)
  } else {
    dom.audioTrackSelect.value = ''
  }

  const supportNote = []
  const chosenVideo = selectedVideoTrack()
  const chosenAudio = selectedAudioTrack()
  applyAutomaticEngine(chosenVideo, chosenAudio, supportNote)
  if (previous) {
    if (videoTracks.some(track => String(track.pid) === previous.video)) {
      dom.videoTrackSelect.value = previous.video
    }
    if (previous.audio === '' || audioTracks.some(track => String(track.pid) === previous.audio)) {
      dom.audioTrackSelect.value = previous.audio
    } else {
      resetTrackSelectionForVideo()
    }
    const nextVideo = selectedVideoTrack()
    const nextAudio = selectedAudioTrack()
    const sameTracks = nextVideo?.pid === previous.videoTrack?.pid
      && nextVideo?.codec === previous.videoTrack?.codec
      && nextAudio?.pid === previous.audioTrack?.pid
      && nextAudio?.codec === previous.audioTrack?.codec
    if (sameTracks) {
      if ([...dom.engineSelect.options].some(option => option.value === previous.engine)) {
        dom.engineSelect.value = previous.engine
      }
      if ([...dom.wasmCodecSelect.options].some(option => option.value === previous.wasmCodec)) {
        dom.wasmCodecSelect.value = previous.wasmCodec
      }
    } else {
      applyAutomaticEngine(nextVideo, nextAudio)
    }
  }
  dom.probeMeta.textContent = supportNote.join(' · ')
  updateTrackControlsState()
}

function resetTrackSelectionForVideo() {
  const videoTrack = selectedVideoTrack()
  if (!videoTrack) {
    return
  }
  const audioTrack = selectedAudioTrack()
  if (audioTrack && audioTrack.programNumber === videoTrack.programNumber) {
    return
  }
  const candidates = tracks.filter(
    (track) => isSelectableAudio(track) && track.programNumber === videoTrack.programNumber,
  )
  const preferred = candidates.find((track) => WASM_AUDIO_CODECS.has(track.codec)) || candidates[0]
  dom.audioTrackSelect.value = preferred ? String(preferred.pid) : ''
}

function canPlayCurrentFile() {
  return Boolean((currentFile || currentLive) && tracks.length > 0 && !benchmarkRunning)
}

function resetPlaybackUi() {
  dom.canvasSize.value = ''
  dom.hlgBrightness.closest('label').hidden = true
  dom.hlgGain.closest('label').hidden = true
  dom.btnPause.disabled = true
  setTransport(false)
  dom.btnStop.disabled = true
  dom.btnPlay.disabled = !canPlayCurrentFile()
  dom.playerOverlay.hidden = true
  wasmPaused = false
  mpegtsPaused = false
}

function cleanupMpegts() {
  stopMseMonitor()
  if (seekFrameRequest !== null) {
    dom.mseVideo.cancelVideoFrameCallback(seekFrameRequest)
    seekFrameRequest = null
  }
  if (hybridAudioPlayer) {
    const hybrid = hybridAudioPlayer
    hybridAudioPlayer = null
    hybrid.stop()
  }
  const player = mpegtsPlayer
  mpegtsPlayer = null
  if (player) {
    try {
      player.pause()
      player.unload()
      player.detachMediaElement()
      player.destroy()
    } catch {
      // Ignore cleanup failures.
    }
  }
  const video = dom.mseVideo
  try {
    video.pause()
    video.removeAttribute('src')
    video.load()
  } catch {
    // Ignore video element cleanup failures.
  }
}

function holdMsePicture() {
  const video = dom.mseVideo
  const canvas = dom.seekFrame
  if (!canvas.hidden || !video.videoWidth || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return
  const scale = Math.min(1, 1920 / video.videoWidth)
  canvas.width = Math.round(video.videoWidth * scale)
  canvas.height = Math.round(video.videoHeight * scale)
  const context = canvas.getContext('2d')
  if (!context) return
  context.drawImage(video, 0, 0, canvas.width, canvas.height)
  canvas.hidden = false
}

function releaseMsePicture() {
  if (!dom.seekFrame.hidden) {
    dom.seekFrame.hidden = true
    dom.seekFrame.width = 0
  }
}

function stopRecordingReads() {
  timingRequest?.abort()
  timingRequest = null
  seekRequest?.abort()
  seekRequest = null
  sequentialSource?.close()
  sequentialSource = null
}

function stopPlaybackInternal({ seeking = false, keepSource = false } = {}) {
  clearLiveReconnect()
  stopRecordingReads()
  if (seeking && mpegtsPlayer) {
    holdMsePicture()
  } else {
    releaseMsePicture()
  }
  pendingAacCheck = null
  pendingWasmLoad = null
  dom.wasmLoading.hidden = true
  playbackEngine = null
  playbackSeekBaseSeconds = 0
  activeWasmInfo = null
  if (!keepSource) {
    clearLiveSource()
    resetLiveMetrics()
  } else {
    liveWaiting = false
  }
  if (mpegtsPlayer) {
    cleanupMpegts()
  }
  if (wasmPlayer) {
    const player = wasmPlayer
    wasmPlayer = null
    player.stop()
  }
  renderer?.reset({ keepPicture: seeking })
  resetPlaybackUi()
}

function stopPlaybackAndResetStage(message = '已停止，点击播放重新播放') {
  const hadPlayback = Boolean(playbackEngine || liveSource || pendingConnection || liveReconnectTimer)
  loadSequence++
  liveReconnectAttempt = 0
  stopPlaybackInternal()
  showPerformance()
  if (currentLive) {
    showStagePlaceholder('直播已停止，点击播放重新连接')
    setPlaybackStatus(hadPlayback ? '已停止' : '待机')
    setLiveBadge('stopped')
  } else if (currentFile && tracks.length > 0) {
    showStagePlaceholder(message)
    setPlaybackStatus(hadPlayback ? '已停止' : '待机')
  } else {
    showStagePlaceholder('选择 TS 文件后点击播放')
    setPlaybackStatus('待机')
  }
}

function handlePlaybackError(message) {
  stopPlaybackInternal()
  showStagePlaceholder(`播放失败：${message}`)
  setPlaybackStatus(`播放失败：${message}`, 'error')
}

function handleLivePlaybackError(error) {
  if (!currentLive) return
  if (error?.code === 'LIVE_TRACKS_CHANGED') {
    const now = performance.now()
    if (now - liveTrackRestarts.at > 15000) liveTrackRestarts = { at: now, count: 0 }
    liveTrackRestarts.count += 1
    liveTrackRestarts.at = now
    if (liveTrackRestarts.count <= 3) {
      const sequence = ++loadSequence
      stopPlaybackInternal()
      showStagePlaceholder('直播轨道已变化，正在重新连接…')
      setPlaybackStatus('直播轨道已变化，正在重新连接…')
      setLiveBadge('reconnecting')
      liveReconnectTimer = setTimeout(() => {
        liveReconnectTimer = null
        if (sequence !== loadSequence || !currentLive) return
        void startLivePlayback({ preserveSelection: false })
      }, 400)
      updatePlaybackButtons()
      return
    }
  }
  const message = error?.code
    ? describeLiveError(error, currentLive.url)
    : (error?.message || String(error))
  stopPlaybackInternal()
  showStagePlaceholder(`直播播放失败：${message}`)
  setPlaybackStatus(`直播播放失败：${message}`, 'error')
  setLiveBadge('error')
}

function describeMpegtsError(mpegts, type, detail, info, videoCodec, isLive = false) {
  if (type === mpegts.ErrorTypes?.NETWORK_ERROR) {
    if (isLive) return '直播流连接或读取失败'
    if (networkRequest) return '点播文件读取失败，请检查网络连接及服务器的 Range 支持'
    if (detail === mpegts.ErrorDetails?.NETWORK_STATUS_CODE_INVALID) {
      return '本地文件读取失败'
    }
    if (detail === mpegts.ErrorDetails?.NETWORK_TIMEOUT) {
      return '本地文件读取超时'
    }
    if (detail === mpegts.ErrorDetails?.NETWORK_UNRECOVERABLE_EARLY_EOF) {
      return '文件读取提前结束'
    }
    return '本地文件读取错误'
  }
  if (type === mpegts.ErrorTypes?.MEDIA_ERROR) {
    if (
      detail === mpegts.ErrorDetails?.MEDIA_CODEC_UNSUPPORTED
      || detail === mpegts.ErrorDetails?.MEDIA_MSE_ERROR
    ) {
      if (WASM_VIDEO_CODECS.has(videoCodec)) {
        return `当前浏览器不支持 ${codecLabel(videoCodec)} 视频编码；请切换到 WASM 解码`
      }
      if (videoCodec === 'hevc') {
        return '当前浏览器或系统不支持 HEVC 解码，可尝试 Safari 或改用 WASM 解码（若为 AVS 编码）'
      }
      return '当前浏览器不支持该视频/音频编码，请切换浏览器或编码轨'
    }
    if (
      detail === mpegts.ErrorDetails?.MEDIA_FORMAT_UNSUPPORTED
      || detail === mpegts.ErrorDetails?.MEDIA_FORMAT_ERROR
    ) {
      return isLive ? '直播流格式无法识别或已损坏' : 'TS 文件格式无法识别或已损坏'
    }
    return isLive ? '浏览器播放该直播流失败' : '浏览器播放该 TS 文件失败'
  }
  const infoText = typeof info === 'string'
    ? info
    : info && typeof info === 'object' && 'msg' in info
      ? String(info.msg)
      : ''
  return infoText ? `mpegts.js 播放失败：${infoText}` : 'mpegts.js 播放失败'
}

async function connectLiveTsSource(url, { signal, sequence, initialStream }) {
  let source
  source = await openLiveTsSource(url, {
    signal, initialStream,
    reconnect: { minDelay: 500, maxDelay: 5000, factor: 2, stallTimeout: 8000, probeTimeout: 12000 },
    onStatus(event) {
      if (liveSource === source && sequence === loadSequence) handleLiveSourceStatus(event)
    },
  })
  if (sequence !== loadSequence || signal?.aborted) {
    source.close()
    throw signal?.reason ?? new DOMException('Source changed', 'AbortError')
  }
  liveSource = source
  liveMetricsSource = null
  liveByteSamples = []
  liveWasmStats = null
  try {
    const info = await source.probe()
    if (sequence !== loadSequence || signal?.aborted || liveSource !== source) {
      if (liveSource === source) liveSource = null
      source.close()
      throw signal?.reason ?? new DOMException('Source changed', 'AbortError')
    }
    return { source, info }
  } catch (error) {
    if (liveSource === source) {
      liveSource = null
      liveMetricsSource = null
      source.close()
    }
    throw error
  }
}

function prepareLiveUi(url) {
  currentLive = { url, redactedUrl: redactUrl(url) }
  liveReconnectAttempt = 0
  setLiveMode(true)
  dom.fileMeta.hidden = false
  dom.dropZone.hidden = true
  dom.dropTitle.textContent = currentLive.redactedUrl
  dom.dropHint.textContent = 'MPEG-TS 直播'
  setIcon(dom.metaIcon, 'broadcast')
  showLiveSource(currentLive.redactedUrl)
  dom.videoTrackSelect.replaceChildren(new Option('探测中…', ''))
  dom.audioTrackSelect.replaceChildren(new Option('探测中…', ''))
  dom.videoTrackSelect.disabled = true
  dom.audioTrackSelect.disabled = true
  dom.trackTable.tBodies[0].replaceChildren()
  dom.probeMeta.textContent = ''
  dom.btnPlay.disabled = true
  dom.btnStop.disabled = true
  dom.btnPause.disabled = true
  showStagePlaceholder('正在连接直播流…')
  setPlaybackStatus('直播连接中…')
  setLiveBadge('connecting')
}

async function startNetworkFromDialog(url, signal, mode) {
  if (benchmarkRunning) throw new Error('解码性能测试运行中，请稍后再试')
  const sequence = ++loadSequence
  resetFileState()
  const request = new AbortController()
  networkRequest = request
  const cancel = () => {
    if (sequence !== loadSequence) return
    loadSequence++
    resetFileState()
  }
  signal.addEventListener('abort', cancel, { once: true })
  setPlaybackStatus('正在连接网络地址…')
  const timeout = setTimeout(() => request.abort(new DOMException('Timed out', 'TimeoutError')), 12000)
  try {
    const input = mode === 'live' ? null : await openHttpInput(url, {
      signal: request.signal, allowStream: true,
    })
    request.signal.throwIfAborted()
    if (input && (!input.live || mode === 'file')) {
      setLiveDialogStatus('正在解析点播文件…')
      const source = input.stream
        ? await openTsSource(input.stream, { live: false, signal: request.signal })
        : null
      const file = source ? { size: input.size, sequentialUrl: url } : input
      file.name = redactUrl(url)
      await prepareRecording(file, sequence, source)
      request.signal.throwIfAborted()
      clearTimeout(timeout)
      if (sequence !== loadSequence) return
      await startPlayback(source)
      return
    }
    prepareLiveUi(url)
    const { info } = await connectLiveTsSource(url, {
      signal: request.signal, sequence, initialStream: input?.stream,
    })
    clearTimeout(timeout)
    if (sequence !== loadSequence) throw new DOMException('Source changed', 'AbortError')
    populateTracks(info.tracks)
    showLiveSource(currentLive.redactedUrl)
    dom.benchStatus.textContent = '直播流不支持性能测试，请先打开本地 MPEG-TS 文件'
    await startLivePlaybackEngine(sequence)
    return true
  } catch (error) {
    const reason = request.signal.reason ?? error
    if (sequence === loadSequence) resetFileState()
    throw reason
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
  }
}

async function startLivePlayback({
  preserveSelection = true,
  fromReconnect = false,
  reconnectAttempt = 0,
} = {}) {
  if (!currentLive) return false
  liveReconnectAttempt = fromReconnect ? reconnectAttempt : 0
  const sequence = ++loadSequence
  const controller = new AbortController()
  pendingConnection = controller
  dom.btnPlay.disabled = true
  dom.btnStop.disabled = false
  dom.btnPause.disabled = true
  setPlaybackStatus(fromReconnect ? `直播重连中（第 ${reconnectAttempt} 次）…` : '直播连接中…')
  setLiveBadge(fromReconnect ? 'reconnecting' : 'connecting')
  showStagePlaceholder(fromReconnect ? '直播重连中…' : '正在连接直播流…')
  try {
    const { info } = await connectLiveTsSource(currentLive.url, {
      signal: controller.signal,
      sequence,
    })
    if (sequence !== loadSequence) return false
    populateTracks(info.tracks, { preserveSelection })
    showLiveSource(currentLive.redactedUrl)
    stopPlaybackInternal({ keepSource: true })
    if (sequence !== loadSequence) return false
    await startLivePlaybackEngine(sequence)
    return true
  } catch (error) {
    if (sequence === loadSequence) {
      stopPlaybackInternal()
      if (error?.name === 'AbortError') {
        showStagePlaceholder('直播已停止，点击播放重新连接')
        setPlaybackStatus('已停止')
        setLiveBadge('stopped')
      } else if (fromReconnect && isRetryableLiveError(error)) {
        scheduleLiveReconnect(reconnectAttempt + 1)
      } else {
        handleLivePlaybackError(error)
      }
    }
    return false
  } finally {
    if (pendingConnection === controller) pendingConnection = null
  }
}

async function startLivePlaybackEngine(sequence) {
  if (!currentLive || !liveSource || sequence !== loadSequence) return
  resetLiveMetrics()
  liveWaiting = true
  setPlaybackStatus('直播缓冲中…')
  setLiveBadge('buffering')
  showStagePlaceholder('正在缓冲直播…')
  dom.btnStop.disabled = false
  if (dom.engineSelect.value === 'mpegts') {
    await startMpegtsSession({ liveSource })
  } else {
    await startWasmPlayback({ source: liveSource })
  }
}

function showWasmLoading(kind, ready) {
  const audio = WASM_AUDIO_CODECS.has(kind)
  let moduleName = 'AAC 编码器'
  if (kind !== 'aac-encoder') {
    const codec = audio ? codecLabel(selectedAudioTrack()?.codec || 'ac3') : wasmCodecLabel(kind)
    moduleName = `${codec} 解码器`
  }
  const message = `正在加载 WASM ${moduleName}…`
  const benchmark = benchmarkRunning
  const status = benchmark ? dom.benchStatus : dom.wasmLoading
  pendingWasmLoad = ready
  status.textContent = message
  if (benchmark) {
    status.classList.add('wasm-loading')
  } else {
    status.hidden = !dom.seekFrame.hidden || (seekInProgress && playbackEngine === 'wasm')
    if (!mpegtsPlayer) setPlaybackStatus(message)
  }

  function finish() {
    if (pendingWasmLoad !== ready) return
    pendingWasmLoad = null
    if (benchmark) {
      status.classList.remove('wasm-loading')
      status.textContent = audio ? '正在测试音频解码…' : '正在测试视频解码…'
    } else {
      status.hidden = true
    }
  }
  ready.then(finish, finish)
}

async function startMpegtsSession(options = {}) {
  const stream = options.liveSource ?? options.source
  const isLive = Boolean(stream?.live)
  const file = options.file ?? (stream ? null : currentFile)
  if (!file && !stream) return
  if (isLive) stream.setReconnect(false)
  playbackSeekBaseSeconds = options.seekBaseSeconds ?? 0
  if (!window.mpegts) {
    handlePlaybackError('mpegts.js 未加载')
    return
  }
  const mpegts = window.mpegts
  const videoTrack = selectedVideoTrack()
  const audioTrack = selectedAudioTrack()
  const wasmAudio = Boolean(audioTrack && TRANSCODE_AUDIO_CODECS.has(audioTrack.codec))
  const remuxCandidate = Boolean(videoTrack && wasmAudio)
  dom.mseVideo.style.visibility = 'hidden'
  setStage('video')
  dom.playerOverlay.hidden = true
  showPerformance()
  playbackEngine = 'mpegts'
  dom.btnPlay.disabled = true
  dom.btnStop.disabled = false
  setTransport(true)

  let useRemuxAudio = false
  if (remuxCandidate) {
    const check = isAacTranscodeSupported()
    pendingAacCheck = check
    showWasmLoading('aac-encoder', check)
    useRemuxAudio = await check
    if (pendingAacCheck !== check || stream?.signal.aborted) return
    pendingAacCheck = null
  }
  const streamMutedAudio = Boolean(stream) && wasmAudio && !useRemuxAudio
  const useHybridAudio = wasmAudio && !useRemuxAudio && !stream
  // Always hide audio from mpegts.js when WASM decodes it separately (hybrid
  // WebAudio path), and when the user explicitly selected no audio track.
  // The remux path feeds AAC audio to mpegts.js instead, so audio stays on.
  const disableMpegtsAudio = !audioTrack || useHybridAudio || streamMutedAudio
  if (wasmAudio) {
    if (useRemuxAudio) {
      dom.audioRoute.textContent = `${codecLabel(audioTrack.codec)} → AAC-LC · 立体声 · 192 kbps`
    } else if (stream) {
      dom.audioRoute.textContent = `${codecLabel(audioTrack.codec)} → 音频转码不可用，视频将静音播放`
    } else {
      dom.audioRoute.textContent = `${codecLabel(audioTrack.codec)} → PCM · Web Audio 混合播放`
    }
  }
  const bufferedAhead = () => {
    const video = dom.mseVideo
    const buffered = video.buffered
    if (!buffered.length) return 0
    const end = buffered.end(buffered.length - 1)
    const current = Number.isFinite(video.currentTime) ? video.currentTime : 0
    return Math.max(0, end - current)
  }
  let LoaderClass
  if (stream) {
    const streamOptions = {
      source: stream,
      getBufferedAhead: bufferedAhead,
      maxBufferedSeconds: isLive ? Math.max(2.5, liveConfig().targetLatency + 2) : 30,
    }
    if (!useRemuxAudio && videoTrack && tracks.some(track =>
      (track.kind === 'video' && track !== videoTrack)
      || (track.kind === 'audio' && (disableMpegtsAudio || track !== audioTrack)))) {
      streamOptions.videoTrack = videoTrack
      if (!disableMpegtsAudio) streamOptions.audioTrack = audioTrack
    }
    LoaderClass = useRemuxAudio
      ? createLiveRemuxAudioLoader(mpegts, {
          ...streamOptions, videoTrack, audioTrack, onLoading: showWasmLoading,
        })
      : createLiveTsLoader(mpegts, streamOptions)
  } else {
    LoaderClass = useRemuxAudio
      ? createRemuxAudioLoader(mpegts, file, videoTrack, audioTrack, showWasmLoading)
      : createFileBlobLoader(mpegts, file)
  }
  if (isLive) {
    if (useRemuxAudio) {
      mpegtsBaseStatus = `直播播放中 · mpegts.js + WASM ${codecLabel(audioTrack.codec)}→AAC`
    } else if (streamMutedAudio) {
      mpegtsBaseStatus = '直播播放中 · mpegts.js（音频不可用）'
    } else if (!audioTrack) {
      mpegtsBaseStatus = '直播播放中 · mpegts.js（音频已静音）'
    } else {
      mpegtsBaseStatus = '直播播放中 · mpegts.js'
    }
  } else if (useRemuxAudio) {
    mpegtsBaseStatus = `mpegts.js · WASM ${codecLabel(audioTrack.codec)}→AAC 音频`
  } else if (useHybridAudio) {
    mpegtsBaseStatus = `mpegts.js 视频 + WASM ${codecLabel(audioTrack.codec)} 音频`
  } else if (!audioTrack) {
    mpegtsBaseStatus = 'mpegts.js 播放中（音频已静音）'
  } else {
    mpegtsBaseStatus = 'mpegts.js 播放中'
  }

  dom.btnPause.disabled = false
  if (isLive) {
    if (useRemuxAudio) {
      setPlaybackStatus(`直播缓冲中…（${codecLabel(audioTrack.codec)} 转 AAC）`)
    } else {
      setPlaybackStatus(disableMpegtsAudio ? '直播缓冲中…（音频已静音）' : '直播缓冲中…')
    }
    setLiveBadge('buffering')
  } else if (useRemuxAudio) {
    setPlaybackStatus(`mpegts.js + WASM ${codecLabel(audioTrack.codec)}→AAC 加载中…`)
  } else if (useHybridAudio) {
    setPlaybackStatus(`mpegts.js + WASM ${codecLabel(audioTrack.codec)} 加载中…`)
  } else {
    setPlaybackStatus(disableMpegtsAudio ? 'mpegts.js 加载中（音频已静音）…' : 'mpegts.js 加载中…')
  }

  const targetLatency = liveConfig().targetLatency
  const liveSettings = isLive ? {
    isLive: true,
    liveBufferLatencyChasing: true,
    liveBufferLatencyMaxLatency: Math.max(1.2, targetLatency + 0.9),
    liveBufferLatencyMinRemain: Math.min(0.4, targetLatency * 0.6),
    enableStashBuffer: false,
    lazyLoad: false,
  } : {}
  const dataSource = stream
    ? {
        type: 'mse',
        isLive,
        url: isLive ? 'live-stream' : 'sequential-file',
        ...(disableMpegtsAudio ? { hasAudio: false } : {}),
      }
    : {
        type: 'mse',
        isLive: false,
        url: 'local-file',
        filesize: file.size,
        file,
        ...(disableMpegtsAudio ? { hasAudio: false } : {}),
      }
  let player
  try {
    player = mpegts.createPlayer(
      dataSource,
      {
        enableWorker: false,
        customLoader: LoaderClass,
        enableStashBuffer: true,
        lazyLoad: !stream,
        lazyLoadMaxDuration: 30,
        lazyLoadRecoverDuration: 10,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 10,
        ...liveSettings,
      },
    )
  } catch (error) {
    if (isLive) {
      handleLivePlaybackError(error instanceof Error ? error : new Error(String(error)))
    } else {
      handlePlaybackError(error instanceof Error ? error.message : String(error))
    }
    return
  }
  mpegtsPlayer = player

  let hybridInfo = null
  let hybridFailed = false
  let lastMediaInfo = null
  const refreshPlayerInfo = (info) => {
    const displayInfo = info || { videoCodec: videoTrack?.codec || '' }
    const fps = displayInfo.fps ? `${Number(displayInfo.fps).toFixed(2)} fps` : ''
    let audioText
    if (useRemuxAudio) {
      audioText = `音频 ${codecLabel(audioTrack.codec)}→AAC（WASM 转码）`
    } else if (useHybridAudio && !hybridFailed) {
      audioText = `WASM ${codecLabel(audioTrack.codec)} 音频`
      if (hybridInfo) {
        audioText += ` ${hybridInfo.sampleRate} Hz ${hybridInfo.channels} ch`
      }
    } else if (hybridFailed || streamMutedAudio) {
      audioText = '音频已静音（WASM 解码失败）'
    } else if (displayInfo.audioCodec) {
      audioText = `音频 ${displayInfo.audioCodec}`
    } else if (!audioTrack) {
      audioText = '音频已静音'
    } else {
      audioText = '无音频'
    }
    showTracks(videoTrack, audioTrack, {
      width: displayInfo.width,
      height: displayInfo.height,
      sourceFps: displayInfo.fps,
      audioSampleRate: hybridInfo?.sampleRate ?? displayInfo.audioSampleRate,
      audioChannels: hybridInfo?.channels ?? displayInfo.audioChannelCount,
      output: audioText,
    })
    const parts = [
      currentLive ? `直播 ${sourceName()}` : sourceName(),
      'mpegts.js',
      displayInfo.width && displayInfo.height ? `${displayInfo.width}×${displayInfo.height}` : '',
      fps,
      displayInfo.videoCodec ? `视频 ${displayInfo.videoCodec}` : '',
      audioText,
    ].filter(Boolean)
    dom.playerInfo.textContent = parts.join(' · ')
  }

  let hybrid = null
  if (useHybridAudio) {
    const handleHybridFailure = (error) => {
      if (hybridAudioPlayer !== hybrid) return
      hybridAudioPlayer = null
      hybridFailed = true
      mpegtsBaseStatus = 'mpegts.js 视频播放中（WASM 音频已静音）'
      refreshPlayerInfo(lastMediaInfo)
      setPlaybackStatus(
        `WASM ${codecLabel(audioTrack.codec)} 音频不可用：${error instanceof Error ? error.message : String(error)}`,
        'warn',
      )
    }
    hybrid = new HybridAudioPlayer({
      onLoading: showWasmLoading,
      video: dom.mseVideo,
      onError: handleHybridFailure,
      onAudioInfo: (info) => {
        if (mpegtsPlayer !== player || hybridAudioPlayer !== hybrid) return
        hybridInfo = info
        refreshPlayerInfo(lastMediaInfo)
      },
    })
    hybrid.setVolume(volumeLevel())
    dom.audioOffsetInput.closest('label').hidden = false
    hybridAudioPlayer = hybrid
    void hybrid.start({
      file,
      audioTrack,
      videoPid: videoTrack?.pid ?? null,
      audioOffsetMs: Number(dom.audioOffsetInput.value) || 0,
    }).catch(handleHybridFailure)
  }

  player.on(mpegts.Events.ERROR, (type, detail, info) => {
    if (mpegtsPlayer !== player) {
      return
    }
    if (isLive) {
      const liveCode = info && typeof info === 'object' && typeof info.liveCode === 'string'
        ? info.liveCode
        : undefined
      if (liveCode) {
        const error = new Error(info?.msg || 'Live stream error')
        error.code = liveCode
        if (Number.isFinite(info?.liveStatus)) error.status = info.liveStatus
        handleMseLiveError(error)
      } else {
        const message = describeMpegtsError(mpegts, type, detail, info, videoTrack?.codec, true)
        handleMseLiveError(new Error(message))
      }
      return
    }
    handlePlaybackError(describeMpegtsError(mpegts, type, detail, info, videoTrack?.codec))
  })
  player.on(mpegts.Events.MEDIA_INFO, (info) => {
    if (mpegtsPlayer !== player) {
      return
    }
    lastMediaInfo = info
    refreshPlayerInfo(info)
    if (!isLive || !liveWaiting) setPlaybackStatus(mpegtsBaseStatus)
  })
  player.on(mpegts.Events.STATISTICS_INFO, (stats) => {
    if (mpegtsPlayer !== player || dom.mseVideo.paused) return
    const quality = dom.mseVideo.getVideoPlaybackQuality?.()
    const droppedFrames = quality?.droppedVideoFrames ?? stats.droppedFrames ?? 0
    dom.dropped.textContent = droppedFrames
  })

  try {
    player.attachMediaElement(dom.mseVideo)
    if (!dom.seekFrame.hidden && dom.mseVideo.requestVideoFrameCallback) {
      seekFrameRequest = dom.mseVideo.requestVideoFrameCallback(() => {
        if (mpegtsPlayer !== player) return
        seekFrameRequest = null
        dom.mseVideo.style.visibility = ''
        releaseMsePicture()
      })
    }
    player.load()
    await player.play()
  } catch (error) {
    if (mpegtsPlayer === player) {
      const name = error instanceof DOMException ? error.name : ''
      if (name === 'NotAllowedError') {
        dom.btnPause.disabled = false
        setTransport(true, true)
        setPlaybackStatus('浏览器拦截了自动播放，请点击「继续」或视频控件播放')
      } else if (isLive) {
        handleMseLiveError(error instanceof Error ? error : new Error(String(error)))
      } else {
        handlePlaybackError(error instanceof Error ? error.message : String(error))
      }
    }
  }
}

function handleWasmState(state) {
  if (playbackEngine !== 'wasm' || !wasmPlayer) {
    return
  }
  if (state.status === 'loading') {
    const loadingLabel = state.videoCodec
      ? `WASM ${wasmCodecLabel(state.videoCodec)}`
      : `WASM ${state.audioCodec ? codecLabel(state.audioCodec) : ''} 音频`
    if (currentLive) {
      setPlaybackStatus(`直播缓冲中…（加载 ${loadingLabel} 解码器）`)
      setLiveBadge('buffering')
    } else {
      setPlaybackStatus(`加载 ${loadingLabel} 解码器…`)
    }
    dom.playerOverlay.hidden = true
    dom.btnPause.disabled = true
    dom.btnStop.disabled = false
  } else if (state.status === 'playing') {
    dom.btnPause.disabled = false
    setTransport(true)
    dom.btnStop.disabled = false
    wasmPaused = false
    const audioText = state.audioCodec ? codecLabel(state.audioCodec) : '无声'
    if (state.videoCodec === 'avs2' && activeWasmInfo) {
      activeWasmInfo.singleThread = Boolean(state.singleThread)
      if (state.singleThread && state.threads === 1 && activeWasmInfo.threads > 1) {
        activeWasmInfo.avs2Label = '单线程回退'
      }
    }
    if (currentLive && liveWaiting) {
      setPlaybackStatus('直播缓冲中…')
      setLiveBadge('buffering')
    } else {
      const statusText = wasmPlaybackStatusText(
        state.videoCodec, state.audioCodec, state.singleThread, state.threads,
      )
      setPlaybackStatus(currentLive ? `直播 · ${statusText}` : statusText)
      if (currentLive) setLiveBadge('live')
    }
    dom.playerOverlay.hidden = false
    if (state.videoCodec) {
      dom.playerOverlay.hidden = seekInProgress
      dom.playerOverlay.textContent = '等待画面…'
    } else {
      dom.stagePlaceholder.hidden = false
      dom.stagePlaceholder.textContent = `音频播放中 · ${audioText}`
      dom.playerOverlay.textContent = '音频播放中…'
    }
  } else if (state.status === 'paused') {
    setTransport(true, true)
    wasmPaused = true
    setPlaybackStatus('已暂停')
    if (currentLive) setLiveBadge('stopped')
  }
}

function updateCanvasResolution() {
  if (!renderer) return
  const select = dom.canvasResolution
  let limit = Infinity
  if (select.value === 'auto') {
    // Account for letterboxing. A 2× desktop window often lands just
    // above 1080p, where jumping straight to a 4K float canvas is costly.
    const width = Math.min(dom.stage.clientWidth, dom.stage.clientHeight * 16 / 9)
    const pixels = width * window.devicePixelRatio
    if (!pixels) return
    if (pixels <= 1280) limit = 1280
    else if (pixels <= 2560) limit = 1920
  } else if (select.value !== 'source') {
    limit = Number(select.value)
  }
  renderer.setCanvasLimit(limit)
  if (dom.canvasSize.value) updateCanvasLabel()
}

function updateCanvasLabel() {
  const canvas = dom.wasmCanvas
  const size = `${canvas.width}×${canvas.height}`
  if (dom.canvasSize.value !== size) dom.canvasSize.value = size
}

function handleWasmStats(stats) {
  if (playbackEngine !== 'wasm' || !wasmPlayer) {
    return
  }
  if (currentLive) {
    liveWasmStats = stats
    const rendered = stats.renderedFrames ?? 0
    const audio = stats.audioFrames ?? 0
    if (liveWaiting && liveSource?.status === 'buffering'
      && (rendered > liveLastProgress.rendered || audio > liveLastProgress.audio)) {
      showLivePlayingStatus()
    }
    liveLastProgress = { rendered, audio }
  }
  if (stats.width) updateCanvasLabel()
  const hlgControl = dom.hlgBrightness
  const showHlg = stats.renderBackend === 'webgpu' && stats.hdrMode === 'HLG'
  hlgControl.closest('label').hidden = !showHlg
  dom.hlgGain.closest('label').hidden = !showHlg || !renderer.useHlgHdr
  if (showHlg) {
    const label = renderer.hdrDisplay?.matches ? '自动（HDR）' : '自动（SDR）'
    if (hlgControl.options[0].text !== label) hlgControl.options[0].text = label
  }
  const audioLabel = activeWasmInfo?.audioCodec
    ? codecLabel(activeWasmInfo.audioCodec)
    : '无声'
  showPerformance(stats.audioOnly ? { heapBytes: stats.heapBytes } : stats)
  showTracks(selectedVideoTrack(), selectedAudioTrack(), {
    ...stats,
    output: activeWasmInfo?.audioCodec ? 'PCM · Web Audio' : '静音',
  })
  if (stats.audioOnly) {
    const formatText = stats.audioSampleRate
      ? `${stats.audioSampleRate} Hz · ${stats.audioChannels} 声道`
      : '解析中'
    dom.playerOverlay.hidden = false
    dom.playerOverlay.textContent = `${currentLive ? 'LIVE · ' : ''}${audioLabel} ${formatText} · 已调度 ${stats.audioFrames} 帧 · ${stats.elapsed.toFixed(1)} s`
    dom.stagePlaceholder.hidden = false
    dom.stagePlaceholder.textContent = `WASM 音频播放中 · ${audioLabel} · ${formatText}`
    dom.playerInfo.textContent = `${currentLive ? `直播 ${sourceName()}` : sourceName()} · WASM 仅音频 · ${audioLabel} · 音频 ${stats.audioFrames} 帧 / 已播放 ${stats.elapsed.toFixed(1)} s`
    return
  }
  const codecText = activeWasmInfo?.videoCodec
    ? activeWasmInfo.videoCodec === 'avs2'
      ? `${wasmCodecLabel(activeWasmInfo.videoCodec)} ${activeWasmInfo.avs2Label || (activeWasmInfo.singleThread ? '单线程' : `${activeWasmInfo.threads} 线程`)}`
      : wasmCodecLabel(activeWasmInfo.videoCodec)
    : 'WASM'
  const audioText = activeWasmInfo?.audioCodec
    ? `音频 ${audioLabel}`
    : '无声'
  if (stats.width > 0) {
    const deinterlaced = Boolean(stats.deinterlaced)
    const deinterlaceTag = deinterlaced ? ' · 去隔行' : ''
    dom.playerOverlay.hidden = false
    const backend = stats.renderBackend === 'webgpu' ? 'WebGPU'
      : dom.renderBackendSelect.value === 'webgpu' ? 'WebGL2 回退' : 'WebGL2'
    const hdrTag = stats.hdrMode
      ? ` · ${stats.hdrMode} · HDR 画布`
      : (stats.hdrRequested ? ` · ${stats.colorSpace.transfer === 16 ? 'PQ' : 'HLG'} 片源 · SDR 画布` : '')
    dom.playerOverlay.textContent = `${currentLive ? 'LIVE · ' : ''}${stats.width}×${stats.height} ${stats.bitDepth}-bit · ${backend}${hdrTag}${deinterlaceTag}`
    const audioFrames = stats.audioFrames > 0 ? ` · 音频 ${stats.audioFrames} 帧` : ''
    dom.playerInfo.textContent = `${currentLive ? `直播 ${sourceName()}` : sourceName()} · WASM ${codecText} · ${audioText} · 解码 ${stats.decodedFrames} 帧 / 渲染 ${stats.renderedFrames} ${deinterlaced ? '场' : '帧'}${audioFrames}`
  } else {
    dom.playerOverlay.hidden = false
    dom.playerOverlay.textContent = `解码中… 已解码 ${stats.decodedFrames} 帧`
  }
}

function handleWasmEnded() {
  if (playbackEngine !== 'wasm') {
    return
  }
  if (currentLive) {
    wasmPlayer = null
    playbackEngine = null
    activeWasmInfo = null
    stopPlaybackInternal()
    showStagePlaceholder('直播已结束，点击播放重新连接')
    setPlaybackStatus('直播已结束')
    setLiveBadge('stopped')
    return
  }
  stopRecordingReads()
  const wasAudioOnly = Boolean(activeWasmInfo && !activeWasmInfo.videoCodec)
  wasmPlayer = null
  playbackEngine = null
  activeWasmInfo = null
  resetPlaybackUi()
  dom.btnStop.disabled = true
  if (wasAudioOnly) {
    showStagePlaceholder('播放完成，点击播放重新播放')
  } else {
    dom.playerOverlay.hidden = false
    dom.playerOverlay.textContent = '播放完成'
  }
  setPlaybackStatus('播放完成')
}

function replaceRenderCanvas() {
  renderer?.dispose()
  renderer = null
  // A canvas cannot change context type after the first successful getContext.
  const canvas = dom.wasmCanvas.cloneNode(false)
  dom.wasmCanvas.replaceWith(canvas)
  dom.wasmCanvas = canvas
}

function handleWasmError(error) {
  if (playbackEngine !== 'wasm') {
    return
  }
  wasmPlayer = null
  playbackEngine = null
  activeWasmInfo = null
  if (currentLive) {
    handleLivePlaybackError(error)
    return
  }
  stopRecordingReads()
  resetPlaybackUi()
  updatePlayerInfo()
  const message = error.code === 'AVS2_DPB_ALLOC_FAILED'
    ? 'AVS2 解码内存不足，请关闭其他播放页面或刷新后重试'
    : `播放失败：${error.message || String(error)}`
  showStagePlaceholder(message)
  setPlaybackStatus(message, 'error')
}

async function startWasmPlayback(options = {}) {
  const source = options.source ?? null
  const activeSource = source ?? (currentLive && liveSource ? liveSource : null)
  const isLive = Boolean(activeSource?.live)
  const file = options.file ?? (activeSource ? null : currentFile)
  const videoTrack = selectedVideoTrack()
  playbackSeekBaseSeconds = options.seekBaseSeconds ?? 0
  const codec = resolveWasmVideoCodec()
  if (!file && !activeSource) {
    return
  }
  if (codec && !videoTrack) {
    const message = '未找到可用的视频轨道'
    if (currentLive) handleLivePlaybackError(new Error(message))
    else handlePlaybackError(message)
    return
  }
  // AVS2 automatically falls back to the single-thread WASM module when
  // SharedArrayBuffer / cross-origin isolation is unavailable.

  let audioTrack = selectedAudioTrack()
  let audioNote = ''
  if (audioTrack && !WASM_AUDIO_CODECS.has(audioTrack.codec)) {
    audioNote = `所选音频轨为 ${codecLabel(audioTrack.codec)}，WASM 暂不支持该音轨，将静音播放`
    audioTrack = null
  } else if (!audioTrack && codec) {
    audioNote = '未选择可用音频轨，将静音播放'
  }
  if (!codec && !audioTrack) {
    const message = `当前轨道组合无可用的 WASM 解码内容：视频需 H.264 / AVS+ / AVS2 / MPEG-2，音频需 AC-3 / E-AC-3 / AAC / MPEG Audio${videoTrack ? `（当前视频为 ${codecLabel(videoTrack.codec)}）` : ''}`
    if (currentLive) handleLivePlaybackError(new Error(message))
    else handlePlaybackError(message)
    return
  }

  const threads = selectedThreads()
  const avs2Mode = codec === 'avs2' ? resolveAvs2PlaybackMode() : null
  showPerformance()
  playbackEngine = 'wasm'
  activeWasmInfo = {
    videoCodec: codec,
    threads,
    avs2Label: avs2Mode?.label ?? null,
    audioCodec: audioTrack?.codec ?? null,
    audioNote,
  }
  if (codec) {
    setStage('canvas')
  } else {
    setStage('placeholder')
    dom.stagePlaceholder.hidden = false
    dom.stagePlaceholder.textContent = `WASM ${codecLabel(audioTrack.codec)} 音频启动中…`
  }
  dom.playerOverlay.hidden = true
  dom.btnPlay.disabled = true
  dom.btnStop.disabled = false
  dom.btnPause.disabled = true
  setTransport(true)
  let player
  player = new WasmPlayer({
    onLoading: showWasmLoading,
    onWarning(event) {
      if (wasmPlayer !== player) return
      if (event.code === 'avs2-memory-fallback' && activeWasmInfo) {
        activeWasmInfo.threads = event.threads
        activeWasmInfo.avs2Label = `${event.threads} 线程（内存回退）`
        setPlaybackStatus(`${currentLive ? '直播 · ' : ''}AVS2 内存不足，已降至 ${event.threads} 线程播放`)
      }
      if (event.code === 'audio-unavailable' && activeWasmInfo) {
        activeWasmInfo.audioCodec = null
        dom.audioRoute.textContent = '音频解码器加载失败，已切换为静音播放。'
      }
    },
    async getRenderer(signal) {
      if (renderer?.error) replaceRenderCanvas()
      if (renderer) return renderer
      const next = await createVideoRenderer(dom.wasmCanvas, {
        backend: dom.renderBackendSelect.value, signal,
      })
      if (signal.aborted) {
        next.dispose()
        signal.throwIfAborted()
      }
      if (next.backend === 'webgpu') {
        next.hlgBrightness = dom.hlgBrightness.value
        next.hlgGain = dom.hlgGain.valueAsNumber
      }
      renderer = next
      updateCanvasResolution()
      return renderer
    },
    deinterlace: dom.deinterlaceSelect.value,
    smoothing: dom.smoothingSelect.value,
    onState: state => {
      if (wasmPlayer === player) handleWasmState(state)
    },
    onStats: stats => {
      if (wasmPlayer === player) handleWasmStats(stats)
    },
    onEnded: () => {
      if (wasmPlayer === player) handleWasmEnded()
    },
    onError: error => {
      if (wasmPlayer === player) handleWasmError(error)
    },
  })
  player.setVolume(volumeLevel())
  wasmPlayer = player
  try {
    await player.start({
      file: file ?? undefined,
      source: activeSource ?? undefined,
      live: isLive,
      liveConfig: isLive ? liveConfig() : undefined,
      videoTrack: codec ? videoTrack : null,
      videoCodec: codec,
      audioTrack,
      threads,
      avs2SingleThread: avs2Mode?.single,
      skipNonReferenceFrames: avs2Mode?.skip,
      audioOffsetMs: Number(dom.audioOffsetInput.value) || 0,
      seekTargetPts: options.seekTargetPts ?? null,
    })
  } catch (error) {
    if (wasmPlayer === player) {
      handleWasmError(error)
    }
    return
  }
  if (wasmPlayer === player && playbackEngine === 'wasm' && audioNote) {
    dom.playerInfo.textContent = `${dom.playerInfo.textContent}（${audioNote}）`
  }
}

async function seekTo(seconds) {
  if (
    seekInProgress
    || !currentFile
    || currentLive
    || !Number.isFinite(fileDuration)
    || fileDuration <= 0
    || playbackEngine === null
  ) {
    return
  }
  const engine = playbackEngine
  const requestFile = currentFile
  const sequence = loadSequence
  const wasPaused = engine === 'wasm' ? wasmPaused : dom.mseVideo.paused
  const targetSeconds = Math.min(fileDuration, Math.max(0, seconds))
  const videoTrack = selectedVideoTrack()
  seekInProgress = true
  const session = wasmPlayer ?? mpegtsPlayer
  const request = new AbortController()
  seekRequest = request
  setPlaybackStatus('跳转中…')
  updateSeekDisplay()
  try {
    const { playbackFile, targetPts, keyframeTime } = await resolveSeek(
      requestFile, videoTrack, targetSeconds, fileDuration, fileFirstVideoPts, { signal: request.signal },
    )
    if (request.signal.aborted || currentFile !== requestFile || session !== (wasmPlayer ?? mpegtsPlayer)) return
    seekRequest = null
    stopPlaybackInternal({ seeking: true })
    if (engine === 'wasm') {
      playbackSeekBaseSeconds = targetSeconds
      await startWasmPlayback({
        file: playbackFile,
        seekTargetPts: targetPts,
        seekBaseSeconds: targetSeconds,
      })
      if (sequence === loadSequence && wasPaused && playbackEngine === 'wasm' && wasmPlayer) {
        wasmPlayer.setPaused(true)
        wasmPaused = true
        setTransport(true, true)
        setPlaybackStatus('已暂停')
      }
    } else {
      playbackSeekBaseSeconds = keyframeTime
      await startMpegtsSession({
        file: playbackFile,
        seekBaseSeconds: keyframeTime,
      })
      if (sequence === loadSequence && wasPaused && playbackEngine === 'mpegts' && mpegtsPlayer) {
        mpegtsPlayer.pause()
        mpegtsPaused = true
        setTransport(true, true)
        setPlaybackStatus('已暂停')
      }
    }
  } catch (error) {
    if (!request.signal.aborted && currentFile === requestFile && sequence === loadSequence) {
      handlePlaybackError(error instanceof Error ? error.message : String(error))
    }
  } finally {
    if (seekRequest === request) seekRequest = null
    seekInProgress = false
    updatePlaybackButtons()
    updateSeekDisplay()
    showFullscreenChrome()
  }
}

async function startPlayback(source = null) {
  if ((!currentFile && !currentLive) || tracks.length === 0 || benchmarkRunning) {
    return
  }
  if (currentLive) {
    if (!liveSource) {
      await startLivePlayback({ preserveSelection: true })
      updatePlaybackButtons()
      return
    }
    const sequence = loadSequence
    stopPlaybackInternal({ keepSource: true })
    if (sequence !== loadSequence) return
    await startLivePlaybackEngine(sequence)
    updatePlaybackButtons()
    return
  }
  stopPlaybackInternal()
  playbackSeekBaseSeconds = 0
  const file = currentFile
  try {
    if (file.sequentialUrl && !source) {
      const controller = new AbortController()
      networkRequest?.abort()
      networkRequest = controller
      pendingConnection = controller
      dom.btnPlay.disabled = true
      dom.btnStop.disabled = false
      setPlaybackStatus('正在重新连接点播文件…')
      const timer = setTimeout(() => controller.abort(new DOMException('连接超时', 'TimeoutError')), 12000)
      try {
        source = await openTsSource(file.sequentialUrl, {
          live: false, sequential: true, signal: controller.signal,
        })
      } finally {
        clearTimeout(timer)
        if (pendingConnection === controller) pendingConnection = null
      }
      if (controller !== networkRequest || controller.signal.aborted) {
        source.close()
        return
      }
    }
    sequentialSource = source
    if (networkRequest && !source && !fileDuration) {
      // The recording can play while the server is still reading its tail.
      timingRequest = new AbortController()
      void readRecordingTiming(file, timingRequest.signal)
    }
    if (dom.engineSelect.value === 'mpegts') await startMpegtsSession({ source })
    else await startWasmPlayback({ source })
  } catch (error) {
    if (file !== currentFile || error?.name === 'AbortError') return
    handlePlaybackError(error instanceof Error ? error.message : String(error))
  }
  updatePlaybackButtons()
}

function updatePlaybackButtons() {
  const active = playbackEngine !== null || pendingConnection !== null || liveReconnectTimer !== null
  dom.btnPlay.disabled = active || !canPlayCurrentFile()
  dom.btnStop.disabled = !active
  if (!active) {
    dom.btnPause.disabled = true
  }
}

async function togglePausePlayback() {
  if (playbackEngine === 'mpegts' && mpegtsPlayer) {
    if (mpegtsPaused || dom.mseVideo.paused) {
      const player = mpegtsPlayer
      try {
        await player.play()
        if (player !== mpegtsPlayer) return
        if (currentLive) {
          const video = dom.mseVideo
          const buffered = video.buffered
          if (buffered.length) {
            const end = buffered.end(buffered.length - 1)
            if (end - video.currentTime > 1.2) video.currentTime = Math.max(0, end - 0.2)
          }
        }
      } catch (error) {
        if (player !== mpegtsPlayer) return
        setPlaybackStatus(`继续播放失败：${error instanceof Error ? error.message : String(error)}`, 'error')
      }
    } else {
      mpegtsPlayer.pause()
    }
  } else if (playbackEngine === 'wasm' && wasmPlayer) {
    wasmPlayer.setPaused(!wasmPaused)
  }
}

function resetFileState() {
  networkRequest?.abort()
  networkRequest = null
  stopPlaybackInternal()
  currentFile = null
  currentLive = null
  tracks = []
  fileDuration = null
  fileFirstVideoPts = null
  setLiveMode(false)
  setIcon(dom.metaIcon, 'file')
  resetLiveMetrics()
  liveTrackRestarts = { at: 0, count: 0 }
  liveReconnectAttempt = 0
  clearLiveReconnect()
  showFile(null)
  showPerformance()
  dom.fileMeta.hidden = true
  dom.dropZone.hidden = false
  dom.videoTrackSelect.replaceChildren(new Option('未选择', ''))
  dom.audioTrackSelect.replaceChildren(new Option('未选择', ''))
  dom.videoTrackSelect.disabled = true
  dom.audioTrackSelect.disabled = true
  dom.trackTable.tBodies[0].replaceChildren()
  dom.probeMeta.textContent = ''
  dom.benchStatus.textContent = '请先打开本地 MPEG-TS 文件'
  dom.benchDoVideo.disabled = true
  dom.benchDoAudio.disabled = true
  dom.btnPlay.disabled = true
  dom.btnBenchmark.disabled = true
  dom.benchVideoResult.hidden = true
  dom.benchAudioResult.hidden = true
  dom.copyResults.hidden = true
  showComparison([])
  dom.benchVideoResult.replaceChildren()
  dom.benchAudioResult.replaceChildren()
  dom.wasmCodecSelect.disabled = true
  playbackSeekBaseSeconds = 0
  seekDragging = false
  if (dom.seekBar) {
    dom.seekBar.max = '100'
    dom.seekBar.value = '0'
    dom.seekBar.disabled = true
  }
  if (dom.seekTime) dom.seekTime.textContent = '0:00 / 0:00'
  showStagePlaceholder('选择 TS 文件或打开网络地址')
  setPlaybackStatus('待机')
  updateTrackControlsState()
}

async function handleFileSelected(file) {
  if (!file || benchmarkRunning) return
  const sequence = ++loadSequence
  resetFileState()
  closeLiveDialog()
  await prepareRecording(file, sequence)
}

async function readRecordingTiming(file, signal) {
  const video = selectedVideoTrack() ?? tracks.find(track => track.kind === 'video')
  const [durationInfo, firstTiming] = await Promise.all([
    readTsDuration(file, video?.pid, {
      signal,
      // Reuse the initial HTTP range for the head scan.
      probeSize: networkRequest ? 512 * 1024 : undefined,
    }).catch(() => null),
    video ? readFirstPesTiming(file, video.pid, { signal }).catch(() => null) : null,
  ])
  if (signal?.aborted || currentFile !== file) return
  fileDuration = durationInfo?.duration ?? null
  fileFirstVideoPts = firstTiming?.pts ?? firstTiming?.dts ?? null
  showFile(file, fileDuration)
  dom.benchOpen.hidden = !networkRequest
  updateSeekDisplay()
}

async function prepareRecording(file, sequence, source = null) {
  currentFile = file
  dom.fileMeta.hidden = false
  dom.dropZone.hidden = true
  showStagePlaceholder('正在解析媒体文件…')
  dom.dropTitle.textContent = file.name
  const size = file.size ? formatBytes(file.size) : '大小未知'
  dom.dropHint.textContent = `${size} · 正在解析节目信息…`
  setPlaybackStatus('解析 TS 节目信息…')
  dom.benchStatus.textContent = '正在标识轨道…'

  try {
    const result = source ? await source.probe() : await probeTsFile(file, {
      onProgress: (bytesRead) => {
        if (sequence === loadSequence) {
          dom.dropHint.textContent = `${formatBytes(file.size)} · 已扫描 ${formatBytes(bytesRead)}`
        }
      },
    })
    if (sequence !== loadSequence) {
      return
    }
    if (result.tracks.length === 0) {
      throw new Error('未在文件中找到 PAT/PMT 轨道信息（仅支持标准 188 字节 MPEG-TS）')
    }
    dom.dropTitle.textContent = file.name
    dom.dropHint.textContent = networkRequest ? `${size} · 网络点播` : size
    if (source) dom.dropHint.textContent = `${size} · 顺序播放，不支持拖动`
    populateTracks(result.tracks)
    if (networkRequest) {
      showFile(file, null)
      dom.benchOpen.hidden = false
    } else {
      await readRecordingTiming(file)
    }
    if (sequence !== loadSequence) return
    showStagePlaceholder('点击播放或按空格键开始')
    dom.btnPlay.disabled = false
    dom.btnBenchmark.disabled = Boolean(networkRequest)
    dom.benchStatus.textContent = networkRequest ? '性能测试请先打开本地 MPEG-TS 文件' : '选择测试项目和帧数后，点击「开始测试」。'
    updatePlaybackButtons()
    updateSeekDisplay()
    setPlaybackStatus(`已识别 ${tracks.length} 条轨道${Number.isFinite(fileDuration) ? ` · 时长 ${formatPlaybackTime(fileDuration)}` : ''}`)
  } catch (error) {
    if (sequence !== loadSequence) {
      return
    }
    if (networkRequest) throw error
    const message = error instanceof Error ? error.message : String(error)
    currentFile = null
    tracks = []
    dom.dropHint.textContent = '解析失败'
    dom.dropZone.hidden = false
    dom.fileMeta.hidden = true
    dom.btnPlay.disabled = true
    dom.btnBenchmark.disabled = true
    dom.benchStatus.textContent = `解析失败：${message}`
    showStagePlaceholder(`解析失败：${message}`)
    setPlaybackStatus(`解析失败：${message}`, 'error')
  }
}

async function runBenchmark() {
  if (!currentFile || networkRequest || tracks.length === 0 || benchmarkRunning) {
    return
  }
  const videoTrack = selectedVideoTrack()
  const audioTrack = selectedAudioTrack()
  const codec = resolveWasmVideoCodec()
  const wantVideo = dom.benchDoVideo.checked && !dom.benchDoVideo.disabled
  const wantAudio = dom.benchDoAudio.checked && !dom.benchDoAudio.disabled
  if (!wantVideo && !wantAudio) {
    dom.benchStatus.textContent = '请勾选至少一个可测试项（视频需 H.264 / AVS+ / AVS2 / MPEG-2，音频需 AC-3 / E-AC-3 / AAC / MPEG Audio）'
    return
  }
  if (wantVideo && (!videoTrack || !codec)) {
    dom.benchStatus.textContent = '当前视频轨不支持 WASM 解码测试（支持 H.264 / AVS+ / AVS2 / MPEG-2）'
    return
  }
  if (wantAudio && (!audioTrack || !WASM_AUDIO_CODECS.has(audioTrack.codec))) {
    dom.benchStatus.textContent = '当前音频轨不支持 WASM 解码测试（支持 AC-3 / E-AC-3 / AAC / MPEG Audio）'
    return
  }

  stopPlaybackInternal()
  showStagePlaceholder('性能测试运行中，完成后可继续播放')
  setPlaybackStatus('性能测试运行中…')
  benchmarkRunning = true
  dom.compareThreads.disabled = true
  dom.benchDoVideo.disabled = true
  dom.benchDoAudio.disabled = true
  dom.benchVideoFrames.disabled = true
  dom.benchAudioFrames.disabled = true
  dom.fileInput.disabled = true
  dom.playerTab.disabled = true
  dom.btnPlay.disabled = true
  dom.btnBenchmark.disabled = true
  dom.videoTrackSelect.disabled = true
  dom.audioTrackSelect.disabled = true
  dom.engineSelect.disabled = true
  dom.wasmCodecSelect.disabled = true
  dom.threadsSelect.disabled = true
  dom.avs2ModeSelect.disabled = true
  dom.benchVideoResult.hidden = true
  dom.benchAudioResult.hidden = true
  dom.copyResults.hidden = true
  showComparison([])
  dom.benchVideoResult.replaceChildren()
  dom.benchAudioResult.replaceChildren()

  const videoMax = Math.max(1, Math.min(5000, Number(dom.benchVideoFrames.value) || 150))
  const audioMax = Math.max(1, Math.min(20000, Number(dom.benchAudioFrames.value) || 1000))
  const threads = selectedThreads()
  const avs2Mode = codec === 'avs2' ? resolveAvs2PlaybackMode() : null
  dom.benchVideoFrames.value = String(videoMax)
  dom.benchAudioFrames.value = String(audioMax)

  try {
    if (wantVideo) {
      dom.benchStatus.textContent = `提取视频 ES（最多 ${videoMax} 帧）…`
      const compare = codec === 'avs2' && !dom.compareRow.hidden && dom.compareThreads.checked
      const counts = compare ? [1, 2, 4, 6, 8] : [threads]
      const results = []
      for (const count of counts) {
        const label = compare ? `${count} 线程 · ` : ''
        dom.benchStatus.textContent = `${label}正在测试视频解码…`
        const result = await runVideoBenchmark({
          onLoading: showWasmLoading,
          file: currentFile,
          videoTrack,
          codec,
          threads: count,
          singleThread: compare ? count === 1 : avs2Mode?.single,
          skipNonReferenceFrames: compare ? avs2Mode.skip === true : avs2Mode?.skip ?? false,
          maxFrames: videoMax,
          onProgress: (progress) => {
            dom.benchStatus.textContent = `${label}提取视频 ES：${progress.frames}/${videoMax} 帧，已读取 ${formatBytes(progress.bytesRead)}…`
          },
        })
        if (!compare) result.avs2Label = avs2Mode?.label ?? null
        results.push(result)
        if (compare) showComparison(results)
        renderVideoBenchmarkResult(result)
      }
    }
    if (wantAudio) {
      dom.benchStatus.textContent = `提取音频 ES（最多 ${audioMax} 帧）…`
      const result = await runAudioBenchmark({
        onLoading: showWasmLoading,
        file: currentFile,
        audioTrack,
        maxFrames: audioMax,
        onProgress: (progress) => {
          dom.benchStatus.textContent = `提取音频 ES：${progress.frames}/${audioMax} 帧，已读取 ${formatBytes(progress.bytesRead)}…`
        },
      })
      renderAudioBenchmarkResult(result)
    }
    dom.benchStatus.textContent = `测试完成（视频 ${wantVideo ? '已测' : '未测'} · 音频 ${wantAudio ? '已测' : '未测'}）`
    setPlaybackStatus('性能测试完成')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    dom.benchStatus.textContent = `测试失败：${message}`
    setPlaybackStatus(`性能测试失败：${message}`, 'error')
  } finally {
    benchmarkRunning = false
    dom.compareThreads.disabled = false
    dom.benchVideoFrames.disabled = false
    dom.benchAudioFrames.disabled = false
    dom.fileInput.disabled = false
    dom.playerTab.disabled = false
    dom.copyResults.hidden = dom.benchVideoResult.hidden && dom.benchAudioResult.hidden
    dom.btnBenchmark.disabled = false
    dom.videoTrackSelect.disabled = tracks.filter((track) => track.kind === 'video').length === 0
    dom.audioTrackSelect.disabled = !tracks.some(isSelectableAudio)
    dom.engineSelect.disabled = false
    dom.wasmCodecSelect.disabled = tracks.length === 0
    updateTrackControlsState()
    updatePlaybackButtons()
    if (currentFile) {
      showStagePlaceholder('性能测试完成，点击播放可继续播放')
    }
  }
}

function bindPlayerControls() {
  dom.stagePlaceholder.onclick = () => {
    if (!dom.btnPlay.hidden) dom.btnPlay.click()
    else dom.btnPause.click()
  }
  dom.btnPlay.addEventListener('click', () => {
    void startPlayback()
  })
  dom.btnPause.addEventListener('click', () => {
    void togglePausePlayback()
  })
  dom.btnStop.addEventListener('click', () => {
    stopPlaybackAndResetStage()
  })
  dom.engineSelect.addEventListener('change', () => {
    if (playbackEngine) {
      if (currentLive) {
        stopPlaybackAndResetStage('已切换引擎，正在重新连接直播…')
        void startPlayback()
      } else {
        stopPlaybackAndResetStage('已切换引擎，点击播放重新播放')
      }
    }
    updateTrackControlsState()
  })
  dom.wasmCodecSelect.addEventListener('change', () => {
    if (playbackEngine) {
      if (currentLive) {
        stopPlaybackAndResetStage('已切换视频编码，正在重新连接直播…')
        void startPlayback()
      } else {
        stopPlaybackAndResetStage('已切换视频编码，点击播放重新播放')
      }
    }
    updateTrackControlsState()
  })
  dom.threadsSelect.addEventListener('change', () => {
    if (playbackEngine) {
      if (currentLive) {
        stopPlaybackAndResetStage('已切换线程数，正在重新连接直播…')
        void startPlayback()
      } else {
        stopPlaybackAndResetStage('已切换线程数，点击播放重新播放')
      }
    }
    updateTrackControlsState()
  })
  dom.avs2ModeSelect.addEventListener('change', () => {
    if (playbackEngine) {
      if (currentLive) {
        stopPlaybackAndResetStage('已切换 AVS2 解码模式，正在重新连接直播…')
        void startPlayback()
      } else {
        stopPlaybackAndResetStage('已切换 AVS2 解码模式，点击播放重新播放')
      }
    }
    updateTrackControlsState()
  })
  dom.liveBufferSelect.addEventListener('change', () => {
    if (!currentLive || !playbackEngine) return
    stopPlaybackAndResetStage('已切换直播缓冲，正在重新连接直播…')
    void startPlayback()
  })
  dom.canvasResolution.addEventListener('change', updateCanvasResolution)
  new ResizeObserver(updateCanvasResolution).observe(dom.stage)
  window.addEventListener('resize', updateCanvasResolution)
  dom.renderBackendSelect.addEventListener('change', () => {
    const restart = Boolean(currentLive && playbackEngine)
    if (playbackEngine) stopPlaybackAndResetStage('已切换渲染器，点击播放重新播放')
    replaceRenderCanvas()
    if (restart) void startPlayback()
  })
  dom.hlgBrightness.addEventListener('change', () => {
    if (renderer?.backend !== 'webgpu') return
    renderer.hlgBrightness = dom.hlgBrightness.value
    dom.hlgGain.closest('label').hidden = !renderer.useHlgHdr
    renderer.redrawHlg()
  })
  dom.hlgGain.addEventListener('input', () => {
    const gain = dom.hlgGain.valueAsNumber
    dom.hlgGainValue.value = gain.toFixed(1) + '×'
    dom.hlgGain.style.setProperty('--fill', (gain - 1) * 50 + '%')
    if (renderer?.backend !== 'webgpu') return
    renderer.hlgGain = gain
    renderer.redrawHlg()
  })
  dom.smoothingSelect.addEventListener('change', () => {
    wasmPlayer?.setSmoothing(dom.smoothingSelect.value)
  })
  dom.deinterlaceSelect.addEventListener('change', () => {
    if (wasmPlayer && playbackEngine === 'wasm') {
      const mode = wasmPlayer.setDeinterlace(dom.deinterlaceSelect.value)
      if (activeWasmInfo) activeWasmInfo.deinterlace = mode
    }
    updatePlayerInfo()
  })
  dom.audioOffsetInput.addEventListener('input', () => {
    const offset = Number(dom.audioOffsetInput.value) || 0
    hybridAudioPlayer?.setAudioOffsetMs(offset)
    if (wasmPlayer && playbackEngine === 'wasm') {
      wasmPlayer.setAudioOffsetMs(offset)
    }
  })
  dom.seekBar.addEventListener('input', () => {
    seekDragging = true
    updateSeekDisplay()
    showFullscreenChrome()
  })
  dom.seekBar.addEventListener('change', () => {
    seekDragging = false
    const value = Number(dom.seekBar.value)
    if (Number.isFinite(fileDuration) && fileDuration > 0 && Number.isFinite(value)) {
      void seekTo(value)
    }
  })
  dom.videoTrackSelect.addEventListener('change', () => {
    resetTrackSelectionForVideo()
    applyAutomaticEngine(selectedVideoTrack(), selectedAudioTrack())
    updateTrackControlsState()
    if (playbackEngine) {
      if (currentLive) {
        stopPlaybackAndResetStage('已切换视频轨，正在重新连接直播…')
        void startPlayback()
      } else {
        stopPlaybackAndResetStage('已切换视频轨，点击播放重新播放')
      }
    }
  })
  dom.audioTrackSelect.addEventListener('change', () => {
    updateTrackControlsState()
    if (playbackEngine) {
      if (currentLive) {
        stopPlaybackAndResetStage('已切换音频轨，正在重新连接直播…')
        void startPlayback()
      } else {
        stopPlaybackAndResetStage('已切换音频轨，点击播放重新播放')
      }
    }
  })

  dom.mseVideo.addEventListener('loadeddata', () => {
    if (mpegtsPlayer && dom.mseVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      dom.mseVideo.style.visibility = ''
      if (seekFrameRequest === null) releaseMsePicture()
    }
  })
  dom.mseVideo.addEventListener('waiting', () => {
    stopMseMonitor()
    if (playbackEngine !== 'mpegts' || !currentLive || mpegtsPaused) return
    liveWaiting = true
    setPlaybackStatus('直播缓冲中…')
    setLiveBadge('buffering')
  })
  dom.mseVideo.addEventListener('playing', () => {
    if (playbackEngine !== 'mpegts') return
    if (!dom.renderMetric.hidden) startMseMonitor()
    mpegtsPaused = false
    setTransport(true)
    dom.btnPause.disabled = false
    if (currentLive) {
      if (liveWaiting) showLivePlayingStatus()
      else {
        setPlaybackStatus(mpegtsBaseStatus || '直播播放中 · mpegts.js')
        setLiveBadge('live')
      }
    } else {
      setPlaybackStatus(mpegtsBaseStatus || 'mpegts.js 播放中')
    }
  })
  dom.mseVideo.addEventListener('timeupdate', () => {
    if (playbackEngine !== 'mpegts' || !currentLive) return
    if (!dom.mseVideo.paused && liveWaiting && dom.mseVideo.currentTime > 0
      && dom.mseVideo.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA
      && liveSource?.status === 'buffering') {
      showLivePlayingStatus()
    }
  })
  dom.mseVideo.addEventListener('pause', () => {
    stopMseMonitor()
    if (playbackEngine !== 'mpegts' || dom.mseVideo.ended) return
    mpegtsPaused = true
    setTransport(true, true)
    setPlaybackStatus('已暂停')
    if (currentLive) setLiveBadge('stopped')
  })
  dom.mseVideo.addEventListener('ended', () => {
    stopMseMonitor()
    releaseMsePicture()
    if (playbackEngine !== 'mpegts') return
    if (hybridAudioPlayer) {
      const hybrid = hybridAudioPlayer
      hybridAudioPlayer = null
      hybrid.stop()
    }
    stopRecordingReads()
    playbackEngine = null
    setTransport(false)
    mpegtsPaused = true
    dom.btnPause.disabled = true
    dom.btnStop.disabled = true
    dom.btnPlay.disabled = !canPlayCurrentFile()
    dom.playerOverlay.hidden = true
    if (currentLive) {
      setPlaybackStatus('直播已结束')
      setLiveBadge('stopped')
    } else {
      setPlaybackStatus('播放完成')
    }
  })
  dom.mseVideo.addEventListener('error', () => {
    if (playbackEngine !== 'mpegts') return
    const code = dom.mseVideo.error?.code
    let message = '视频播放出错'
    if (code === MediaError.MEDIA_ERR_DECODE) message = '浏览器解码视频失败'
    else if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) message = '当前浏览器不支持该媒体格式（或编码）'
    else if (code === MediaError.MEDIA_ERR_NETWORK) {
      message = currentLive ? '直播流读取失败' : '文件读取失败'
    }
    if (currentLive) handleLivePlaybackError(new Error(message))
    else handlePlaybackError(message)
  })
}

function bindBenchmarkControls() {
  dom.compareThreads.onchange = () => {
    if (dom.compareThreads.checked) dom.benchDoVideo.checked = true
  }
  dom.benchDoVideo.onchange = () => {
    if (!dom.benchDoVideo.checked) dom.compareThreads.checked = false
  }
  dom.btnBenchmark.addEventListener('click', () => {
    void runBenchmark()
  })
}

function init() {
  cacheDom()
  defaultAudioHelp = dom.audioRoute.textContent
  initAppearance()
  bindLiveDialog({ onStart: startNetworkFromDialog })
  bindControls({
    seek: seekTo,
    changeVolume(volume) {
      hybridAudioPlayer?.setVolume(volume)
      wasmPlayer?.setVolume(volume)
    },
    beforeTabChange() {
      if (playbackEngine || pendingConnection || liveReconnectTimer !== null) stopPlaybackAndResetStage()
    },
  })
  dom.playerTab.addEventListener('click', () => {
    if (!playbackEngine) updateTrackControlsState()
  })
  dom.benchTab.addEventListener('click', () => {
    if (!benchmarkRunning) updateTrackControlsState()
  })
  initCapabilities()
  bindDropZone(handleFileSelected, () => openLiveDialog())
  bindPlayerControls()
  bindBenchmarkControls()
  resetFileState()
  showFullscreenChrome = bindFullscreen(() => seekDragging || seekInProgress)
  setInterval(() => {
    updateSeekDisplay()
    updateLiveMetrics()
  }, 200)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init)
} else {
  init()
}
