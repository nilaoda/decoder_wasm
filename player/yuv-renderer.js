// Minimal WebGL2 YUV420P renderer for AVS+ (8-bit) and AVS2 (10-bit) planes.
// Plane uploads honour stride via UNPACK_ROW_LENGTH; colour conversion uses
// limited-range BT.709 for 8-bit and limited-range BT.2020 for 10-bit.

export function resizeVideoCanvas(canvas, frame, maxWidth) {
  // Standalone WebGL callers historically cap only the width.
  const scale = maxWidth == null
    ? Math.min(1, 1920 / frame.width)
    : Math.min(1, maxWidth / frame.width, maxWidth * 9 / 16 / frame.height)
  const width = Math.max(1, Math.round(frame.width * scale))
  const height = Math.max(1, Math.round(frame.height * scale))
  if (canvas.width === width && canvas.height === height) return false
  canvas.width = width
  canvas.height = height
  return true
}

const VERTEX_SHADER = `#version 300 es
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  // Flip vertically: source row 0 is the top of the picture.
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
}
`

const FRAGMENT_SHADER_8BIT = `#version 300 es
precision highp float;
uniform sampler2D uTexY;
uniform sampler2D uTexU;
uniform sampler2D uTexV;
in vec2 vUv;
out vec4 outColor;

void main() {
  float y = (texture(uTexY, vUv).r - 16.0 / 255.0) * (255.0 / 219.0);
  float u = (texture(uTexU, vUv).r - 0.5) * (255.0 / 224.0);
  float v = (texture(uTexV, vUv).r - 0.5) * (255.0 / 224.0);
  vec3 rgb = vec3(
    y + 1.5748 * v,
    y - 0.1873 * u - 0.4681 * v,
    y + 1.8556 * u
  );
  outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`

const FRAGMENT_SHADER_8BIT_DEINTERLACE = `#version 300 es
precision highp float;
uniform sampler2D uTexY;
uniform sampler2D uTexU;
uniform sampler2D uTexV;
uniform sampler2D uPrevY;
uniform float uField; // 0 = top field (even rows), 1 = bottom field (odd rows)
uniform float uHasPrev;
in vec2 vUv;
out vec4 outColor;

float fetchY(sampler2D tex, int x, int y, int width, int height) {
  x = clamp(x, 0, width - 1);
  y = clamp(y, 0, height - 1);
  return texelFetch(tex, ivec2(x, y), 0).r;
}

void main() {
  ivec2 size = textureSize(uTexY, 0);
  int width = size.x;
  int height = size.y;
  int x = clamp(int(floor(vUv.x * float(width))), 0, width - 1);
  int row = clamp(int(floor(vUv.y * float(height))), 0, height - 1);
  int parity = int(uField + 0.5) & 1;

  float yNorm;
  if ((row & 1) == parity) {
    yNorm = texelFetch(uTexY, ivec2(x, row), 0).r;
  } else {
    int up = row - 1;
    int down = row + 1;
    if (up < 0) {
      up = min(row + 1, height - 1);
      down = up;
    } else if (down >= height) {
      down = max(row - 1, 0);
      up = down;
    }

    // Edge-directed spatial interpolation (ELA): pick the diagonal pair
    // across the missing line with the smallest difference so moving edges
    // stay sharp and stable instead of zig-zagging between fields.
    float spatial = 0.0;
    float bestScore = 1e9;
    for (int d = -3; d <= 3; d++) {
      float a = fetchY(uTexY, x + d, up, width, height);
      float b = fetchY(uTexY, x - d, down, width, height);
      float score = abs(a - b) + 0.0025 * abs(float(d));
      if (score < bestScore) {
        bestScore = score;
        spatial = 0.5 * (a + b);
      }
    }

    if (uHasPrev > 0.5) {
      // Motion-adaptive weave: in static areas use the other field of the
      // current frame (full vertical resolution); if either the missing line
      // itself or its neighboring present lines changed since the previous
      // frame, fall back to spatial ELA to avoid combing/ghosting.
      float currentRow = fetchY(uTexY, x, row, width, height);
      float prevRow = fetchY(uPrevY, x, row, width, height);
      float prevUp = fetchY(uPrevY, x, up, width, height);
      float prevDown = fetchY(uPrevY, x, down, width, height);
      float currentUp = fetchY(uTexY, x, up, width, height);
      float currentDown = fetchY(uTexY, x, down, width, height);
      float motionMissing = abs(currentRow - prevRow);
      float motionPresent = 0.5 * (
        abs(currentUp - prevUp) + abs(currentDown - prevDown)
      );
      // Small 3-tap smoothing reduces compression noise false positives.
      float motionDiff = max(motionMissing, motionPresent);
      float motion = smoothstep(0.012, 0.05, motionDiff);
      yNorm = mix(currentRow, spatial, motion);
    } else {
      yNorm = spatial;
    }
  }

  float y = (yNorm - 16.0 / 255.0) * (255.0 / 219.0);
  float u = (texture(uTexU, vUv).r - 0.5) * (255.0 / 224.0);
  float v = (texture(uTexV, vUv).r - 0.5) * (255.0 / 224.0);
  vec3 rgb = vec3(
    y + 1.5748 * v,
    y - 0.1873 * u - 0.4681 * v,
    y + 1.8556 * u
  );
  outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`

const FRAGMENT_SHADER_10BIT = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D uTexY;
uniform usampler2D uTexU;
uniform usampler2D uTexV;
in vec2 vUv;
out vec4 outColor;

void main() {
  ivec2 lumaSize = textureSize(uTexY, 0);
  ivec2 lumaPos = clamp(ivec2(vUv * vec2(lumaSize)), ivec2(0), lumaSize - 1);
  float y = (float(texelFetch(uTexY, lumaPos, 0).r) / 1023.0 - 64.0 / 1023.0) * (1023.0 / 876.0);

  ivec2 chromaSize = textureSize(uTexU, 0);
  ivec2 chromaPos = clamp(ivec2(vUv * vec2(chromaSize)), ivec2(0), chromaSize - 1);
  float u = (float(texelFetch(uTexU, chromaPos, 0).r) / 1023.0 - 512.0 / 1023.0) * (1023.0 / 896.0);
  float v = (float(texelFetch(uTexV, chromaPos, 0).r) / 1023.0 - 512.0 / 1023.0) * (1023.0 / 896.0);

  vec3 rgb = vec3(
    y + 1.4746 * v,
    y - 0.16455 * u - 0.57135 * v,
    y + 1.8814 * u
  );
  outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}
`

function compileShader(gl, type, source) {
  const shader = gl.createShader(type)
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader)
    gl.deleteShader(shader)
    throw new Error(`WebGL shader compile failed: ${log}`)
  }
  return shader
}

function createProgram(gl, fragmentSource) {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER)
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  gl.attachShader(program, vertexShader)
  gl.attachShader(program, fragmentShader)
  gl.linkProgram(program)
  gl.deleteShader(vertexShader)
  gl.deleteShader(fragmentShader)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(`WebGL program link failed: ${log}`)
  }
  return program
}

function resetHdrOutput(gl) {
  try {
    if (typeof gl.drawingBufferToneMapping === 'function') {
      gl.drawingBufferToneMapping({ mode: 'standard' })
    } else {
      gl.canvas.configureHighDynamicRange?.({ mode: 'default' })
    }
  } catch {
    // Color space and dynamic range can be reset independently.
  }
  try {
    gl.drawingBufferColorSpace = 'srgb'
  } catch {
    // The context may have been lost.
  }
}

// Use the same checks for the environment panel and the actual WebGL target.
export function enableHdrOutput(gl, space) {
  if (!('drawingBufferColorSpace' in gl)) return false
  try {
    gl.drawingBufferColorSpace = space
    // WebKit may silently ignore Rec. 2100 assignments.
    if (gl.drawingBufferColorSpace === space) {
      if (typeof gl.drawingBufferToneMapping === 'function') {
        if (gl.drawingBufferToneMapping({ mode: 'extended' })?.mode === 'extended') return true
      } else if (typeof gl.canvas.configureHighDynamicRange === 'function') {
        gl.canvas.configureHighDynamicRange({ mode: 'extended', colorSpace: space })
        return true
      }
    }
  } catch {
    // Rec. 2100 or extended range may be disabled by the browser.
  }
  resetHdrOutput(gl)
  return false
}

export function hdrSourceMode({ colorSpace: color, bitDepth }) {
  if (bitDepth !== 10 || !color?.colourDescription || color.primaries !== 9
      || color.matrix !== 8 || color.fullRange) return null
  if (color.transfer === 16) return 'PQ'
  if (color.transfer === 14) return 'HLG'
  return null
}

export async function createVideoRenderer(canvas, { backend = 'webgpu', signal, onWarning } = {}) {
  signal?.throwIfAborted()
  if (backend === 'webgpu') {
    try {
      const { createWebGpuRenderer } = await import('./webgpu-renderer.js')
      return await createWebGpuRenderer(canvas, signal)
    } catch (error) {
      signal?.throwIfAborted()
      onWarning?.({ code: 'webgpu-fallback', error })
    }
  } else if (backend !== 'webgl2') {
    throw new RangeError('Expected webgl2 or webgpu')
  }
  return new YuvRenderer(canvas)
}

export class YuvRenderer {
  constructor(canvas) {
    this.backend = 'webgl2'
    this.maxWidth = null
    this.canvas = canvas
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    })
    if (!gl) {
      throw new Error('当前浏览器不支持 WebGL2，无法渲染 WASM 视频')
    }
    this.gl = gl
    this.programs = new Map()
    this.textures = new Map()
    this.yTextures = [null, null]
    this.currentYIndex = 0
    this.hasPrevY = false
    this.lastUploadedFrame = null
    this.hdrMode = null
    this.hdrRequested = false
    this.requestedColorSpace = 'srgb'

    this.vao = gl.createVertexArray()
    gl.bindVertexArray(this.vao)
    this.vertexBuffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer)
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    )
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    gl.bindVertexArray(null)

    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
    gl.disable(gl.DEPTH_TEST)
    gl.disable(gl.BLEND)
  }

  reset({ keepPicture = false } = {}) {
    // A seek can keep the displayed picture, but never its deinterlacing history.
    if (!keepPicture) this.gl.clear(this.gl.COLOR_BUFFER_BIT)
    this.lastUploadedFrame = null
    this.hasPrevY = false
  }

  setCanvasLimit(maxWidth) {
    if (this.maxWidth === maxWidth) return
    this.maxWidth = maxWidth
    if (this.lastUploadedFrame) this.render(this.lastUploadedFrame, this.lastOptions)
  }

  render(frame, options = {}) {
    this.lastOptions = options
    const gl = this.gl
    const bitDepth = frame.bitDepth <= 8 ? 8 : 10
    const deinterlace = Boolean(options.deinterlace && bitDepth === 8)
    const field = options.field === 1 ? 1 : 0
    if (resizeVideoCanvas(this.canvas, frame, this.maxWidth)) {
      gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    }
    if (frame.width !== this.lastWidth || frame.height !== this.lastHeight) {
      this.lastWidth = frame.width
      this.lastHeight = frame.height
      this.#resetYTextures()
    }

    this.#applyOutputColorSpace(frame)
    const program = this.#getProgram(deinterlace ? '8-deinterlace' : bitDepth)
    // Field rendering draws the same decoded frame twice (top and bottom
    // field); skip redundant YUV texture uploads for the second draw.
    if (frame !== this.lastUploadedFrame) {
      if (frame.bitDepth <= 8) {
        if (this.lastUploadedFrame !== null) {
          const previousIndex = this.currentYIndex
          this.currentYIndex = 1 - previousIndex
          this.hasPrevY = this.yTextures[previousIndex]?.bitDepth === 8
        }
        this.#uploadYPlane(this.currentYIndex, frame.planes[0], frame, bitDepth)
      } else {
        this.#uploadYPlane(this.currentYIndex, frame.planes[0], frame, bitDepth)
        this.hasPrevY = false
      }
      this.#uploadPlane(1, frame.planes[1], frame)
      this.#uploadPlane(2, frame.planes[2], frame)
      this.lastUploadedFrame = frame
    }

    const currentY = this.yTextures[this.currentYIndex]
    const previousY = this.hasPrevY
      ? this.yTextures[1 - this.currentYIndex]
      : currentY
    gl.useProgram(program)
    if (deinterlace) {
      gl.uniform1f(gl.getUniformLocation(program, 'uField'), field)
      gl.uniform1f(gl.getUniformLocation(program, 'uHasPrev'), this.hasPrevY ? 1 : 0)
    }
    gl.bindVertexArray(this.vao)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, currentY?.texture ?? null)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.textures.get('u')?.texture ?? null)
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.textures.get('v')?.texture ?? null)
    gl.activeTexture(gl.TEXTURE3)
    gl.bindTexture(gl.TEXTURE_2D, previousY?.texture ?? null)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.bindVertexArray(null)
  }

  #applyOutputColorSpace(frame) {
    const mode = hdrSourceMode(frame)
    this.hdrRequested = Boolean(mode)
    const requested = mode ? 'rec2100-' + mode.toLowerCase() : 'srgb'
    if (requested === this.requestedColorSpace) return
    this.requestedColorSpace = requested
    if (!mode) {
      if (this.hdrMode) resetHdrOutput(this.gl)
      this.hdrMode = null
      return
    }
    const enabled = enableHdrOutput(this.gl, requested)
    this.hdrMode = enabled ? mode : null
  }

  #getProgram(key) {
    let program = this.programs.get(key)
    if (program) {
      return program
    }
    const gl = this.gl
    let source
    if (key === '8-deinterlace') {
      source = FRAGMENT_SHADER_8BIT_DEINTERLACE
    } else if (key === 8) {
      source = FRAGMENT_SHADER_8BIT
    } else {
      source = FRAGMENT_SHADER_10BIT
    }
    program = createProgram(gl, source)
    gl.useProgram(program)
    gl.uniform1i(gl.getUniformLocation(program, 'uTexY'), 0)
    gl.uniform1i(gl.getUniformLocation(program, 'uTexU'), 1)
    gl.uniform1i(gl.getUniformLocation(program, 'uTexV'), 2)
    const prevLoc = gl.getUniformLocation(program, 'uPrevY')
    if (prevLoc !== null) {
      gl.uniform1i(prevLoc, 3)
    }
    this.programs.set(key, program)
    return program
  }

  #resetYTextures() {
    const gl = this.gl
    for (const entry of this.yTextures) {
      if (entry) gl.deleteTexture(entry.texture)
    }
    this.yTextures = [null, null]
    this.currentYIndex = 0
    this.hasPrevY = false
    this.lastUploadedFrame = null
  }

  #uploadYPlane(slot, plane, frame, bitDepth) {
    const gl = this.gl
    const bytesPerSample = bitDepth === 8 ? 1 : 2
    const data = plane.buffer instanceof ArrayBuffer
      ? new Uint8Array(plane.buffer)
      : plane.data
    let entry = this.yTextures[slot]
    if (
      !entry
      || entry.width !== plane.width
      || entry.height !== plane.height
      || entry.bitDepth !== bitDepth
    ) {
      if (entry) gl.deleteTexture(entry.texture)
      const texture = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      const filter = bitDepth === 8 ? gl.LINEAR : gl.NEAREST
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
      entry = {
        texture,
        width: plane.width,
        height: plane.height,
        bitDepth,
      }
      this.yTextures[slot] = entry
      this.#setUnpackRowLength(plane, frame, bytesPerSample)
      if (bitDepth === 8) {
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.R8, plane.width, plane.height, 0,
          gl.RED, gl.UNSIGNED_BYTE, data,
        )
      } else {
        const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.R16UI, plane.width, plane.height, 0,
          gl.RED_INTEGER, gl.UNSIGNED_SHORT, samples,
        )
      }
      return
    }

    gl.bindTexture(gl.TEXTURE_2D, entry.texture)
    this.#setUnpackRowLength(plane, frame, bytesPerSample)
    if (bitDepth === 8) {
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
        gl.RED, gl.UNSIGNED_BYTE, data,
      )
    } else {
      const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
        gl.RED_INTEGER, gl.UNSIGNED_SHORT, samples,
      )
    }
  }

  #uploadPlane(index, plane, frame) {
    const gl = this.gl
    const key = index === 0 ? 'y' : index === 1 ? 'u' : 'v'
    const bitDepth = frame.bitDepth <= 8 ? 8 : 10
    const bytesPerSample = bitDepth === 8 ? 1 : 2
    const data = plane.buffer instanceof ArrayBuffer
      ? new Uint8Array(plane.buffer)
      : plane.data
    let entry = this.textures.get(key)
    if (
      !entry
      || entry.width !== plane.width
      || entry.height !== plane.height
      || entry.bitDepth !== bitDepth
    ) {
      if (entry) {
        gl.deleteTexture(entry.texture)
      }
      const texture = gl.createTexture()
      gl.bindTexture(gl.TEXTURE_2D, texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      const filter = bitDepth === 8 ? gl.LINEAR : gl.NEAREST
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
      entry = { texture, width: plane.width, height: plane.height, bitDepth }
      this.textures.set(key, entry)
      this.#setUnpackRowLength(plane, frame, bytesPerSample)
      if (bitDepth === 8) {
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.R8, plane.width, plane.height, 0,
          gl.RED, gl.UNSIGNED_BYTE, data,
        )
      } else {
        const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
        gl.texImage2D(
          gl.TEXTURE_2D, 0, gl.R16UI, plane.width, plane.height, 0,
          gl.RED_INTEGER, gl.UNSIGNED_SHORT, samples,
        )
      }
      return
    }

    gl.bindTexture(gl.TEXTURE_2D, entry.texture)
    this.#setUnpackRowLength(plane, frame, bytesPerSample)
    if (bitDepth === 8) {
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
        gl.RED, gl.UNSIGNED_BYTE, data,
      )
    } else {
      const samples = new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2)
      gl.texSubImage2D(
        gl.TEXTURE_2D, 0, 0, 0, plane.width, plane.height,
        gl.RED_INTEGER, gl.UNSIGNED_SHORT, samples,
      )
    }
  }

  #setUnpackRowLength(plane, frame, bytesPerSample) {
    const gl = this.gl
    const stride = plane.stride ?? plane.width * bytesPerSample
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, Math.floor(stride / bytesPerSample))
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1)
  }

  dispose() {
    const gl = this.gl
    for (const program of this.programs.values()) {
      gl.deleteProgram(program)
    }
    for (const entry of this.textures.values()) {
      gl.deleteTexture(entry.texture)
    }
    for (const entry of this.yTextures) {
      if (entry) gl.deleteTexture(entry.texture)
    }
    gl.deleteBuffer(this.vertexBuffer)
    gl.deleteVertexArray(this.vao)
    this.programs.clear()
    this.textures.clear()
    this.yTextures = [null, null]
    this.lastUploadedFrame = null
  }
}
