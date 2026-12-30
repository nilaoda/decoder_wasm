import { hdrSourceMode, resizeVideoCanvas } from './yuv-renderer.js'

// Both 8-bit and 10-bit planes use integer textures with byte strides.
const shader = `
@group(0) @binding(0) var planeY: texture_2d<u32>;
@group(0) @binding(1) var planeU: texture_2d<u32>;
@group(0) @binding(2) var planeV: texture_2d<u32>;
@group(0) @binding(3) var prevY: texture_2d<u32>;

struct Options {
  depth: u32,
  transfer: u32,
  field: i32,
  hasPrev: u32,
  hlgGainPercent: u32, // zero selects SDR highlight adaptation
  outputWidth: u32,
  outputHeight: u32,
  packed: u32,
}
@group(0) @binding(4) var<uniform> options: Options;

@vertex fn vertex(@builtin(vertex_index) index: u32) -> @builtin(position) vec4f {
  let points = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  return vec4f(points[index], 0, 1);
}

fn luma(tex: texture_2d<u32>, point: vec2i) -> f32 {
  let limit = vec2i(textureDimensions(tex)) - 1;
  return f32(textureLoad(tex, clamp(point, vec2i(0), limit), 0).r);
}

// Match the WebGL motion-adaptive weave and edge-directed interpolation.
fn fieldLuma(p: vec2i) -> f32 {
  let current = luma(planeY, p);
  if (options.field < 0 || (p.y & 1) == options.field) { return current; }
  let last = i32(textureDimensions(planeY).y) - 1;
  let up = vec2i(p.x, select(p.y - 1, 1, p.y == 0));
  let down = vec2i(p.x, select(p.y + 1, last - 1, p.y == last));
  var best = 1e9;
  var spatial = 0.0;
  for (var d = -3; d <= 3; d++) {
    let a = luma(planeY, up + vec2i(d, 0));
    let b = luma(planeY, down - vec2i(d, 0));
    let score = abs(a - b) + 0.0025 * 255.0 * abs(f32(d));
    if (score < best) {
      best = score;
      spatial = (a + b) * 0.5;
    }
  }
  if (options.hasPrev == 0u) { return spatial; }
  let missing = abs(current - luma(prevY, p));
  let present = 0.5 * (abs(luma(planeY, up) - luma(prevY, up))
                     + abs(luma(planeY, down) - luma(prevY, down)));
  return mix(current, spatial, smoothstep(0.012, 0.05, max(missing, present) / 255.0));
}

// BT.2100 reference display (1000 nits, gamma 1.2), SDR white at 203 nits.
fn hlgLight(x: vec3f) -> vec3f {
  let scene = select((exp((x - 0.55991073) / 0.17883277) + 0.28466892) / 12.0,
                     x * x / 3.0, x <= vec3f(0.5));
  let luminance = dot(scene, vec3f(0.2627, 0.6780, 0.0593));
  return scene * pow(luminance, 0.2) * (1000.0 / 203.0);
}

// SMPTE ST 2084 EOTF.
fn pqLight(x: vec3f) -> vec3f {
  let p = pow(x, vec3f(32.0 / 2523.0));
  let ratio = max(p - 3424.0 / 4096.0, vec3f(0)) / (2413.0 / 128.0 - p * (2392.0 / 128.0));
  return pow(ratio, vec3f(16384.0 / 2610.0)) * (10000.0 / 203.0);
}

// BT.2390 in PQ units. Adapt diffuse highlights to the SDR reference
// while letting specular highlights reach the HLG display peak.
fn hlgIntensity(i: f32) -> f32 {
  const peak = 0.7518271;   // 1000 nits
  const white = 0.5806889;  // 203 nits
  const black = 0.0833275;  // 0.203 nits
  const knee = 1.5 * white - 0.5 * peak;
  let t = saturate((i - knee) / (peak - knee));
  let shoulder = mix(knee, white, t * t * (3.0 - 2.0 * t))
               + (peak - knee) * t * (1.0 - t) * (1.0 - t);
  let base = select(i, shoulder, i > knee);
  let lift = black * pow(max(1.0 - base / peak, 0.0), 4.0);
  let diffuse = min(white, base + lift);
  return mix(diffuse, i, smoothstep(0.628728, peak, i)); // 320 to 1000 nits
}

fn adaptHlg(light: vec3f) -> vec3f {
  // BT.2020 to cone responses. In IPT, scaling P and T together is
  // equivalent to scaling the deviation of each PQ response from I.
  let lms = mat3x3f(vec3f(0.412037, 0.166661, 0.024112),
                    vec3f(0.523912, 0.720395, 0.075475),
                    vec3f(0.064051, 0.112944, 0.900413)) * light;
  let p = pow(lms * (203.0 / 10000.0), vec3f(2610.0 / 16384.0));
  let signal = pow((3424.0 / 4096.0 + (2413.0 / 128.0) * p)
                 / (1.0 + (2392.0 / 128.0) * p), vec3f(2523.0 / 32.0));
  let i = dot(signal, vec3f(0.4, 0.4, 0.2));
  let mapped = hlgIntensity(i);
  let hull = i * (3.0 - i) * (3.0 - i);
  let mappedHull = mapped * (3.0 - mapped) * (3.0 - mapped);
  let chroma = min(i / mapped, mappedHull / max(hull, 1e-6));
  let response = pqLight(saturate(mapped + (signal - i) * chroma));
  let rgb = mat3x3f(vec3f(3.436816, -0.791060, -0.025729),
                    vec3f(-2.506774, 1.983602, -0.099140),
                    vec3f(0.069958, -0.192542, 1.124869)) * response;
  return max((rgb - 0.001) / 0.999, vec3f(0));
}

// Scale linear RGB together to preserve chromaticity. Above reference white
// a rational shoulder joins with the same slope and fixes the 1000-nit peak.
fn boostHlg(light: vec3f, gain: f32) -> vec3f {
  const peak = 1000.0 / 203.0;
  let level = max(light.r, max(light.g, light.b));
  if (level <= 1.0) { return light * gain; }
  let curvature = gain / (peak - gain) - 1.0 / (peak - 1.0);
  let delta = level - 1.0;
  let boosted = gain + gain * delta / (1.0 + curvature * delta);
  return light * (boosted / level);
}

fn mapToP3(light: vec3f) -> vec3f {
  let p3 = mat3x3f(vec3f(1.343578, -0.065298, 0.002822),
                   vec3f(-0.282180, 1.075788, -0.019598),
                   vec3f(-0.061398, -0.010490, 1.016776)) * light;
  // Near the P3 boundary, gradually map BT.2020 primaries to the P3
  // primaries. Keep luminance independent of chroma and HDR headroom.
  let weights = vec3f(0.228975, 0.691739, 0.079286);
  let luminance = dot(p3, weights);
  let minimum = min(p3.r, min(p3.g, p3.b));
  let proximity = 1.0 - minimum / max(luminance, 1e-8);
  let blend = 0.8 * smoothstep(0.6, 1.0, proximity);
  let mapped = mix(p3, light, blend);

  // Bring residual negative channels to the gamut boundary together.
  let low = min(0.0, min(mapped.r, min(mapped.g, mapped.b)));
  let positive = mapped - low;
  return positive * (luminance / max(dot(positive, weights), 1e-8));
}

fn displayP3(light: vec3f) -> vec3f {
  let x = mapToP3(light);
  return select(1.055 * pow(x, vec3f(1.0 / 2.4)) - 0.055,
                x * 12.92, x <= vec3f(0.0031308));
}

fn decode10(yCode: f32, uCode: f32, vCode: f32) -> vec4f {
  let y = (yCode - 64.0) / 876.0;
  let u = (uCode - 512.0) / 896.0;
  let v = (vCode - 512.0) / 896.0;
  let rgb = saturate(vec3f(y + 1.4746*v, y - 0.16455*u - 0.57135*v, y + 1.8814*u));
  return vec4f(rgb, 1);
}

fn average3x3(p: vec2i) -> f32 {
  var sum = 0u;
  for (var row = -1; row <= 1; row++) {
    for (var col = -1; col <= 1; col++) {
      let q = p + vec2i(col, row);
      if (options.packed != 0u) {
        let block = textureLoad(planeY, q / 2, 0);
        sum += block[(q.y & 1) * 2 + (q.x & 1)] & 1023u;
      } else {
        sum += textureLoad(planeY, q, 0).r;
      }
    }
  }
  return f32(sum) / 9.0;
}

fn sampleVideo(position: vec4f) -> vec4f {
  let size = textureDimensions(planeY);
  let source = select(size, size * 2u, options.packed != 0u);
  let output = vec2u(options.outputWidth, options.outputHeight);
  let p = vec2i(position.xy * vec2f(source) / vec2f(output));
  if (options.packed != 0u) {
    // One texel holds a 2x2 luma block in raster order. Its spare high
    // bits carry the corresponding U and V, split 6+4 by avs2w_pack_420.
    let block = textureLoad(planeY, p / 2, 0);
    let samples = vec4f(block & vec4u(1023));
    var y = samples[(p.y & 1) * 2 + (p.x & 1)];
    if (all(output == size)) {
      y = dot(samples, vec4f(0.25));
    } else if (all(output * 3u == source)) {
      y = average3x3(p);
    }
    let uv = (block.xz >> vec2u(10)) | ((block.yw >> vec2u(10)) << vec2u(6));
    return decode10(y, f32(uv.x), f32(uv.y));
  }
  let cb = f32(textureLoad(planeU, p / 2, 0).r);
  let cr = f32(textureLoad(planeV, p / 2, 0).r);
  if (options.depth == 8u) {
    let y = (fieldLuma(p) - 16.0) / 219.0;
    let u = (cb - 128.0) / 224.0;
    let v = (cr - 128.0) / 224.0;
    return vec4f(y + 1.5748*v, y - 0.1873*u - 0.4681*v, y + 1.8556*u, 1);
  }
  // Average luma before the expensive HDR conversion. At 2:1 the
  // original 4:2:0 chroma planes already match the output resolution.
  var sampleY = luma(planeY, p);
  if (all(source == 2u * output)) {
    sampleY = (sampleY + luma(planeY, p - vec2i(1, 0))
             + luma(planeY, p - vec2i(0, 1)) + luma(planeY, p - vec2i(1, 1))) * 0.25;
  } else if (all(source == 3u * output)) {
    sampleY = average3x3(p);
  }
  return decode10(sampleY, cb, cr);
}

@fragment fn fragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
  return sampleVideo(position);
}

// Cache the HDR transform on a regular RGB grid, independent of frame size.
// Half-float entries retain super-white values, with hardware trilinear sampling.
@group(0) @binding(5) var colors: texture_3d<f32>;
@group(0) @binding(6) var filterColors: sampler;
@group(0) @binding(7) var table: texture_storage_3d<rgba16float, write>;

@compute @workgroup_size(4, 4, 4)
fn buildTable(@builtin(global_invocation_id) cell: vec3u) {
  let size = textureDimensions(table);
  if (any(cell >= size)) { return; }
  let rgb = vec3f(cell) / vec3f(size - 1u);
  var light: vec3f;
  if (options.transfer == 14u) {
    light = hlgLight(rgb);
    if (options.hlgGainPercent == 0u) {
      light = adaptHlg(light);
    } else if (options.hlgGainPercent > 100u) {
      light = boostHlg(light, f32(options.hlgGainPercent) / 100.0);
    }
  } else {
    light = pqLight(rgb);
  }
  textureStore(table, cell, vec4f(displayP3(light), 1));
}

@fragment fn hdrFragment(@builtin(position) position: vec4f) -> @location(0) vec4f {
  let rgb = sampleVideo(position).rgb;
  let size = vec3f(textureDimensions(colors));
  let uvw = (rgb * (size - 1.0) + 0.5) / size;
  return textureSampleLevel(colors, filterColors, uvw, 0);
}
`

export async function createWebGpuRenderer(canvas, signal) {
  const adapter = await navigator.gpu?.requestAdapter()
  if (!adapter) throw new Error('WebGPU adapter unavailable')
  signal?.throwIfAborted()
  const device = await adapter.requestDevice()
  try {
    // Compile before locking the caller's canvas to a context type.
    const module = device.createShaderModule({ code: shader })
    const compile = (format, entryPoint) => device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'vertex' },
      fragment: { module, entryPoint, targets: [{ format }] },
    })
    const format = navigator.gpu.getPreferredCanvasFormat()
    const standard = await compile(format, 'fragment')
    const extended = await Promise.all([
      compile('rgba16float', 'hdrFragment'),
      device.createComputePipelineAsync({
        layout: 'auto', compute: { module, entryPoint: 'buildTable' },
      }),
    ]).then(([render, compute]) => ({ render, compute })).catch(() => null)
    signal?.throwIfAborted()
    const context = canvas.getContext('webgpu')
    if (!context) throw new Error('WebGPU canvas unavailable')
    return new WebGpuRenderer(context, device, format, standard, extended)
  } catch (error) {
    device.destroy()
    throw error
  }
}

class WebGpuRenderer {
  constructor(context, device, format, standard, extended) {
    this.backend = 'webgpu'
    this.context = context
    this.canvas = context.canvas
    this.device = device
    this.format = format
    this.standard = standard
    this.extended = extended
    this.maxWidth = Infinity
    this.options = new Int32Array(8)
    this.hlgBrightness = 'auto'
    this.hlgGain = 1
    this.hdrDisplay = globalThis.matchMedia?.('(dynamic-range: high)')
    this.onDisplayChange = () => {
      if (this.hlgBrightness === 'auto') this.redrawHlg()
    }
    this.hdrDisplay?.addEventListener('change', this.onDisplayChange)
    this.uniform = device.createBuffer({
      size: this.options.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    })
    this.textures = []
    device.lost.then(info => {
      this.error = new Error(info.message || 'WebGPU device lost')
    })
    device.onuncapturederror = event => { this.error = new Error(event.error.message) }
  }

  get useHlgHdr() {
    return this.hlgBrightness === 'auto' ? Boolean(this.hdrDisplay?.matches) : this.hlgBrightness === 'hdr'
  }

  redrawHlg() {
    if (this.hdrMode === 'HLG' && this.lastFrame && !this.error) this.render(this.lastFrame)
  }

  configure(mode) {
    const { context, device } = this
    this.hdrRequested = Boolean(mode)
    this.hdrMode = null
    if (mode && this.extended && context.getConfiguration) {
      try {
        context.configure({
          device, format: 'rgba16float', colorSpace: 'display-p3',
          toneMapping: { mode: 'extended' },
        })
        const config = context.getConfiguration()
        if (config?.toneMapping?.mode === 'extended' && config.colorSpace === 'display-p3') {
          this.hdrMode = mode
          this.pipeline = this.extended.render
          this.prepareTable()
          return
        }
      } catch {
        // Browsers may expose WebGPU without extended Display P3.
      }
    }
    context.configure({ device, format: this.format })
    this.pipeline = this.standard
  }

  prepareTable() {
    if (this.table) return
    const { device } = this
    this.table = device.createTexture({
      dimension: '3d', size: [65, 65, 65], format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    })
    this.tableView = this.table.createView()
    this.sampler = device.createSampler({ minFilter: 'linear', magFilter: 'linear' })
    this.tableGroup = device.createBindGroup({
      layout: this.extended.compute.getBindGroupLayout(0),
      entries: [
        { binding: 4, resource: { buffer: this.uniform } },
        { binding: 7, resource: this.tableView },
      ],
    })
  }

  allocate(frame, mode) {
    this.releaseTextures()
    this.sourceWidth = frame.width
    this.sourceHeight = frame.height
    this.configure(mode)
    const { device } = this
    const planes = [...frame.planes]
    this.packed = Boolean(frame.packed420)
    const planarFormat = frame.bitDepth === 8 ? 'r8uint' : 'r16uint'
    if (frame.bitDepth === 8) planes.push(planes[0])
    for (const plane of planes) {
      this.textures.push(device.createTexture({
        size: [plane.width, plane.height],
        format: this.packed ? 'rgba16uint' : planarFormat,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      }))
    }
    const [y, u = y, v = y, prev = y] = this.textures.map(texture => texture.createView())
    const group = (current, previous) => device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: current },
        { binding: 1, resource: u },
        { binding: 2, resource: v },
        { binding: 3, resource: previous },
        { binding: 4, resource: { buffer: this.uniform } },
        ...(this.hdrMode ? [
          { binding: 5, resource: this.tableView },
          { binding: 6, resource: this.sampler },
        ] : []),
      ],
    })
    this.groups = [group(y, prev)]
    if (y !== prev) this.groups.push(group(prev, y))
    this.index = 0
    this.mode = mode
    this.depth = frame.bitDepth
    this.lastFrame = null
  }

  setCanvasLimit(maxWidth) {
    if (this.maxWidth === maxWidth) return
    this.maxWidth = maxWidth
    if (this.lastFrame && !this.error) this.render(this.lastFrame, this.lastOptions)
  }

  render(frame, options = {}) {
    this.lastOptions = options
    const { deinterlace, field } = options
    if (this.error) throw this.error
    resizeVideoCanvas(this.canvas, frame, this.maxWidth)
    const mode = hdrSourceMode(frame)
    if (this.depth !== frame.bitDepth || this.mode !== mode || this.packed !== Boolean(frame.packed420)
        || this.sourceWidth !== frame.width || this.sourceHeight !== frame.height) {
      this.allocate(frame, mode)
    }
    const { device } = this
    if (frame !== this.lastFrame) {
      this.options[3] = this.lastFrame ? 1 : 0
      if (this.lastFrame && this.depth === 8) this.index = 1 - this.index
      for (const [i, plane] of frame.planes.entries()) {
        const texture = this.textures[i === 0 && this.index ? 3 : i]
        device.queue.writeTexture(
          { texture }, plane.buffer ?? plane.data,
          { bytesPerRow: plane.stride ?? plane.width * (this.depth === 8 ? 1 : 2) },
          [plane.width, plane.height],
        )
      }
      this.lastFrame = frame
    }
    this.options[0] = this.depth
    this.options[1] = this.hdrMode ? frame.colorSpace.transfer : 0
    this.options[2] = deinterlace ? (field === 1 ? 1 : 0) : -1
    this.options[4] = this.hdrMode === 'HLG' && this.useHlgHdr
      ? Math.round(Math.max(1, Math.min(3, this.hlgGain)) * 100)
      : 0
    this.options[5] = this.canvas.width
    this.options[6] = this.canvas.height
    this.options[7] = this.packed ? 1 : 0
    device.queue.writeBuffer(this.uniform, 0, this.options)
    const encoder = device.createCommandEncoder()
    if (this.hdrMode && (this.tableMode !== this.hdrMode || this.tableGain !== this.options[4])) {
      const compute = encoder.beginComputePass()
      compute.setPipeline(this.extended.compute)
      compute.setBindGroup(0, this.tableGroup)
      const groups = Math.ceil(this.table.width / 4)
      compute.dispatchWorkgroups(groups, groups, groups)
      compute.end()
      this.tableMode = this.hdrMode
      this.tableGain = this.options[4]
    }
    const pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: this.context.getCurrentTexture().createView(),
        loadOp: 'clear', storeOp: 'store',
      }],
    })
    pass.setPipeline(this.pipeline)
    pass.setBindGroup(0, this.groups[this.index])
    pass.draw(3)
    pass.end()
    device.queue.submit([encoder.finish()])
  }

  reset({ keepPicture = false } = {}) {
    this.lastFrame = null
    if (keepPicture) return
    this.releaseTextures()
    this.context.unconfigure()
    this.hdrMode = null
    this.hdrRequested = false
  }

  releaseTextures() {
    for (const texture of this.textures) texture.destroy()
    this.textures = []
    this.groups = []
    this.depth = null
  }

  dispose() {
    this.hdrDisplay?.removeEventListener('change', this.onDisplayChange)
    this.reset()
    this.table?.destroy()
    this.uniform.destroy()
    this.device.destroy()
  }
}
