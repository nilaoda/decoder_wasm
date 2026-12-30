import {
  probeTsFile,
  readFirstPesTiming,
  TRACK_KIND_LABELS,
} from '../player/ts-utils.js'
import { autoAvs2Threads, WasmPlayer } from '../player/wasm-player.js'
import { createVideoRenderer } from '../player/yuv-renderer.js'
import { audioCodecs, createRemuxAudioLoader, isAacTranscodeSupported } from '../player/index.js'
import { HybridAudioPlayer } from './hybrid-audio-player.js'
import { createFileBlobLoader } from './mpegts-file-loader.js'
import {
  dom, cacheDom, initCapabilities, bindDropZone, formatBytes, formatPlaybackTime,
  codecLabel, setPlaybackStatus, showStagePlaceholder, setStage,
  renderVideoBenchmarkResult, renderAudioBenchmarkResult,
} from './demo-ui.js'
import { initAppearance } from './appearance.js'
import { bindControls, setTransport, volumeLevel } from './controls.js'
import {
  showFile, showPerformance, showTracks, showComparison, startMseMonitor, stopMseMonitor,
} from './monitor.js'
import { bindFullscreen } from './fullscreen.js'
import { readTsDuration, resolveSeek } from '../player/ts-seek.js'
import { runVideoBenchmark, runAudioBenchmark } from './benchmark.js'

const WASM_AUDIO_CODECS = new Set(audioCodecs)
const TRANSCODE_AUDIO_CODECS = new Set(['ac3', 'eac3'])
const WASM_VIDEO_CODECS = new Set(['avs+', 'avs2', 'mpeg2video', 'h264'])
const BROWSER_FRIENDLY_VIDEO_CODECS = new Set(['h264', 'hevc'])

let showFullscreenChrome

let currentFile = null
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
  dom.seekTime.textContent = `${formatPlaybackTime(Number.isFinite(displayCurrent) ? displayCurrent : 0)} / ${formatPlaybackTime(duration)}`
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
  if (!currentFile) {
    dom.playerInfo.textContent = '尚未加载文件'
    return
  }
  const videoTrack = selectedVideoTrack()
  const audioTrack = selectedAudioTrack()
  const engine = dom.engineSelect.value
  const parts = [currentFile.name]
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
  const hasFile = tracks.length > 0
  const benchmarking = !dom.benchmarkPage.hidden
  dom.engineSelect.closest('label').hidden = benchmarking
  const showThreads = !hasFile || (avs2Selected && (wasm || benchmarking))
  dom.threadsSelect.closest('label').hidden = !showThreads
  dom.avs2ModeSelect.closest('label').hidden = !showThreads || !avs2Selected
  const hideRenderer = benchmarking || !wasm || (hasFile && !videoSupported)
  dom.renderBackendSelect.closest('label').hidden = hideRenderer
  dom.canvasResolution.closest('label').hidden = hideRenderer
  dom.smoothingSelect.closest('label').hidden = hideRenderer
  dom.deinterlaceSelect.closest('label').hidden = benchmarking || !wasm || (hasFile && (!videoSupported || avs2Selected))
  dom.wasmCodecSelect.closest('label').hidden = !wasm && dom.benchmarkPage.hidden
  dom.audioOffsetInput.closest('label').hidden = benchmarking || (hasFile && (!audioSupported || (!wasm && !hybridAudioPlayer)))
  dom.compareRow.hidden = !avs2Selected || !canUseAvs2Threads()
  const transcodable = TRANSCODE_AUDIO_CODECS.has(audioTrack?.codec)
  dom.audioHint.hidden = benchmarking || (hasFile && (!audioSupported || (!wasm && !transcodable)))
  if (audioSupported) {
    const source = codecLabel(audioTrack.codec)
    dom.audioHintTitle.textContent = `${source} 音频`
    dom.audioRoute.textContent = !wasm && videoTrack && transcodable
      ? `${source} → AAC-LC 立体声 · 192 kbps，随视频同步播放。编码器不可用时回退到 Web Audio。`
      : `${source} → PCM · Web Audio 直接播放。`
    if (wasm && transcodable) dom.audioRoute.textContent += 'mpegts.js 模式可转为 AAC-LC 立体声。'
  } else {
    dom.audioHintTitle.textContent = 'AC-3 / E-AC-3 音频'
    dom.audioRoute.textContent = defaultAudioHelp
  }
  showTracks(videoTrack, audioTrack)
  const avs2ThreadsAvailable = canUseAvs2Threads()
  dom.benchDoVideo.disabled = !videoSupported
  dom.benchDoAudio.disabled = !audioSupported
  dom.wasmCodecSelect.disabled = tracks.length === 0
  dom.threadsSelect.disabled = !avs2Selected || !avs2ThreadsAvailable
  dom.avs2ModeSelect.disabled = !avs2Selected
  updatePlayerInfo()
}

function isSelectableAudio(track) {
  return track.kind === 'audio' && track.codec !== 'dra'
}

function populateTracks(probedTracks) {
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
      || audioTracks.find((track) => WASM_AUDIO_CODECS.has(track.codec))
      || audioTracks[0]
      || null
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
  return Boolean(currentFile && tracks.length > 0 && !benchmarkRunning)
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

function stopPlaybackInternal({ seeking = false } = {}) {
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
  const hadPlayback = playbackEngine !== null
  stopPlaybackInternal()
  showPerformance()
  if (currentFile && tracks.length > 0) {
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

function describeMpegtsError(mpegts, type, detail, info, videoCodec) {
  if (type === mpegts.ErrorTypes?.NETWORK_ERROR) {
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
      return 'TS 文件格式无法识别或已损坏'
    }
    return '浏览器播放该 TS 文件失败'
  }
  const infoText = typeof info === 'string'
    ? info
    : info && typeof info === 'object' && 'msg' in info
      ? String(info.msg)
      : ''
  return infoText ? `mpegts.js 播放失败：${infoText}` : 'mpegts.js 播放失败'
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
  const file = options.file ?? currentFile
  if (!file) return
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
    if (pendingAacCheck !== check) return
    pendingAacCheck = null
  }
  const useHybridAudio = wasmAudio && !useRemuxAudio
  // Always hide audio from mpegts.js when WASM decodes it separately (hybrid
  // WebAudio path), and when the user explicitly selected no audio track.
  // The remux path feeds AAC audio to mpegts.js instead, so audio stays on.
  const disableMpegtsAudio = !audioTrack || useHybridAudio
  if (wasmAudio) {
    dom.audioRoute.textContent = useRemuxAudio
      ? `${codecLabel(audioTrack.codec)} → AAC-LC · 立体声 · 192 kbps`
      : `${codecLabel(audioTrack.codec)} → PCM · Web Audio 混合播放`
  }
  const FileBlobLoader = useRemuxAudio
    ? createRemuxAudioLoader(mpegts, file, videoTrack, audioTrack, showWasmLoading)
    : createFileBlobLoader(mpegts, file)
  if (useRemuxAudio) {
    mpegtsBaseStatus = `mpegts.js · WASM ${codecLabel(audioTrack.codec)}→AAC 音频`
  } else if (useHybridAudio) {
    mpegtsBaseStatus = `mpegts.js 视频 + WASM ${codecLabel(audioTrack.codec)} 音频`
  } else if (!audioTrack) {
    mpegtsBaseStatus = 'mpegts.js 播放中（音频已静音）'
  } else {
    mpegtsBaseStatus = 'mpegts.js 播放中'
  }

  dom.btnPause.disabled = false
  if (useRemuxAudio) {
    setPlaybackStatus(`mpegts.js + WASM ${codecLabel(audioTrack.codec)}→AAC 加载中…`)
  } else if (useHybridAudio) {
    setPlaybackStatus(`mpegts.js + WASM ${codecLabel(audioTrack.codec)} 加载中…`)
  } else {
    setPlaybackStatus(disableMpegtsAudio ? 'mpegts.js 加载中（音频已静音）…' : 'mpegts.js 加载中…')
  }

  let player
  try {
    player = mpegts.createPlayer(
      {
        type: 'mse',
        isLive: false,
        url: 'local-file',
        filesize: file.size,
        file,
        ...(disableMpegtsAudio ? { hasAudio: false } : {}),
      },
      {
        enableWorker: false,
        customLoader: FileBlobLoader,
        enableStashBuffer: true,
        lazyLoad: true,
        lazyLoadMaxDuration: 30,
        lazyLoadRecoverDuration: 10,
        autoCleanupSourceBuffer: true,
        autoCleanupMaxBackwardDuration: 30,
        autoCleanupMinBackwardDuration: 10,
      },
    )
  } catch (error) {
    handlePlaybackError(error instanceof Error ? error.message : String(error))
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
    } else if (hybridFailed) {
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
      currentFile?.name ?? '',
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
    const timingPromise = videoTrack
      ? readFirstPesTiming(file, videoTrack.pid)
      : Promise.resolve(null)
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
      videoTimingPromise: timingPromise,
      videoPid: videoTrack?.pid ?? null,
      audioOffsetMs: Number(dom.audioOffsetInput.value) || 0,
    }).catch(handleHybridFailure)
  }

  player.on(mpegts.Events.ERROR, (type, detail, info) => {
    if (mpegtsPlayer !== player) {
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
    setPlaybackStatus(mpegtsBaseStatus)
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
    setPlaybackStatus(`加载 ${loadingLabel} 解码器…`)
    dom.playerOverlay.hidden = true
    dom.btnPause.disabled = true
    dom.btnStop.disabled = false
  } else if (state.status === 'playing') {
    dom.btnPause.disabled = false
    setTransport(true)
    dom.btnStop.disabled = false
    wasmPaused = false
    const audioText = state.audioCodec ? codecLabel(state.audioCodec) : '无声'
    let statusText
    if (state.videoCodec === 'avs2') {
      if (activeWasmInfo) {
        activeWasmInfo.singleThread = Boolean(state.singleThread)
        if (state.singleThread && state.threads === 1 && activeWasmInfo.threads > 1) {
          activeWasmInfo.avs2Label = '单线程回退'
        }
      }
      statusText = `WASM AVS2 ${activeWasmInfo?.avs2Label || (state.singleThread ? '单线程' : `${state.threads} 线程`)}播放中 · 音频 ${audioText}`
    } else if (state.videoCodec === 'avsplus') {
      statusText = `WASM AVS+ 播放中 · 音频 ${audioText}`
    } else if (state.videoCodec === 'mpeg2') {
      statusText = `WASM MPEG-2 播放中 · 音频 ${audioText}`
    } else if (state.videoCodec === 'h264') {
      statusText = `WASM H.264 播放中 · 音频 ${audioText}`
    } else {
      statusText = `WASM 音频播放中 · ${audioText}`
    }
    setPlaybackStatus(statusText)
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
    dom.playerOverlay.textContent = `${audioLabel} ${formatText} · 已调度 ${stats.audioFrames} 帧 · ${stats.elapsed.toFixed(1)} s`
    dom.stagePlaceholder.hidden = false
    dom.stagePlaceholder.textContent = `WASM 音频播放中 · ${audioLabel} · ${formatText}`
    dom.playerInfo.textContent = `${currentFile?.name ?? ''} · WASM 仅音频 · ${audioLabel} · 音频 ${stats.audioFrames} 帧 / 已播放 ${stats.elapsed.toFixed(1)} s`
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
    dom.playerOverlay.textContent = `${stats.width}×${stats.height} ${stats.bitDepth}-bit · ${backend}${hdrTag}${deinterlaceTag}`
    const audioFrames = stats.audioFrames > 0 ? ` · 音频 ${stats.audioFrames} 帧` : ''
    dom.playerInfo.textContent = `${currentFile?.name ?? ''} · WASM ${codecText} · ${audioText} · 解码 ${stats.decodedFrames} 帧 / 渲染 ${stats.renderedFrames} ${deinterlaced ? '场' : '帧'}${audioFrames}`
  } else {
    dom.playerOverlay.hidden = false
    dom.playerOverlay.textContent = `解码中… 已解码 ${stats.decodedFrames} 帧`
  }
}

function handleWasmEnded() {
  if (playbackEngine !== 'wasm') {
    return
  }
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
  resetPlaybackUi()
  updatePlayerInfo()
  const message = error.code === 'AVS2_DPB_ALLOC_FAILED'
    ? 'AVS2 解码内存不足，请关闭其他播放页面或刷新后重试'
    : `播放失败：${error.message || String(error)}`
  showStagePlaceholder(message)
  setPlaybackStatus(message, 'error')
}

async function startWasmPlayback(options = {}) {
  const file = options.file ?? currentFile
  const videoTrack = selectedVideoTrack()
  playbackSeekBaseSeconds = options.seekBaseSeconds ?? 0
  const codec = resolveWasmVideoCodec()
  if (!file) {
    return
  }
  if (codec && !videoTrack) {
    handlePlaybackError('未找到可用的视频轨道')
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
    handlePlaybackError(
      `当前轨道组合无可用的 WASM 解码内容：视频需 H.264 / AVS+ / AVS2 / MPEG-2，音频需 AC-3 / E-AC-3 / AAC / MPEG Audio${videoTrack ? `（当前视频为 ${codecLabel(videoTrack.codec)}）` : ''}`,
    )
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
  const player = new WasmPlayer({
    onLoading: showWasmLoading,
    onWarning(event) {
      if (event.code === 'avs2-memory-fallback' && activeWasmInfo) {
        activeWasmInfo.threads = event.threads
        activeWasmInfo.avs2Label = `${event.threads} 线程（内存回退）`
        setPlaybackStatus(`AVS2 内存不足，已降至 ${event.threads} 线程播放`)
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
    onState: handleWasmState,
    onStats: handleWasmStats,
    onEnded: handleWasmEnded,
    onError: handleWasmError,
  })
  player.setVolume(volumeLevel())
  wasmPlayer = player
  try {
    await player.start({
      file,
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
    || !Number.isFinite(fileDuration)
    || fileDuration <= 0
    || playbackEngine === null
  ) {
    return
  }
  const engine = playbackEngine
  const requestFile = currentFile
  const wasPaused = engine === 'wasm' ? wasmPaused : dom.mseVideo.paused
  const targetSeconds = Math.min(fileDuration, Math.max(0, seconds))
  const videoTrack = selectedVideoTrack()
  seekInProgress = true
  const session = wasmPlayer ?? mpegtsPlayer
  setPlaybackStatus('跳转中…')
  updateSeekDisplay()
  try {
    const { playbackFile, targetPts, keyframeTime } = await resolveSeek(
      requestFile, videoTrack, targetSeconds, fileDuration, fileFirstVideoPts,
    )
    if (currentFile !== requestFile || session !== (wasmPlayer ?? mpegtsPlayer)) return
    stopPlaybackInternal({ seeking: true })
    if (engine === 'wasm') {
      playbackSeekBaseSeconds = targetSeconds
      await startWasmPlayback({
        file: playbackFile,
        seekTargetPts: targetPts,
        seekBaseSeconds: targetSeconds,
      })
      if (wasPaused && playbackEngine === 'wasm' && wasmPlayer) {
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
      if (wasPaused && playbackEngine === 'mpegts' && mpegtsPlayer) {
        mpegtsPlayer.pause()
        mpegtsPaused = true
        setTransport(true, true)
        setPlaybackStatus('已暂停')
      }
    }
  } catch (error) {
    handlePlaybackError(error instanceof Error ? error.message : String(error))
  } finally {
    seekInProgress = false
    updatePlaybackButtons()
    updateSeekDisplay()
    showFullscreenChrome()
  }
}

async function startPlayback() {
  if (!currentFile || tracks.length === 0 || benchmarkRunning) {
    return
  }
  stopPlaybackInternal()
  playbackSeekBaseSeconds = 0
  const engine = dom.engineSelect.value
  if (engine === 'mpegts') {
    try {
      await startMpegtsSession()
    } catch (error) {
      handlePlaybackError(error instanceof Error ? error.message : String(error))
    }
  } else {
    await startWasmPlayback()
  }
  updatePlaybackButtons()
}

function updatePlaybackButtons() {
  const active = playbackEngine !== null
  dom.btnPlay.disabled = active || !canPlayCurrentFile()
  dom.btnStop.disabled = !active
  if (!active) {
    dom.btnPause.disabled = true
  }
}

async function togglePausePlayback() {
  if (playbackEngine === 'mpegts' && mpegtsPlayer) {
    if (mpegtsPaused || dom.mseVideo.paused) {
      try {
        await mpegtsPlayer.play()
      } catch (error) {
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
  stopPlaybackInternal()
  currentFile = null
  tracks = []
  fileDuration = null
  fileFirstVideoPts = null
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
  showStagePlaceholder('选择 TS 文件后点击播放')
  setPlaybackStatus('待机')
  updateTrackControlsState()
}

async function handleFileSelected(file) {
  if (!file || benchmarkRunning) return
  const sequence = ++loadSequence
  resetFileState()
  currentFile = file
  dom.fileMeta.hidden = false
  dom.dropZone.hidden = true
  showStagePlaceholder('正在解析媒体文件…')
  dom.dropTitle.textContent = file.name
  dom.dropHint.textContent = `${formatBytes(file.size)} · 正在解析节目信息…`
  setPlaybackStatus('解析 TS 节目信息…')
  dom.benchStatus.textContent = '正在标识轨道…'

  try {
    const result = await probeTsFile(file, {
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
    dom.dropHint.textContent = formatBytes(file.size)
    populateTracks(result.tracks)
    const durationVideo = selectedVideoTrack()
      || result.tracks.find((track) => track.kind === 'video')
      || null
    const [durationInfo, firstTiming] = await Promise.all([
      readTsDuration(file, durationVideo?.pid ?? null).catch(() => ({ duration: null })),
      durationVideo
        ? readFirstPesTiming(file, durationVideo.pid).catch(() => null)
        : Promise.resolve(null),
    ])
    if (sequence !== loadSequence) {
      return
    }
    fileDuration = durationInfo?.duration ?? null
    showFile(file, fileDuration)
    showStagePlaceholder('点击播放或按空格键开始')
    fileFirstVideoPts = firstTiming?.pts ?? firstTiming?.dts ?? null
    dom.btnPlay.disabled = false
    dom.btnBenchmark.disabled = false
    dom.benchStatus.textContent = '选择测试项目和帧数后，点击「开始测试」。'
    updatePlaybackButtons()
    updateSeekDisplay()
    setPlaybackStatus(`已识别 ${tracks.length} 条轨道${Number.isFinite(fileDuration) ? ` · 时长 ${formatPlaybackTime(fileDuration)}` : ''}`)
  } catch (error) {
    if (sequence !== loadSequence) {
      return
    }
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
  if (!currentFile || tracks.length === 0 || benchmarkRunning) {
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
    if (playbackEngine) stopPlaybackAndResetStage('已切换引擎，点击播放重新播放')
    updateTrackControlsState()
  })
  dom.wasmCodecSelect.addEventListener('change', () => {
    if (playbackEngine) stopPlaybackAndResetStage('已切换视频编码，点击播放重新播放')
    updateTrackControlsState()
  })
  dom.threadsSelect.addEventListener('change', () => {
    if (playbackEngine) stopPlaybackAndResetStage('已切换线程数，点击播放重新播放')
    updateTrackControlsState()
  })
  dom.avs2ModeSelect.addEventListener('change', () => {
    if (playbackEngine) stopPlaybackAndResetStage('已切换 AVS2 解码模式，点击播放重新播放')
    updateTrackControlsState()
  })
  dom.canvasResolution.addEventListener('change', updateCanvasResolution)
  new ResizeObserver(updateCanvasResolution).observe(dom.stage)
  window.addEventListener('resize', updateCanvasResolution)
  dom.renderBackendSelect.addEventListener('change', () => {
    if (playbackEngine) stopPlaybackAndResetStage('已切换渲染器，点击播放重新播放')
    replaceRenderCanvas()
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
    if (playbackEngine) stopPlaybackAndResetStage('已切换视频轨，点击播放重新播放')
    resetTrackSelectionForVideo()
    updateTrackControlsState()
  })
  dom.audioTrackSelect.addEventListener('change', () => {
    if (playbackEngine) stopPlaybackAndResetStage('已切换音频轨，点击播放重新播放')
    updateTrackControlsState()
  })

  dom.mseVideo.addEventListener('loadeddata', () => {
    if (mpegtsPlayer && dom.mseVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      dom.mseVideo.style.visibility = ''
      if (seekFrameRequest === null) releaseMsePicture()
    }
  })
  dom.mseVideo.addEventListener('waiting', stopMseMonitor)
  dom.mseVideo.addEventListener('playing', () => {
    if (playbackEngine !== 'mpegts') return
    if (!dom.renderMetric.hidden) startMseMonitor()
    mpegtsPaused = false
    setTransport(true)
    dom.btnPause.disabled = false
    setPlaybackStatus(mpegtsBaseStatus || 'mpegts.js 播放中')
  })
  dom.mseVideo.addEventListener('pause', () => {
    stopMseMonitor()
    if (playbackEngine !== 'mpegts' || dom.mseVideo.ended) return
    mpegtsPaused = true
    setTransport(true, true)
    setPlaybackStatus('已暂停')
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
    playbackEngine = null
    setTransport(false)
    mpegtsPaused = true
    dom.btnPause.disabled = true
    dom.btnStop.disabled = true
    dom.btnPlay.disabled = !canPlayCurrentFile()
    dom.playerOverlay.hidden = true
    setPlaybackStatus('播放完成')
  })
  dom.mseVideo.addEventListener('error', () => {
    if (playbackEngine !== 'mpegts') return
    const code = dom.mseVideo.error?.code
    let message = '视频播放出错'
    if (code === MediaError.MEDIA_ERR_DECODE) message = '浏览器解码视频失败'
    else if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) message = '当前浏览器不支持该媒体格式（或编码）'
    else if (code === MediaError.MEDIA_ERR_NETWORK) message = '读取本地文件失败'
    handlePlaybackError(message)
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
  bindControls({
    seek: seekTo,
    changeVolume(volume) {
      hybridAudioPlayer?.setVolume(volume)
      wasmPlayer?.setVolume(volume)
    },
    beforeTabChange() {
      if (playbackEngine) stopPlaybackAndResetStage()
    },
  })
  dom.playerTab.addEventListener('click', () => {
    if (!playbackEngine) updateTrackControlsState()
  })
  dom.benchTab.addEventListener('click', () => {
    if (!benchmarkRunning) updateTrackControlsState()
  })
  initCapabilities()
  bindDropZone(handleFileSelected)
  bindPlayerControls()
  bindBenchmarkControls()
  resetFileState()
  showFullscreenChrome = bindFullscreen(() => seekDragging || seekInProgress)
  setInterval(() => updateSeekDisplay(), 200)
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init)
} else {
  init()
}
