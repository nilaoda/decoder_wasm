const paths = {
  install: 'M12 3v12m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4',
  screen: 'M4 4h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM9 21h6M10 8l5 3-5 3Z',
  bars: 'M3 3v18h18M8 16v-5m5 5V5m5 11V8',
  down: 'm6 9 6 6 6-6',
  keyboard: 'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  file: 'M5 2h9l5 5v15H5ZM14 2v6h5M9 12h6m-6 4h4',
  film: 'M3 6q0-2 2-2h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2ZM7 4v16M17 4v16M3 8h4M3 12h4M3 16h4M17 8h4M17 12h4M17 16h4M10.5 9.5l4 2.5-4 2.5Z',
  folder: 'M3 18 2 6q0-2 2-2h5l2 2h8q2 0 2 2v2M3 18l3-8h17l-3 9q-.4 1-2 1H5q-2 0-2-2Z',
  play: 'M6 4q0-2 2-1l13 8q1.5 1 0 2L8 21q-2 1-2-1Z',
  stop: 'M5 6q0-1 1-1h12q1 0 1 1v12q0 1-1 1H6q-1 0-1-1Z',
  volume: 'M2 9h4l5-4v14l-5-4H2ZM15 8q4 4 0 8m3-11q7 7 0 14',
  muted: 'M2 9h4l5-4v14l-5-4H2ZM16 9l6 6m0-6-6 6',
  pip: 'M2 4h20v16H2ZM12 11h7v6h-7Z',
  settings: 'M10 2h4l.6 2.4 2 .9L19 4l2.5 4-2 2v4l2 2-2.5 4-2.4-1.3-2 .9L14 22h-4l-.6-2.4-2-.9L5 20l-2.5-4 2-2v-4l-2-2L5 4l2.4 1.3 2-.9ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z',
  expand: 'M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5',
  collapse: 'M8 4v5H3m18 0h-5V4M3 15h5v5m8 0v-5h5',
  pulse: 'M2 12h5l3-9 4 18 3-9h5',
  sliders: 'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4h4v4H7Zm6 6h4v4h-4Zm-6 6h4v4H7Z',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v6m0-10v.2',
  layers: 'm2 7 10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  copy: 'M8 8h13v13H8ZM3 16V3h13',
  shield: 'M12 2q4 3 9 3v6q0 7-9 11-9-4-9-11V5q5 0 9-3ZM8 12l3 3 5-6',
  broadcast: 'M12 10a2 2 0 1 1 0 4 2 2 0 1 1 0-4ZM8.5 7.5a5 5 0 0 0 0 9M15.5 7.5a5 5 0 0 1 0 9M5.5 4.5a9 9 0 0 0 0 15M18.5 4.5a9 9 0 0 1 0 15',
}

export function setIcon(element, name) {
  element.dataset.icon = name
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', paths[name])
  svg.append(path)
  element.replaceChildren(svg)
}

function drawWave(canvas) {
  const { clientWidth: width, clientHeight: height } = canvas
  if (!width || !height) return
  const scale = Math.min(window.devicePixelRatio, 2)
  canvas.width = width * scale
  canvas.height = height * scale
  const ctx = canvas.getContext('2d')
  ctx.scale(width * scale / 1000, height * scale / 500)
  const stroke = ctx.createLinearGradient(0, 0, 1000, 0)
  stroke.addColorStop(0, '#fd6328')
  stroke.addColorStop(.18, '#ff8845')
  stroke.addColorStop(.5, '#ff603022')
  stroke.addColorStop(.8, '#ff6931')
  stroke.addColorStop(1, '#ff9358')
  ctx.strokeStyle = stroke
  ctx.lineWidth = width < 600 ? 1.25 : .9
  for (let i = 0; i < 44; i++) {
    const t = i / 43
    ctx.globalAlpha = .16 + .55 * (1 - t) ** 2
    ctx.beginPath()
    ctx.moveTo(-10, 250 + 165 * t)
    ctx.bezierCurveTo(135, 174 + 332 * t, 240, 460 - 166 * t, 490, 394 + 54 * t)
    ctx.bezierCurveTo(740, 328 + 274 * t, 804, 148 + 295 * t, 1010, 273 - 145 * t)
    ctx.stroke()
  }
}

export function initAppearance() {
  document.querySelectorAll('[data-icon]').forEach(el => setIcon(el, el.dataset.icon))
  const wave = document.querySelector('#wave')
  new ResizeObserver(() => drawWave(wave)).observe(wave)
  const scheme = matchMedia('(prefers-color-scheme: light)')
  const themes = document.querySelector('#themes')
  let preference = 'dark'
  try {
    preference = localStorage.getItem('decoder-theme') || preference
  } catch { /* Storage may be disabled. */ }
  function applyTheme() {
    const light = preference === 'light' || (preference === 'system' && scheme.matches)
    document.documentElement.classList.toggle('light', light)
    for (const button of themes.children) {
      button.setAttribute('aria-pressed', button.dataset.theme === preference)
    }
  }
  for (const button of themes.children) {
    button.onclick = () => {
      preference = button.dataset.theme
      applyTheme()
      themes.hidePopover()
      try {
        localStorage.setItem('decoder-theme', preference)
      } catch { /* Keep the current selection for this page. */ }
    }
  }
  scheme.addEventListener('change', applyTheme)
  applyTheme()
}
