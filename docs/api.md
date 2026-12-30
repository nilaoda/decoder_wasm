# 编解码接口与 MPEG-TS 解复用

[返回首页](../README.md)

示例中的导入路径以项目根目录为基准。仓库已包含预编译模块，运行演示和基础测试可直接使用。接入其他项目时，保留 `src/` 与 `dist/` 的相对位置，通过 HTTP 或 HTTPS 提供 JS 和 `.wasm.gz` 文件。浏览器用 `DecompressionStream` 解压，Node.js 使用内置的 `node:zlib`。

| 格式 | 支持能力 |
| --- | --- |
| AVS+ | FFmpeg `cavs`，支持 AVS1-P2 / P16 广播档次，输出 8-bit YUV420P |
| AVS2 | davs2-10bit，支持 SIMD、多线程和单线程回退，输出 YUV 平面与色彩元数据 |
| MPEG-2、H.264 | 8-bit YUV420P，提供隔行和场序标记 |
| AC-3、E-AC-3 | 从 TS 提取音频帧，解码为交错 float32 PCM |
| AAC、MPEG Audio | AAC ADTS、LOAS/LATM 和 MP1/2/3，输出交错 float32 PCM |
| AAC-LC 编码 | 将单声道或立体声平面 float32 PCM 编码为 ADTS |

## 统一解码接口

`src/decoder.js` 按需加载 `ac3`、`eac3`、`aac`、`aac-latm`、`mpeg-audio`、`mp1`、`mp2`、`mp3`、`mpeg2`、`h264`、`avs+` 或 `avs2`。每次输入一个完整的基本流（ES）访问单元，PTS 的单位是 90 kHz 时钟刻度。浏览器播放器的 Worker 也使用这个接口。

下例接收已拆帧的 AVS2 数据。`packets` 中每项包含 `data: Uint8Array` 和 `pts: number`。如果持有完整 TS 文件，可以直接使用演示播放器，或参考 [TS 解析器](../player/ts-utils.js) 提取视频帧。

```js
import { createDecoder } from './src/decoder.js'

export async function decodeAvs2(packets, render) {
  const decoder = await createDecoder('avs2', { threads: 4 })
  try {
    for await (const { data, pts } of packets) {
      for (const frame of decoder.decode(data, pts)) render(frame)
    }
    for (const frame of decoder.flush()) render(frame)
  } finally {
    decoder.close()
  }
}
```

- `decode()`、`flush()` 均返回帧数组。音频的 `pcm`、MPEG-2、H.264、AVS+ 的 `data` 和 AVS2 的 `planes` 可在下一次解码和关闭后继续使用。统一接口自动释放 AVS2 底层帧。
- 同一种编码需要多个实例时，使用 `await loadDecoder(codec, options)`，再调用返回对象的 `createDecoder()`。排空后新建实例处理下一段流。重复 `close()` 安全。
- `DecoderError` 提供 `codec`、`operation`、`code` 和原始异常 `cause`。AVS2 可指定 `singleThread: true`，缺少共享内存或跨源隔离时自动使用单线程模块。
- 下文的各编码专用接口适用于需要手动管理帧、使用零拷贝视图的场景。

网络播放、按 PID 选轨及独立音频转码见[播放器 SDK](sdk.md)。`aac` 接收完整 ADTS 帧，`aac-latm` 接收 LOAS 帧，`mpeg-audio` 依据首帧识别 Layer。用 `splitFrames(bytes, codec)` 切分裸流。

## AC-3 / E-AC-3

从 TS 分块流中选择一条音轨。省略 `pid` 时使用第一条输出完整音频帧的音轨。回调同步消费 PCM，异步使用时请先复制 `out.pcm.slice()`。

```js
import { TsAudioDemuxer } from './src/ts-demuxer.js'
import { createAc3Decoder } from './src/ac3-decoder.js'

export async function decodeAudio(tsChunks, onPcm, pid) {
  const demuxer = new TsAudioDemuxer()
  const decoder = await createAc3Decoder()

  function consume(frames) {
    for (const frame of frames) {
      pid ??= frame.pid
      if (frame.pid !== pid) continue
      const out = decoder.decode(frame.data, frame.pts ?? 0)
      if (out) onPcm(out)
    }
  }

  try {
    for await (const chunk of tsChunks) consume(demuxer.push(chunk))
    consume(demuxer.flush())
    const tail = decoder.flush()
    if (tail) onPcm(tail)
  } finally {
    decoder.close()
  }
}
```

解码器会自动识别所选音轨中的 AC-3 或 E-AC-3 帧。已有 ES 时可直接调用 `decoder.decode(esFrame)`，用 `splitFrames(bytes, 'ac3' | 'eac3')`（`src/audio-frames.js`）切分裸 ES。

## MPEG-2 视频

下例提取裸流中的画面。需要音画同步时，将解复用得到的 PTS 作为 `send()` 的第二个参数传入。

```js
import { createMpeg2Decoder } from './src/mpeg2-decoder.js'
import { splitMpeg2Frames } from './src/mpeg2-frames.js'

export async function decodeMpeg2(esBytes, onFrame) {
  const decoder = await createMpeg2Decoder()
  try {
    for (const unit of splitMpeg2Frames(esBytes)) {
      for (const frame of decoder.send(unit)) onFrame(frame)
    }
    for (const frame of decoder.flush()) onFrame(frame)
  } finally {
    decoder.close()
  }
}
```

- 仅支持 8-bit YUV420P（4:2:2/4:4:4 会返回错误）；当前封装只输出帧数据，不包含 MPEG-2 `repeat_first_field` 重复帧展开。
- 广播 TS 可能从 GOP 中间开始，缺少 sequence header（0xB3）的前导图片会被跳过，等到下一次 sequence header 再开始解码（与原生 FFmpeg 解码行为一致）。
- 解码输出帧附带 `interlaced`、`topFieldFirst`、`repeatPict` 字段（来自 FFmpeg `AVFrame` 标记），可用于 50 场渲染与去隔行。

## H.264 视频

- 原生 WASM 解码 FFmpeg `h264`（支持 Baseline/Main/High 等 8-bit YUV420P 流；单线程）。
- 入口：`loadH264Decoder()` / `createH264Decoder()`（`src/h264-decoder.js`）；`decoder.send(esAccessUnit, pts)` 可能因 B 帧重排返回空数组，`decoder.flush()` 排空；每帧返回 `{width, height, format: 'yuv420p', data, interlaced, topFieldFirst, repeatPict, pts}`。
- 1920×1080i 样片输出帧 `interlaced=true`、`topFieldFirst=true`，可直接用于 50 场去隔行。
- 在 TS 链路中由 `H264FrameSplitter`（`player/ts-utils.js`）按 Annex B NAL 与 `first_mb_in_slice` 划分访问单元，并把 PES PTS 绑定到对应的访问单元。
- 体积：wasm 解压后 702,226 B，gzip 271,108 B；构建脚本 `scripts/build-h264.sh`。
- 注意：H.264 受专利池授权约束，本项目只在 GPL-3.0 下提供源码/二进制实现，不包含任何 H.264 专利授权。

## AAC 编码器

示例编码一个 48 kHz 立体声静音块。实际使用时按左声道、右声道的顺序填入平面 PCM。每个不足 1024 个采样的输入块都会补零，因此只在流末尾提交短块。

```js
import { createAacEncoder } from './src/aac-encoder.js'

const encoder = await createAacEncoder({ sampleRate: 48000, channels: 2, bitrate: 192000 })
try {
  const planarPcm = new Float32Array(2 * encoder.frameSize)
  const adtsFrames = encoder.encode(planarPcm)
  adtsFrames.push(...encoder.flush())
  console.log('ADTS frames', adtsFrames.length)
} finally {
  encoder.close()
}
```

- `frameSize` 为 1024；输入 PCM 为平面 float32（channel-major），支持单声道/立体声；输出采样率与输入一致（需为标准 AAC 采样率），默认立体声 192 kbps。
- 当前使用 FFmpeg master（固定提交 `d65878e7`）的 `aac` 编码器，默认采用主线新的 NMR（Noise-to-mask ratio scalefactor trellis）编码算法。
- 编码器有 1 个 1024 采样帧的初始预填充（priming）+ 首帧编码器信息帧，demo 重封装路径按 `delayFrames = 1` 扣除延迟，使 AAC 帧 PTS 与源流对齐。
- AAC 编码器自身不包含 muxer/demuxer，ADTS 头由 C 封装生成；无需 WebCodecs。

## AVS+

下例提取裸流中的画面。需要音画同步时，将解复用得到的 PTS 作为 `send()` 的第二个参数传入。

```js
import { createAvsPlusDecoder } from './src/avs-plus-decoder.js'
import { splitAvsFrames } from './src/avs-frames.js'

export async function decodeAvsPlus(esBytes, onFrame) {
  const decoder = await createAvsPlusDecoder()
  try {
    for (const unit of splitAvsFrames(esBytes)) {
      for (const frame of decoder.send(unit)) onFrame(frame)
    }
    for (const frame of decoder.flush()) onFrame(frame)
  } finally {
    decoder.close()
  }
}
```

部分隔行广播流的两场之间有额外零字节。项目的 [cavs 补丁](../patches/ffmpeg-cavs-field-padding.patch) 仅在第二场起点识别填充，要求后续切片头的行号与预期一致。

AVS+ 模块内部为单线程；多路并发请为每路使用独立 Worker 并各自加载模块。输出帧附带 `interlaced`、`topFieldFirst`、`repeatPict`（来自解码器 `AVFrame` 的场信息，供 50 场渲染与自动去隔行使用）。

## AVS2

多线程底层接口适用于 Node.js 或支持跨源隔离的浏览器 Worker。`consume` 必须在返回前完成读取或复制平面。

```js
import { createAvs2Decoder } from './src/avs2-decoder.js'
import { splitAvs2Frames } from './src/avs2-frames.js'

export async function readAvs2Planes(esBytes, consume) {
  const decoder = await createAvs2Decoder({ threads: 4 })

  function drain(next) {
    for (let frame = next(); frame; frame = next()) {
      try {
        consume(frame)
      } finally {
        decoder.release()
      }
    }
  }

  try {
    for (const unit of splitAvs2Frames(esBytes)) {
      decoder.send(unit)
      drain(() => decoder.receive())
    }
    drain(() => decoder.flush())
  } finally {
    decoder.close()
  }
}
```

- `threads`：davs2 内部帧级/AEC 工作线程数，默认 4。
- `copyFrames: false`（底层接口默认）：零拷贝返回 WASM 共享内存平面视图（带真实 `stride`），需在 `release()` 前消费完；`copyFrames: true` 会把三个平面复制到独立 `Uint8Array`，可长期持有（约多 2 ms/帧）。
- 每次 `receive()`/`flush()` 返回一帧后必须先 `release()` 才能继续。
- **HDR 输出**：`Avs2Decoder` 每帧附带 `colorSpace: { colourDescription, primaries, transfer, matrix, fullRange }`。对 10-bit BT.2020 HLG/PQ 限幅片源，默认的 WebGPU 渲染器在 WGSL 中将 HLG 或 PQ 转为线性光，对接近 P3 色域边界的高饱和颜色进行保亮度压缩，再编码为扩展 Display P3。GPU 将转换结果缓存为 65³ 半精度三维查找表，在传递函数或亮度设置变化时重新生成，绘制时用三线性插值采样。输出使用 `rgba16float` 和 `extended` 画布。HLG 按 1000 nit 峰值、系统伽马 1.2 转换，浏览器报告高动态范围时保留原始 HLG 显示亮度。普通动态范围下，在 IPT 空间参考 BT.2390 压缩漫反射高光，320 到 1000 nit 之间逐渐过渡到原始 HDR 亮度。HLG 和 PQ 均以 203 nit 为参考白。WebGL2 回退路径尝试设置 WebGL 的 Rec.2100 色彩空间和扩展动态范围，支持 `drawingBufferToneMapping` 和较早的 `configureHighDynamicRange` 接口。成功后由浏览器和系统管理输出。实际高亮显示取决于设备和系统设置。
- **单线程回退版本**：`loadAvs2SingleDecoder()` / `createAvs2SingleDecoder()`（`src/avs2-single-decoder.js`，产物 `dist/avs2_single_decoder.{js,wasm.gz}`）接口与 `Avs2Decoder` 相同，`threads` 参数会被强制为 1，不依赖 SharedArrayBuffer，可在普通局域网 HTTP 下使用；demo 在缺少 `SharedArrayBuffer` 或没有跨源隔离时自动按需加载该版本，在线程数选择为 1 时也会使用该版本（便于在 localhost/HTTPS 下测试单线程路径）。构建脚本为 `scripts/build-avs2-single.sh`，使用单独源码副本（`DAVS2_SINGLE_SRC`）和 LTO 编译，不会改动原有多线程实现/产物。
- **AVS2 非参考帧过滤**：`Avs2Decoder` 和 `Avs2SingleDecoder` 都支持 `skipNonReferenceFrames`。默认 `false` 完整解码，`true` 跳过可丢弃的非参考帧重建，`'auto'` 仅在画面至少 600 万像素且帧率 ≥45 fps 时启用。解码器解析每个图像头并更新参考帧列表（RPS），按重排延迟和仍在解码的图像编号决定输出顺序。保留画面沿用原始 PTS，输出帧率取决于码流的参考结构。
- **浏览器注意**：AVS2 多线程模块依赖 SharedArrayBuffer（Emscripten pthreads），页面需开启跨源隔离（`Cross-Origin-Opener-Policy: same-origin` 与 `Cross-Origin-Embedder-Policy: require-corp` 或 `credentialless`），建议在专用 Web Worker 中运行；演示页和统一接口在浏览器缺少跨源隔离时会自动回退。直接调用 `createAvs2Decoder()` 固定使用多线程模块，单线程入口为 `createAvs2SingleDecoder()`。Node.js 可以直接加载这两种模块。

## MPEG-TS 解复用说明

`src/ts-demuxer.js` 可独立提取 AC-3 和 E-AC-3 音频。它按 PID 分开组帧，同时解码多条音轨时应为每条音轨创建独立的解码器。演示播放器还通过 `player/ts-utils.js` 解析视频轨道。

- 标准 188 字节 TS、PAT/PMT section 重组、PES 按 PID 重组；
- 跨 PES 的 AC-3/E-AC-3 帧切分与 PTS 递增；
- 支持 ATSC 0x81/0x87 与 DVB descriptors 0x6A/0x7A/0x05（`AC-3` / `EAC3` / `EC-3`）；
- 流起始时首个 PAT/PMT 之前的音频 PES 会被忽略。

## 已知限制

- `src/ts-demuxer.js` 只处理标准 188 字节 TS，不处理 192/204 字节包长；不处理连续计数器/丢包恢复与加密 TS；只提取 AC-3/E-AC-3 音频 ES。
- 流启动时首个 PAT/PMT 之前的音频 PES 会被丢弃；要求从文件字节 0 无损提取需预先扫描 PAT/PMT。
- `Ac3Decoder.decode()` 返回的 `pcm` 是 WASM 内存视图，在下一次 `decode` 或内存增长后失效；`AvsPlusDecoder` 的 `data` 已复制；`Avs2Decoder` 默认零拷贝，视图在 `release()` 或内存增长后失效，需要长期持有请设 `copyFrames: true`。
- AVS+ 只处理 8-bit YUV420P（AVS1-P16 8-bit），10-bit AVS+ 未验证；单实例单线程。
- MPEG-2 封装只处理 8-bit YUV420P（4:2:2/4:4:4 会返回错误）；输出不包含 `repeat_first_field` 重复帧展开（每个隔行帧固定输出 top/bottom 两场）；缺少 sequence header 的前导图片会被跳过；去隔行目前仅支持 8-bit YUV420P。
- H.264 解码目前仅支持 8-bit YUV420P（High 8-bit；10-bit/4:2:2/4:4:4 会返回错误），单线程，直接按 Annex B 访问单元喂给 FFmpeg `h264`；TS 侧假设视频 PES 基本按访问单元对齐，非规范流/多 slice 边界由 `H264FrameSplitter` 按 `first_mb_in_slice` 处理；H.264 专利授权不在本项目许可范围内。
- AC-3/E-AC-3 的 mpegts.js 重封装路径使用内置 WASM AAC-LC 编码器（FFmpeg master NMR，初始 1 帧预填充延迟已按 PTS 扣除），无需 WebCodecs；输出统一下混为立体声 AAC 192 kbps（采样率跟随源音频，常见为 48 kHz），不保留 5.1 多声道；仅当 AAC 编码器模块无法加载时回退到 WebAudio 混合播放。AAC 本身涉及专利授权，本项目的 AAC 编码器来自 FFmpeg master（LGPL-2.1-or-later），分发前需自行评估 AAC 专利许可；FFmpeg master 源码与历史基准见[构建说明](build.md)和[性能数据](performance.md)。
- 时长由首尾 PCR 估算（无 PCR 时回退首尾视频 PES PTS）；seek 按文件字节比例估算目标位置并向前扫描视频关键帧（最长回扫窗口 256 MB），对 VBR 文件或关键帧间隔很大的文件，seek 落点可能与请求时间略有偏差；未找到关键帧时从估算字节位置直接重启。
- WebGPU 无法确认扩展 Display P3 配置或 WebGL2 无法启用 Rec.2100 HDR 时，使用普通 10-bit 转换，在覆盖层提示“SDR 画布”。项目不解析 HDR10+/动态元数据，仅使用序列级色彩描述（BT.2020/HLG/PQ）。H.265/HEVC 走 mpegts.js + MSE 时 HDR 由浏览器/系统原生处理（依赖源流中的 SPS VUI 编码信息以及浏览器/硬件 HEVC 10-bit 支持），不使用 Canvas HDR。
- AVS2 多线程版本依赖 Emscripten pthreads/SharedArrayBuffer（浏览器需 HTTPS/localhost 且跨源隔离）；4K10-bit 堆内存约 290–602 MB，低内存设备建议使用 2–4 线程。无跨源隔离时自动使用 `avs2_single_decoder` 单线程版本（不依赖 SAB，堆内存约 288 MB）。Demo 在单线程回退/线程=1 的自动模式对 4K ≥45 fps 流自动启用非参考帧过滤，典型 4K50 素材约输出 25–26 fps；1080p、4K25 等流保持完整帧率；多线程默认完整解码，可手动选择跳帧。若直接调用单线程 API 关闭该选项，则完整解码 4K50 约 35 fps 会掉帧，1080p/4K25 可实时。`src/avs2-frames.js` 只做裸 ES 的访问单元切分，不含 AVS2 的 TS 视频解复用。
- 浏览器端加载 `.wasm.gz` 依赖 `DecompressionStream`（现代浏览器均支持）；若需兼容旧浏览器，可在构建时保留未压缩 `.wasm` 并自行配置 `instantiateWasm`/`instantiateStreaming`。
- Git 仓库通过 `npm run setup` 获取 FFmpeg 和 davs2 源码。`npm run release` 生成的压缩包含有对应源码。媒体样片由使用者提供。
