# 项目结构与实现说明

[返回首页](../README.md)

## 目录结构

```
docs/                 接口、播放器、构建、测试与性能文档
src/
  decoder.js           统一解码入口与帧生命周期管理
  ac3_wasm.c           共享音频解码 C 封装（输入 ES 帧，输出交错 float32 PCM）
  ac3-decoder.js       AC-3/E-AC-3 JS API（Web / Worker / Node）
  wasm-loader.js       .wasm.gz 加载与解压（浏览器 DecompressionStream / Node zlib）
  audio-decoder.js     音频 PCM 输出与解码器管理
  audio-frames.js      AC-3、E-AC-3、AAC 和 MPEG Audio 帧切分
  aac_encoder_wasm.c   AAC 编码器 C 封装（输入平面 float32 PCM，输出 ADTS 帧）
  aac-encoder.js       AAC 编码器 JS API（Web / Worker / Node）
  mpeg2_wasm.c         MPEG-2 C 封装（输入 ES 帧，输出 YUV420P）
  mpeg2-decoder.js     MPEG-2 JS API（Web / Worker / Node）
  mpeg2-frames.js      MPEG-2 ES 访问单元切分（图片/序列头/slice start code）
  h264_wasm.c          H.264 C 封装（输入 Annex B 访问单元，输出 YUV420P）
  h264-decoder.js      H.264 JS API（Web / Worker / Node）
  ts-demuxer.js        MPEG-TS → 音频 ES 解复用
  avs_plus_wasm.c      AVS+ C 封装（输入 ES 帧，输出 YUV420P）
  avs-plus-decoder.js  AVS+ JS API
  avs-frames.js        AVS+ ES 访问单元切分
  avs2_wasm.cpp        AVS2 C 封装（暴露 YUV 平面指针与色彩元数据）
  avs2-decoder.js      AVS2 JS API（多线程、可零拷贝）
  avs2-single-decoder.js AVS2 单线程 JS API（无 pthread/SAB 依赖）
  avs2-reference-filter.js AVS2 序列头/图像头解析与非参考 B 帧过滤
  avs2-frames.js       AVS2 ES 访问单元切分
  avs2-refresh.js      Emscripten JS library：刷新 pthread 共享内存视图
dist/                  预构建的 *.js / *.wasm.gz
coi-sw.js              Service Worker：跨源隔离、离线资源与版本更新
player/
  index.js / index.d.ts 浏览器 SDK 入口和类型声明
  source.js             HTTP、Range、Blob 和顺序流输入
  live-source.js        可重连 HTTP(S) 直播源、探测复用、退避与 URL 脱敏
  live-buffer.js        直播队列与时间轴恢复
  audio-remuxer.js      独立 TS 音频转码器
  playback-audio.js     Web Audio 上下文与媒体播放会话管理
  ts-utils.js           TS 节目探测、流式 ES 提取（H.264/AVS+/AVS2/MPEG-2、AC-3/E-AC-3/AAC/MPEG Audio）
  decoder-worker.js     浏览器 Worker 中的 WASM 解码与基准 RPC 后端
  decoder-client.js     主线程 RPC 客户端
  wasm-player.js        WASM 播放引擎（WebAudio 时钟 + 视频队列，支持仅音频）
  remux-loader.js       mpegts.js 音频转码重封装 loader（AC-3/E-AC-3 → AAC，流式重写 TS）
  live-loader.js        mpegts.js 连续流 loader（直通 / 实时转 AAC 重封装、缓冲背压与历史重放）
  ts-seek.js            TS 首尾 PCR 时长计算与视频关键帧定位（seek 用）
  yuv-renderer.js       渲染后端选择与 WebGL2 回退
  webgpu-renderer.js    WebGPU YUV420P 8/10-bit 渲染、去隔行与 HLG/PQ 转换
demo/
  index.html            拖放 TS 文件 / 网络直播 + 纯解码性能测试演示页
  coi-serviceworker.js  注册 Service Worker，处理安装、离线状态和更新提示
  manifest.webmanifest  应用名称、图标、启动地址与独立窗口配置
  demo.js               播放控制、轨道选择与直播会话管理
  demo-ui.js / demo.css 界面渲染、文件选择与样式
  appearance.js         主题与拖放区波形
  controls.js           播放控件、音量及键盘快捷键
  monitor.js            媒体信息、实时性能与线程对比
  live-dialog.js        网络地址弹窗、点播与直播模式选择及错误说明
  fullscreen.js         全屏交互与控件自动隐藏
  hybrid-audio-player.js  mpegts.js 视频 + WASM AC-3/E-AC-3 混合播放回退引擎
  mpegts-file-loader.js mpegts.js 的本地 File 分片 customLoader
  benchmark.js          页面基准测试（提取 ES + Worker 内纯解码计时）
  vendor/mpegts.js      带补丁的 mpegts.js 1.8.2（Apache-2.0）
  vendor/README.md      内置第三方文件说明
scripts/
  release.sh            打包编译产物和对应源码
  setup-dependencies.sh 拉取固定版本源码并应用补丁
  compress-wasm.mjs     构建后把 wasm gzip 为 .wasm.gz
  wasm-artifact.mjs     基准脚本读取 wasm 原始/压缩体积
  benchmark-avs2-single.mjs AVS2 单线程基准脚本
  build-*.sh            各模块构建脚本（含 AVS2 单线程变体）
  prepare-fixtures.sh   从用户提供的样片抽取测试用 ES/PCM/YUV
  serve-demo.mjs        带 COOP/COEP 头的本地演示服务器
  live-proxy.mjs        可选本地 CORS 代理（支持直播及单个字节范围请求）
  benchmark*.mjs        基准脚本
  decode-worker.mjs     Worker 基准子脚本
test/                  Node 内置测试
patches/
  ffmpeg-cavs-field-padding.patch  AVS+ 第二场切片前的零填充兼容
  davs2-single.patch    单线程参考帧管理与非阻塞输出
  davs2-wasm.patch      davs2 的 WASM 移植、NEON dispatch 修复与内存/输出优化
  davs2-dpb.patch       DPB 分配失败时回收已初始化的帧并向调用方报告错误
.github/workflows/pages.yml  构建并部署 demo 到 GitHub Pages
LICENSES/               第三方许可文本（LGPL-2.1 / GPL-2.0 / GPL-3.0 / Emscripten MIT+UIUC）
```

## 关键实现说明

### AVS+ 与 AVS2 SIMD

- AVS+ 基于 FFmpeg 主线 `libavcodec/cavsdec.c`（AVS1-P2/P16 Broadcasting profile 支持），通过现有 `src/avs_plus_wasm.c` 封装并编译为单线程 WASM。
- AVS2 直接复用 FFmpegSharedLibraries `patches/davs2-10bit/aarch64/0002..0009` 的 10-bit NEON intrinsics（copy/add/avg、8/4-tap MC、ext MC、luma/chroma deblock、intra DC/plane/hor/ver/bilinear），通过 Emscripten 自带的 SIMDe `arm_neon.h` 编译到 WASM SIMD128（`-msimd128`）。
- 修正 `aarch64/0008` 中 NEON intra dispatch 被放在 `#if HAVE_MMX` 内、非 x86 构建不生效的问题；该修复包含在 `patches/davs2-wasm.patch` 中。
- x86 SSE4/AVX2 路径也试验过（经 Emscripten compat 头编译，单线程约 34.6 fps，输出 MD5 一致），但 256-bit AVX2 在 128-bit WASM SIMD 上没有更快且需要较多汇编补齐，最终采用 NEON-SIMDe 路径。
- 多线程：davs2 以 pthreads 编译，Emscripten 启用 `-pthread -sPTHREAD_POOL_SIZE=8`；`src/avs2-refresh.js` 解决共享内存增长后主线程 `HEAPU8` 视图过期问题。

### AVS2 内存与输出优化

- DPB 从 `num_decoders + reorder_delay + 24` 收紧为 `num_decoders + reorder_delay + AVS2_MAX_REFS(4)`，并去掉 `create_dpb` 额外预留的一整帧空间（约降低 70–80% 堆内存）。
- ES unit 缓冲池从 `64 + threads` 个 × 4 MB（约 270 MB）改为 `8 + threads` 个 × 512 KB，按单元实际大小以 64 KB 粒度增长；遇到新单元起始码时先结束旧单元，再对实际接收数据的缓冲做容量检查与扩容，避免小缓冲池下大帧单元越界。
- 输出 `davs2_outpic_t` 不再预分配整帧像素缓冲（10-bit 输出走零拷贝平面，仅 8-bit 转换按需分配）；AVS-S 背景参考帧仅在 `enable_background_picture` 时分配。
- `davs2_decoder_recv_frame` 只要输出顺序就绪就立即返回（4 线程首帧从发送第 9 帧提前到第 7 帧），未就绪时非阻塞快速返回。
- JS 封装默认 `copyFrames: false` 零拷贝返回带 stride 的平面视图（相比逐行复制，4 线程 130 帧基准从 68 fps 提升到 80 fps）；需要脱离 WASM 生命周期保存时再设 `copyFrames: true`。

WebGPU 播放 10-bit AVS2 4:2:0 时，Worker 使用 WASM SIMD 将每个 2×2 亮度块和对应的 U、V 打包为一个 `rgba16uint` 纹素。四个通道各用低 10 位保存亮度，R/G 和 B/A 的高位分别按 6+4 位保存 U、V。每帧通过单个可转移缓冲区上传，3840×2160 时为 16,588,800 字节。打包按行分段复用 512 KiB 暂存区，保留原始分辨率和精度。平面格式不匹配、宽度非 8 的倍数或暂存区不可用时走三平面路径。底层解码 API 仍返回独立的 Y、U、V 平面。

### AAC 编码器（FFmpeg master NMR）

- FFmpeg master（2026-12-28 快照，提交 `d65878e7`）重写了原生 AAC 编码器的核心搜索/心理声学/带宽控制和码率控制，并默认使用新的 `aac_coder=nmr`（Noise-to-mask ratio scalefactor trellis）。
- 仅编译 `aac` 编码器与 libavutil，不启用 FFmpeg 的 muxer/demuxer/filter；ADTS 头在 `src/aac_encoder_wasm.c` 中生成，重封装路径统一输出立体声 AAC-LC 192 kbps。
- 编码器有 1 个 1024 采样帧初始延迟/预填充；`AacTranscoder` 以 `delayFrames = 1` 调整 PTS，避免重封装后音频相对视频偏移。

### AVS2 单线程与多 Worker 并行研究

- 单线程无 pthread 版使用 NEON-SIMDe SIMD；相比关闭 SIMD 的标量版（4K50 约 26 fps），SIMD 提升到约 35 fps。开启 LTO 对速度基本无影响（约 34.6–35.7 fps），但 gzip 体积从约 114.5 KB 降到 106.3 KB，因此单线程模块使用 LTO 构建；`-mrelaxed-simd` 未见额外收益。
- **非参考帧过滤（最终回退方案）**：样片中 4K50 每 4 帧为 F、参考 B、非参考 B、非参考 B；解析序列头 RPS 和图像头 `refered_by_others` 位后，仅解码参考帧（I/F/参考 B）即可得到每 2 个显示帧保留 1 个的均匀 25 fps 输出，且参考帧 MD5 与完整解码完全一致。252 帧样片原始解码 7.38 s（34.1 fps），仅参考帧解码 4.76 s（输入等效 53.0 fps），在 288 MB 堆内存下即可单线程实时输出 25 fps，无需 GOP 缓冲；代价是 4K50 降到 25 fps。
- 测试样片的序列头（0xB0）每 50 帧（约 1 秒）出现一次，每个 GOP 以序列头+帧内图像开始。验证了用全新的单线程解码器逐个 GOP 独立解码，输出与完整顺序解码逐帧 MD5 完全一致（GOP 之间无跨 GOP 参考）。
- 使用独立单线程 WASM 实例的 worker 池按 GOP 并行（Node `worker_threads` 实测，252 帧/5 个完整 GOP）：1 worker 34.2 fps，2 workers 55.6 fps，3 workers 79.9 fps，4 workers 72.4 fps（任务数/负载不均）。聚合吞吐可超过 50 fps，但 GOP 并行播放需要预缓冲解码帧（理论最小约 16 帧 ≈ 400 MB + 两个单线程实例各约 288 MB，总约 1 GB；整 GOP 约 1.25 GB），因此不接入播放器；适合离线/批量解码。

### 网络直播与重连

- `player/live-source.js` 的 `openLiveTsSource` 每次连接只创建一个 `openTsSource`：同一个 HTTP 请求先完成 PAT/PMT 探测，探测阶段读到的字节保存在 `pending` 中并在 `chunks()` 开头重放，随后继续读取同一响应。每条连接有独立的 `AbortController`，读取下一块时以 `stallTimeout` 竞争超时，超时或连接结束后关闭该连接并按 `minDelay / factor / maxDelay` 的指数退避重开；连接持续超过 3 秒后重置退避计数。重连时重新探测并比较音视频轨道签名，变化时抛出 `LIVE_TRACKS_CHANGED`。
- WASM 路径由 `WasmPlayer` 订阅源的 `reconnect` 事件：调用 `TsStreamParser.reset()` 清空 PES/ES 拆帧与连续性计数器，再由 `LiveBuffer.discontinuity()` 清空待解码队列、显示队列和音频调度，等待关键帧并重建时间轴。直播初始化时 `LiveBuffer.waitForKey` 默认开启，因此从非关键帧位置接入也不会吐出损坏画面。重连后解码 Worker 在代际变化时重置。
- MSE 路径使用 `player/live-loader.js` 的 `createLiveTsLoader` / `createLiveRemuxAudioLoader`。Loader 也维护带偏移的输出历史（上限 4 MiB）和可暂停的读取门：mpegts.js 在 MSE `SourceBuffer` 满时暂停并重新 `open(range)`，Loader 从历史重放所需字节，并以 `getBufferedAhead()` 在约 3 秒超前时暂停拉取源数据。重封装 Loader 直接复用 `createAudioRemuxer` 的输出回调，将其写入同一历史缓冲。传给 mpegts.js 的数据必须是独立 `ArrayBuffer`（不能是共享缓冲的视图）。
- 演示页对 MSE 直播关闭源内置重连（`setReconnect(false)`）：连接结束或网络错误会作为 `liveCode` 抛给播放器，页面停止旧播放器并显示「重连中」，按 500 ms 起、最高 5 秒的退避重新连接、探测并创建全新的 mpegts.js 实例，避免跨断流时间戳跳变污染 MSE 时间轴。播放中若仍有数据到达但 `currentTime` 约 6 秒未推进，看门狗也会触发同样的重建流程。停止按钮会立即清除重连定时器并关闭源与播放器。
- URL 显示与错误信息统一使用 `redactUrl()` 遮蔽查询参数值和片段；代理脚本独立实现相同规则并限制目标为私网/回环地址。

### FFmpeg 裁剪范围

各 FFmpeg 模块按编码格式独立构建。构建脚本用 `--disable-everything` 关闭默认组件，再启用目标编解码器和必要依赖。TS 解析和 ES 拆帧由 JavaScript 实现。

## 许可与来源

本项目采用 **GNU General Public License v3.0（GPL-3.0-only）**，完整许可见根目录 `LICENSE`。第三方组件按各自许可分发，详见 `THIRD_PARTY_NOTICES.md` 与 `LICENSES/`：

- **AC-3 / E-AC-3**：来自 FFmpeg 9.0.2 的 `eac3` 解码器，LGPL-2.1-or-later（本构建未启用 GPL 组件）。见 `LICENSES/COPYING.LGPLv2.1`、`THIRD_PARTY_NOTICES.md`。
- **AVS+**：来自 FFmpeg master（固定提交 `d65878e7c9faa64797dcbed7d0a9ba478ac559fe`）的 `cavs` 解码器（AVS1-P2/P16 JiZhun/Broadcasting profile），LGPL-2.1-or-later（本构建未启用 GPL 组件）。见 `LICENSES/COPYING.LGPLv2.1`、`THIRD_PARTY_NOTICES.md`。
- **MPEG-2**：来自 FFmpeg 9.0.2 的 `mpeg2video` 解码器，LGPL-2.1-or-later（本构建未启用 GPL 组件）。见 `LICENSES/COPYING.LGPLv2.1`、`THIRD_PARTY_NOTICES.md`。
- **AVS2**：来自 `xatabhk/davs2-10bit`（提交 `21d64c8f`，GPL 系许可）及 FFmpegSharedLibraries 的 `patches/davs2-10bit`（AArch64 NEON 补丁系列声明为 GPL-3.0），因此 AVS2 模块整体按 GPL-3.0 合规使用/分发；见 `LICENSES/` 与 `THIRD_PARTY_NOTICES.md`。
- **AAC 编码器**：来自 FFmpeg master（固定提交 `d65878e7c9faa64797dcbed7d0a9ba478ac559fe`）的 `aac` 编码器（AAC-LC），LGPL-2.1-or-later（本构建未启用 GPL 组件）；AAC 编码涉及专利池授权，分发前需自行评估。见 `LICENSES/COPYING.LGPLv2.1`、`THIRD_PARTY_NOTICES.md`。
- **mpegts.js 1.8.2**（仅演示页使用）：Apache-2.0，见 `demo/vendor/LICENSE-mpegts.txt`、`demo/vendor/README.md`、`THIRD_PARTY_NOTICES.md`。
- **Emscripten runtime / SIMDe**：Emscripten 运行时与 JS 胶水为 MIT 或 UIUC 许可，AVS2 使用的 SIMDe 兼容头为 MIT，见 `LICENSES/COPYING.Emscripten.txt`、`LICENSES/COPYING.SIMDe.txt`、`THIRD_PARTY_NOTICES.md`。
- TS demux、ES 切分器、JS 封装、演示页与构建/基准脚本为本项目实现。
