# Decoder WASM 浏览器 SDK

将精简包解压到应用的 `public/` 下，保留 `decoder-wasm/index.js`、`player/`、`src/` 和 `dist/` 的相对位置。仓库开发环境可直接从 `./player/index.js` 导入。宿主提供播放器控件、鉴权、重连策略和 MSE 引擎，SDK 按需加载编解码器。

## 通过 npm 安装 GitHub Release

直接安装指定版本的 SDK 精简包：

```bash
npm install https://github.com/nilaoda/decoder_wasm/releases/download/v0.3.2/decoder-wasm-sdk-0.3.2.tar.gz
```

安装后可使用 `import { createPlayer } from 'decoder-wasm'`。网页项目使用打包工具时，需确保 Worker 和 WASM 文件能按原相对路径加载。也可以将 `node_modules/decoder-wasm/` 整个目录复制到 `public/decoder-wasm/`，按下方示例从静态目录导入。

## 直播和录像

```js
import { createPlayer } from '/decoder-wasm/index.js'

const player = await createPlayer({
  canvas: document.querySelector('canvas'),
  threads: 'auto',
  deinterlace: 'auto',
  onMediaInfo: console.log,
  onStats: console.log,
  onWarning: console.warn,
  onError: console.error,
})

async function start(url, live) {
  const { tracks } = await player.open(url, { live })
  console.table(tracks)
  await player.play()
}
```

在用户点击时调用 `start(url, true)` 播放连续 HTTP MPEG-TS，或调用 `start(url, false)` 播放录像。输入还可以是本地 File、Blob、ReadableStream 或带有 `size` 和异步 `readRange(start, end, signal)` 方法的对象。字节范围包含起点，不含终点。传入 URL 时可通过 `headers` 添加请求头。跨域录像服务需要支持 HTTP 206 和 CORS，并向脚本公开 `Content-Range`。普通 HTTP 直播可以没有 Content-Length。`live: true` 且输入为 HTTP(S) URL 时默认启用直播重连，可用 `reconnect` 调整或关闭，并通过 `onLiveStatus` 接收连接状态；需要自行控制连接时可直接使用下方的 `openLiveTsSource`。

- 创建时传入 `canvasLimit: 1280`，或随容器大小变化调用 `player.setCanvasLimit(1280)`，可将画布等比限制在 1280×720 以内。参数为正整数，表示 16:9 边界的像素宽度，传入 `Infinity` 恢复源分辨率。画布只缩小，解码尺寸不变。设置在打开视频前、播放中和暂停时均有效，切换源后沿用。省略设置时沿用渲染器默认值（WebGL2 宽度上限 1920，WebGPU 使用源分辨率）。
- iOS Safari 通过局域网 HTTP 访问时可能限制 JIT，单线程 WASM 解码也会受到影响。建议通过 HTTPS 打开宿主页面。[实测与排查](https://github.com/nilaoda/decoder_wasm/blob/v0.3.2/docs/player.md#ios-safari-软解性能)
- `smoothing: 'standard'`（默认）按刷新节奏选帧，`'off'` 直接使用 Web Audio 时钟。播放中调用 `player.setSmoothing(mode)` 切换，`onStats` 的 `smoothing` 返回当前设置。两种模式均按原速播放源帧。
- WASM 视频默认使用 `renderBackend: 'webgpu'`。初始化失败时回退到 WebGL2，触发 `onWarning` 的 `webgpu-fallback`。可在创建播放器时指定 `renderBackend: 'webgl2'`。浏览器会锁定画布上下文类型，切换后端时请传入新的 canvas。
- `onStats` 的 `renderBackend` 表示实际后端，纯音频时为 `null`。`hdrRequested` 表示识别到符合条件的 HDR 片源，`hdrMode` 为画布启用的 `'HLG'`、`'PQ'` 或 `null`。屏幕实际亮度取决于设备与系统设置。
- AVS2 默认使用 `threads: 'auto'`。浏览器报告 1、2–4、5–7、8–11、12 个及以上逻辑处理器时，分别选用 1、2、4、6、8 线程。可传入 1–8 手动指定。缺少跨源隔离或共享内存时回退到单线程。
- AVS2 多线程播放在首次出画前若无法分配解码帧缓冲区，超过 2 线程时自动降到 2 线程重试一次。成功后 `onWarning` 返回 `avs2-memory-fallback` 和实际线程数 `threads`。若仍无法分配，`onError` 的错误码为 `AVS2_DPB_ALLOC_FAILED`。
- `onStats` 的 `decodeFps` 为最近约 2 秒内 `decodedFrames` 的增量除以实际经过的秒数，统计进入播放队列的帧。纯音频和采样不足时返回 `null`。暂停恢复和时间戳中断后重新采样。
- `onStats` 的 `frameCopyMs` 表示 AVS2 使用缓冲池时每帧平均画面整理耗时（含 WebGPU 的纹理打包），`renderSubmitMs` 表示每次纹理上传和绘制提交的平均耗时，单位均为毫秒，无相应数据时为 `null`。GPU 异步执行时间另计。
- 支持 Audio Session API 且宿主使用 `auto` 时，播放器为有音轨的 Web Audio 播放请求 `playback`，最后一个实例停止或结束时恢复 `auto`。宿主显式设置的其他会话类型优先。
- `player.pause()` 暂停，`await player.play()` 继续。音量范围为 0 到 1，静音使用 `setMuted(true)`。
- 录像支持 `await player.seek(seconds)` 和 `await player.seekBytes(offset)`。时间定位根据时长估算字节位置并扫描关键帧，变码率录像可能存在偏差。字节跳转从关键帧开始。无法从 PCR 或 PTS 确定时长时，`seek(seconds)` 抛出 `UnknownDurationError`，其 `code` 为 `DURATION_UNKNOWN`。宿主有外部时长时，可按 `Math.floor(seconds / duration * fileSize)` 计算偏移并调用 `seekBytes(offset)`。网络和 Range 错误会单独抛出。跳转时保留上一帧，暂停时可预览。
- 播放时若 AC-3 / E-AC-3 解码器报告无效音频帧，播放器跳过该帧并按后续时间戳继续播放。每段连续错误首次触发 `onWarning`，其 `code` 为 `audio-frame-skipped`。
- 再次调用 `open()` 切换源。调用 `stop()` 关闭当前数据源和 Worker，调用 `destroy()` 额外释放渲染器。组件卸载时调用 `destroy()`，也可以传入 `signal` 取消。顺序流耗尽或关闭后，重新连接需要传入新流。
- 直播参数 `liveConfig` 中的 `targetLatency` 为初始预缓冲秒数，默认 0.35；`maxBufferDuration` 默认为 5 秒，`maxBufferBytes` 默认为 32 MiB，约束待解码的压缩帧队列。解码器堆、图像纹理和浏览器网络缓冲另计。过载或时间戳跳变时重置时间轴并等待关键帧。默认暂停期间继续读取，恢复时追赶直播。设置 `catchUpOnResume: false` 可暂停读取，上游连接是否保持取决于服务器。直播从非关键帧位置开始时也会先等待关键帧再输出画面。
- 支持 188 字节明文 TS。WASM 视频支持 H.264、MPEG-2、AVS+、AVS2。音频支持 AC-3、E-AC-3、AAC（含 HE-AAC、HE-AAC v2，支持 ADTS 或 LOAS/LATM）、MPEG Audio（Layer I、II、III）。不支持的音轨会触发 `onWarning`，仍可播放受支持的视频。HEVC 可通过下方的转码接口交由宿主 MSE 播放。

## 单连接探测与选轨

```js
import { openTsSource, createWasmPlayer } from '/decoder-wasm/index.js'

async function openChannel(url, canvas, signal) {
  const source = await openTsSource(url, { live: true, signal })
  const { video, audio } = await source.probe()
  const track = video[0]
  const sound = audio.find(t => t.programNumber === track.programNumber)
  return createWasmPlayer({
    canvas, source, signal,
    videoPid: track.pid,
    audioPid: sound?.pid ?? null,
  })
}
```

`createPlayer` 和 `createWasmPlayer` 使用同一个 WASM 播放引擎。取得实例后调用 `await player.play()`。顺序流探测会保留已读数据，后续通过同一个 source 播放。默认最多探测 16 MiB，支持 `maxProbeBytes`。也可以自行调用 `createTsProbe().push(chunk)`，用该实例的 `getTracks()` 读取 PAT/PMT 轨道。分辨率、位深、场标记等由播放器在解码后通过 `onMediaInfo` 补充。

已有网络读取循环时，创建播放器只传 `canvas`、`videoTrack`、`audioTrack`、`live` 等配置，逐块 `await player.push(chunk)`。流结束时 `await player.flush()` 标记输入结束，剩余画面播放完成后收到 `ended`。断流后可调用 `await player.reset()` 再输入新的 TS 数据。输入块大小可变，下一次写入前需等待上次写入完成。

## 直播源与重连

HTTP(S) 连续 MPEG-TS 直播使用 `openLiveTsSource(url, options)`。首次连接在同一个请求内完成 PAT/PMT 探测并保留已读字节；`probe()` 返回轨道信息，`chunks()` 先重放探针字节再继续读取原连接，因此探测与播放只建立一次 HTTP 请求。默认在断流、连接结束或超过 `stallTimeout` 无数据时按退避重连（默认 `minDelay: 500`、`maxDelay: 5000`、`factor: 2`、`stallTimeout: 8000`、`probeTimeout: 12000` 毫秒）。每次重连都会重新探测 PAT/PMT 并校验节目与音视频轨道；轨道发生变化时抛出 `LIVE_TRACKS_CHANGED`（携带 `info`），由宿主决定是否重建播放器。

```js
import { openLiveTsSource } from '/decoder-wasm/index.js'

const source = await openLiveTsSource('http://192.168.1.100:4022/rtp/239.1.1.1:1234?token=...', {
  onStatus: event => console.log(event.status, event.attempt),
})
const { video, audio } = await source.probe()
// 将 source 传给 createWasmPlayer({ source, videoTrack, audioTrack, live: true })，
// 或传给下文的连续流 mpegts.js Loader。
```

- `status` 为 `idle`、`connecting`、`probing`、`buffering` 或 `reconnecting`；`onStatus` 回调持续收到状态。`subscribe(listener)` 还能收到连接恢复事件（`type: 'reconnect'`，附带 `info`），WASM 播放器据此在重连时重置解析器和直播缓冲并等待关键帧。`close()` 会立即中止连接、探测和重连等待。
- `setReconnect(false)` 可在 `chunks()` 开始前关闭内置重连，适合由 MSE 宿主自行重建会话。`bytesReceived` 统计已交给消费者的字节数，可用于计算网络码率。`redactedUrl` 和 `redactUrl()` 隐藏查询参数值和片段，适合界面显示和日志。`headers`、`signal`、`maxProbeBytes`、`stallTimeout`、`probeTimeout` 可传入选项。
- 失败时抛出 `LiveSourceError`，`code` 为 `INVALID_URL`、`CONNECTION_FAILED`、`HTTP_ERROR`（含 `status`）、`PROBE_TIMEOUT`、`PROBE_FAILED`、`STALL_TIMEOUT`、`STREAM_ENDED` 或 `LIVE_TRACKS_CHANGED`（含 `info`）。底层顺序源使用 `TsSourceError` 报告 HTTP/连接错误。HTTP 4xx（除 408、429）不会无限重连。
- 浏览器从 HTTPS 页面访问 HTTP/局域网流的混合内容、CORS、本地网络权限限制及可选本地代理见[播放器文档](player.md#网络直播与浏览器限制)。

### 连续流 mpegts.js Loader

`createLiveTsLoader(mpegts, { source, getBufferedAhead, maxBufferedSeconds })` 将连续 TS 字节直接交给 mpegts.js。多轨直播可额外传入探测所得的 `videoTrack` 和 `audioTrack` 仅转发所选轨道，单独传 `videoTrack` 则静音。`createLiveRemuxAudioLoader(mpegts, { source, videoTrack, audioTrack, onLoading, wasmBaseUrl })` 复用 `createAudioRemuxer` 把 AC-3 / E-AC-3 实时转为 AAC-LC 后与原始视频重封装（输出新 PAT/PMT）。两者保持跨重连的字节偏移单调，在 mpegts.js 因 MSE 缓冲满暂停读取后从有限历史（4 MiB）重放，并可通过 `getBufferedAhead()` 在缓冲区超限时暂停读取。Loader 销毁时关闭传入的 source。建议在 MSE 直播重连时由宿主重新调用 `openLiveTsSource` 并重建 mpegts.js 播放器，以获得完整的时间轴和关键帧恢复；示例见[播放器文档](player.md#网络直播)。

## 独立音频转码

```js
import { openTsSource, createAudioRemuxer } from '/decoder-wasm/index.js'

async function remux(url, write, signal) {
  const source = await openTsSource(url, { live: true, signal })
  let mux
  try {
    const { video, audio } = await source.probe()
    const videoTrack = video[0]
    const audioTrack = audio.find(t => t.programNumber === videoTrack.programNumber
      && ['ac3', 'eac3'].includes(t.codec))
    mux = await createAudioRemuxer({
      videoTrack, audioTrack, signal, bitrate: 192000, onData: write,
    })
    for await (const chunk of source.chunks()) await mux.push(chunk)
    await mux.flush()
  } finally {
    mux?.destroy()
    source.close()
  }
}
```

`write` 接收重封装后的 TS 字节，可返回 Promise 施加背压。输出包含选定的视频包、立体声 AAC-LC 音频和周期性 PAT/PMT。视频沿用原始时间戳。发生音频丢包或时间戳跳变时会重新对齐编码器。宿主可把输出交给自己的 mpegts.js Loader，输出偏移应按输出字节累计，录像定位使用输入文件偏移。

### mpegts.js 录像播放

对可随机读取的录像，使用 `createRemuxAudioLoader(mpegts, source.file, videoTrack, audioTrack)` 创建 `customLoader`，并指定 `enableWorker: false`。每个播放器单独创建 Loader 类。mpegts.js 暂停读取、恢复时复用同一条转码管线，保留未完成的 PES 和 AAC 编码状态。重封装后的字节位置与输入文件不同，主动跳转时应定位到原始录像的关键帧，用切片重新创建 Loader。停止时销毁播放器并调用 `source.close()`。

## Vite 与 React

将 SDK 静态目录放在同源路径。使用 Vite 的应用可通过以下方式从部署子目录加载。类型路径按应用目录结构调整。

```ts
type SDK = typeof import('../public/decoder-wasm/index.js')
const base = new URL(import.meta.env.BASE_URL, document.baseURI)
const url = new URL('decoder-wasm/index.js', base)
const sdk: SDK = await import(/* @vite-ignore */ url.href)
```

React 组件可在 effect 中创建 AbortController，在 cleanup 中调用 `abort()`。将 signal 传给播放器，并在用户手势中启动播放。每个实例使用独立的 canvas。自定义部署可配置 `workerUrl` 指向同源的 `player/decoder-worker.js`，并用 `wasmBaseUrl` 指向有尾部斜杠的绝对模块目录 URL。

AVS2 多线程需要安全上下文、跨源隔离与 SharedArrayBuffer。缺少条件或多线程初始化失败时会回退到单线程，实际模式见 `onStateChange` 的 `playing` 事件。多线程默认完整解码，单线程默认在高负载 4K50 流上过滤非参考帧。两种模式都可通过 `skipNonReferenceFrames` 指定策略，`true` 过滤非参考帧，`false` 完整解码，`'auto'` 仅在画面至少 600 万像素且 ≥45 fps 时过滤。宿主自行设置 COOP/COEP。SDK 不注册 Service Worker。

## 发布

在源码仓库执行 `npm run package:sdk` 生成精简包，默认输出到用户缓存目录下的 `decoder-wasm/`，可通过 `DECODER_WASM_WORK` 指定目录。分发时同时提供同版本完整源码包。项目许可为 GPL-3.0-only，第三方许可和专利说明见 `THIRD_PARTY_NOTICES.md`。
