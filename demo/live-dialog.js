import { dom } from './demo-ui.js'

let request = null
let sequence = 0

function setError(message) {
  dom.streamDialogError.hidden = !message
  dom.streamDialogError.textContent = message || ''
}

function setBusy(busy) {
  dom.streamDialog.classList.toggle('busy', busy)
  dom.streamUrlInput.disabled = busy
  dom.streamPlay.disabled = busy
  dom.streamPlay.textContent = busy ? '连接中…' : '播放'
}

function cancelPending() {
  sequence++
  if (request) {
    const pending = request
    request = null
    pending.abort(new DOMException('Cancelled', 'AbortError'))
  }
  setBusy(false)
}

export function setLiveDialogStatus(text) {
  if (dom.streamDialog.open && dom.streamDialog.classList.contains('busy')) {
    dom.streamPlay.textContent = text
  }
}

export function closeLiveDialog() {
  if (request) cancelPending()
  if (dom.streamDialog.open) dom.streamDialog.close()
}

export function openLiveDialog(prefill) {
  if (typeof prefill === 'string' && prefill) dom.streamUrlInput.value = prefill
  setError('')
  setBusy(false)
  if (!dom.streamDialog.open) dom.streamDialog.showModal()
  dom.streamUrlInput.focus()
  dom.streamUrlInput.select()
}

export function bindLiveDialog({ onStart }) {
  dom.streamForm.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (request) return
    const value = dom.streamUrlInput.value.trim()
    let url
    try {
      url = new URL(value)
    } catch {
      setError('请输入以 http:// 或 https:// 开头的直播地址')
      dom.streamUrlInput.focus()
      return
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      setError('直播地址需以 http:// 或 https:// 开头')
      dom.streamUrlInput.focus()
      return
    }
    const current = ++sequence
    const controller = new AbortController()
    request = controller
    setError('')
    setBusy(true)
    try {
      await onStart(url.href, controller.signal)
      if (current !== sequence) return
      request = null
      setBusy(false)
      dom.streamUrlInput.value = ''
      closeLiveDialog()
    } catch (error) {
      if (current !== sequence) return
      request = null
      setBusy(false)
      if (error?.name === 'AbortError') return
      setError(describeLiveError(error, url.href))
    }
  })
  dom.streamCancel.addEventListener('click', () => {
    cancelPending()
    closeLiveDialog()
  })
  dom.streamDialog.addEventListener('cancel', (event) => {
    event.preventDefault()
    cancelPending()
    closeLiveDialog()
  })
  dom.streamDialog.addEventListener('click', (event) => {
    if (event.target !== dom.streamDialog) return
    cancelPending()
    closeLiveDialog()
  })
}

export function describeLiveError(error, url = '') {
  const code = error?.code
  if (code === 'INVALID_URL') return '请输入以 http:// 或 https:// 开头的直播地址'
  if (code === 'HTTP_ERROR') {
    const status = error.status
    if (status === 401 || status === 403) {
      return `服务器拒绝访问（HTTP ${status}），请检查地址中的鉴权参数`
    }
    if (status === 404) return '直播地址不存在（HTTP 404），请检查地址是否正确'
    if (status >= 500) return `直播服务器暂时不可用（HTTP ${status}），请稍后重试`
    return `直播服务器返回 HTTP ${status ?? '错误'}`
  }
  if (code === 'PROBE_TIMEOUT') {
    return '连接或探测直播流超时，请检查地址以及直播流是否持续发送节目信息'
  }
  if (code === 'PROBE_FAILED') {
    const detail = error.message || ''
    if (/No TS tracks|HTML/i.test(detail)) {
      return '无法识别直播流：未找到 MPEG-TS 节目与轨道信息'
    }
    return `无法识别直播流：${detail || '未找到 MPEG-TS 轨道'}`
  }
  if (code === 'LIVE_TRACKS_CHANGED') {
    return '直播流的节目或轨道信息已发生变化'
  }
  if (code === 'CONNECTION_FAILED') {
    let target = null
    try {
      target = new URL(url, location.href)
    } catch {
      target = null
    }
    const insecure = location.protocol === 'https:' && target?.protocol === 'http:'
    if (insecure) {
      return '无法连接直播流：可能是跨域（CORS）未放行、HTTPS 页面访问 HTTP/局域网地址被浏览器拦截，或地址不可达。Chrome/Edge 请允许本地网络访问权限；Safari 会拦截混合内容；也可使用本地代理转发。'
    }
    return '无法连接直播流：请检查地址是否可达，并确认服务器返回跨域（CORS）响应头。'
  }
  if (code === 'STALL_TIMEOUT') return '直播流长时间没有数据，正在重连'
  return `直播播放失败：${error?.message || String(error)}`
}
