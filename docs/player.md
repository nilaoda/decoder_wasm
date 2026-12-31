# 浏览器播放器

[返回首页](../README.md)

安装 Node.js 22 或更高版本。克隆仓库或解压发布包后，在项目根目录运行：

```bash
npm run demo
```

打开终端显示的播放器地址（默认 `http://localhost:4173/demo/`），拖入自己的 188 字节包长 MPEG-TS 文件，选择音视频轨道并点击播放按钮。文件在浏览器本地读取。端口被占用时可运行 `PORT=4174 npm run demo`。

在 iPhone 或 iPad 上，点「打开文件」并选择「选取文件」，从「文件」中打开 TS 录像。播放器会读取文件内容识别轨道。有音轨的 Web Audio 播放会在支持 Audio Session API 的浏览器中请求媒体播放模式。若静音开关仍影响声音，可关闭系统静音模式并检查媒体音量。

使用 `npm run demo` 打开播放器后，可按节目选择音视频轨道。播放 AVS+、AVS2 或 MPEG-2 时选择 WASM，播放 HEVC 时选择 mpegts.js。H.264 可以切换两种引擎。WASM 可直接解码 AAC 和 MPEG Audio，H.264 搭配 AAC 时默认使用 mpegts.js。

- 在「解码设置」选择引擎和轨道，在「媒体信息」查看文件参数和全部轨道。解码后会显示分辨率、位深、音频采样率等可用信息。
- 空格播放或暂停，左右方向键跳转 5 秒，`M` 静音，`F` 切换全屏。浏览器支持时，mpegts.js 视频可开启画中画。
- 「实时性能」用最近约 2 秒的实际经过时间计算解码输出和提交速度。解码输出统计进入播放队列的视频帧，受播放速度和队列容量影响。25 帧/s 的隔行片源开启去隔行后可提交 50 场/s。两项指标都取窗口平均值，短暂卡顿可能被平均值掩盖。WASM 模式统计画布绘制提交次数，MSE 模式通过 `requestVideoFrameCallback` 统计提交给浏览器合成器的帧数。浏览器缺少该接口时，MSE 模式隐藏合成提交速度，保留丢帧数。切换到「性能测试」会停止播放，可测试当前轨道、对比 AVS2 不同线程数的完整解码速度并复制结果。

## 网络点播

点击「打开网络地址」，粘贴 HTTP / HTTPS MPEG-TS 文件直链，按 Enter 开始播放。默认「自动识别」会根据服务器响应选择点播或直播，地址无需以 `.ts` 结尾。

- 服务器支持字节范围请求时，播放器按需分段读取。响应应为 HTTP 206 并包含正确的 `Content-Range`。跨域时服务器还需允许 CORS，并设置 `Access-Control-Expose-Headers: Content-Range`。识别出时长后即可拖动定位。
- 服务器返回 HTTP 200 和 `Content-Length` 时，播放器顺序播放，进度条无法拖动。重新播放会从头读取。浏览器无法读取 HTTP 206 的 `Content-Range` 时，播放器会尝试用普通 GET 顺序播放。
- 服务器返回 HTTP 200 且没有长度时，默认按直播处理。分块传输的录像可手动选择「点播文件」，播放到末尾即停止。手动选择「直播流」会跳过 Range 探测。
- 仓库的[可选本地代理](#可选本地代理)支持转发单个字节范围请求，并向浏览器公开 `Content-Range` 和 `Accept-Ranges`。

## 网络直播

在「打开网络地址」中粘贴 HTTP / HTTPS 连续 MPEG-TS 地址。支持 udpxy 的 `/udp/`、`/rtp/` 地址、无 `.ts` 扩展名、带鉴权参数的 URL、分块传输或无 Content-Length 的持续流；暂不支持 HLS、DASH、RTSP、SRT 和原生 UDP。地址输入框在成功开始播放后清空；界面和错误信息中的查询参数值显示为 `***`，播放器不会在日志中输出完整地址。

- 播放器自动按既有规则选择引擎：AVS+/AVS2/MPEG-2 和 H.264 搭配 AC-3/E-AC-3 或无音轨时走 WASM；HEVC、H.264+AAC/MPEG Audio 等走 mpegts.js；HEVC/H.264 搭配 AC-3 / E-AC-3 在 mpegts.js 路径中实时转为 AAC-LC。
- 首次探测与播放共用一个 HTTP 请求。WASM 直播在断流或超时后自动重连，重连后重新探测节目与轨道，清空压缩队列并重置时间轴，等待关键帧恢复画面；初始从非关键帧位置开始也先等待关键帧。MSE 直播在断开后按退避重建会话，重新连接并探测轨道，以干净的解码器和时间轴恢复；MSE 缓冲超前时暂停读取（约 3 秒上限），有数据但画面约 6 秒无推进时也会自动重建会话。
- 状态栏显示连接中、探测中、缓冲中、播放中和重连中；直播模式隐藏文件大小、总时长和普通进度条，保留暂停/继续、停止、静音、音量、全屏、画中画（MSE）、音视频轨道、引擎、解码与 HDR 设置。「直播缓冲」可选 0.3 / 0.5 / 1.0 秒初始预缓冲；「稳定刷新」和「去隔行」照常生效。切换地址、轨道或引擎会释放旧连接、Worker、WebAudio 和 MSE 资源；停止会立即取消连接与重连等待，再次播放重新连接。
- 实时性能面板额外显示网络码率（按实际接收字节换算的近期平均）和缓冲时长（WASM 为最新入队画面相对播放位置的缓冲，MSE 为浏览器缓冲终点减当前播放时间）。两者不等同于端到端直播延迟，因此不显示缺乏依据的延迟数值。暂停直播后恢复时继续播放最新位置。

## 网络直播与浏览器限制

浏览器对跨源直播流的限制取决于页面与目标地址的来源。以下结论结合官方规则与本地 Chrome 159（2026-12）实测：

- **CORS**：所有浏览器都要求直播服务器返回 `Access-Control-Allow-Origin`；缺少该响应头时 `fetch` 失败，而 udpxy 默认通常不返回它。跨源隔离页面（COEP `require-corp`）中，带 CORS 响应头的 `fetch(..., mode: 'cors')` 可以正常读取，不需要额外的 `Cross-Origin-Resource-Policy`。播放器不会改用 `no-cors`，因为那样无法读取流字节。
- **Chrome / Edge（Local Network Access 与混合内容）**：从公网 HTTPS 页面（如 GitHub Pages）请求局域网或回环地址时，Chrome 142+ 会触发「本地网络访问」权限提示；未授权或拒绝时报 `Permission was denied ... local/loopback address space`。授权后可访问 `http://192.168.x.x` 和 `http://127.0.0.1`，局域网 HTTP 目标只出现 Mixed Content 警告，回环地址无警告。本机 `https://127.0.0.1` 页面访问本地 HTTP 在实测中允许。曾拒绝时可在站点设置中重置「本地网络访问」权限。
- **Safari / iOS Safari**：HTTPS 页面中的 HTTP `fetch` 属于可拦截的混合内容，Safari 会直接拦截，没有网页可用的权限放行接口；跨域同样要求 CORS。局域网纯 HTTP 页面不是安全上下文，WebGPU 不可用，AVS2 多线程也缺少跨源隔离与 SharedArrayBuffer，只能回退到 WebGL2 和单线程。iOS Safari 建议使用同源 HTTPS 流/代理，或先在本机 HTTP 页面验证；真机表现以实际 Safari 版本为准。
- **WebGPU 与跨源隔离**：WebGPU 仅安全上下文可用（HTTPS 或 `localhost`）。`http://` 局域网地址下自动回退 WebGL2，AVS2 降为单线程。GitHub Pages 的 `coi-sw.js` 只对白名单静态资源补充 COOP/COEP 并离线缓存；直播请求不经过该路径，不会写入缓存，因此 PWA 离线时无法播放直播。
- **失败提示**：播放器区分无效地址、HTTP 401/403/404/5xx、探测超时、无法识别轨道、断流超时和重连状态，并针对 HTTPS 页面访问 HTTP 地址提示混合内容、本地网络权限或 CORS 原因。浏览器自身的网络错误日志（如 DevTools 控制台中的完整 URL）由浏览器输出，页面无法控制。

### iOS Safari 软解性能

通过局域网 IP 访问播放器时，优先使用 HTTPS。部分 Safari 版本可能对 HTTP 导航启用增强安全模式，限制即时编译（JIT）。即使样片已全部载入内存，单线程 WASM 解码也可能跟不上实时播放。[WebKit 的 HTTP 策略](https://github.com/WebKit/WebKit/commit/389048b3fa78d076fdf31b5705dd43b088882a32) · [增强安全模式下的 JIT 策略变更](https://github.com/WebKit/WebKit/commit/49933984b91ea9c3c959b92a5baef796b1bbbe3e)

一次 iPhone Safari 对照测试使用 SDK 0.3.1、同一段 1080i H.264 + MP2 录像和 WebGL2。HTTP 和 HTTPS 下均未启用跨源隔离。

| 页面访问方式 | 单线程视频解码（含帧拷贝） | 预载播放时的渲染速度 |
| --- | ---: | ---: |
| 局域网 HTTP | 3.4 fps | 3.3 场/s |
| 局域网 HTTPS | 114.2 fps | 49.6 场/s |

遇到类似卡顿时，可在 Safari 地址栏直接打开 HTTPS 页面，用同一个本地 TS 文件运行「解码性能测试」对比。具体表现取决于系统版本和访问方式，`isSecureContext` 只能反映页面的安全上下文，无法确认 JIT 状态。

### 可选本地代理

udpxy 不返回 CORS，或公网 HTTPS 页面无法直接读取局域网 HTTP 流时，可运行仓库内的轻量代理：

```bash
npm run live-proxy -- --port 8080
# 在播放器地址输入框中打开：
# http://127.0.0.1:8080/proxy?url=http%3A%2F%2F192.168.1.100%3A4022%2Frtp%2F239.1.1.1%3A1234
```

代理默认只监听 `127.0.0.1`，对目标及每次重定向都检查私网/回环地址（`--allow-any` 可关闭目标限制）。默认允许本机回环页面和 `https://nilaoda.github.io` 跨域读取。自部署页面可用 `npm run live-proxy -- --origin https://your-player.example` 添加来源。代理流式转发，响应按允许的来源设置 `Access-Control-Allow-Origin`，并附带 `Cross-Origin-Resource-Policy: cross-origin` 和 `Cache-Control: no-store`；控制台日志会隐藏目标 URL 的查询参数值。GitHub Pages 的 HTTPS 页面访问 `http://127.0.0.1` 代理在 Chrome/Edge 中同样需要授予一次本地网络访问权限（回环目标无混合内容警告）；Safari 建议在本机 HTTP 页面使用。代理不依赖任何远程公共服务。

## 安装与离线使用

1. 在支持 Service Worker 的浏览器中打开[在线播放器](https://nilaoda.github.io/decoder_wasm/demo/)，也可以通过 `localhost` 运行。
2. 在 Chrome 或 Edge 中点击右上角的「安装」或地址栏的安装图标。macOS Safari 使用「文件 → 添加到程序坞」，iPhone 和 iPad 使用「分享 → 添加到主屏幕」。
3. 打开右上角「运行环境」，看到「离线资源已就绪」后，即可断网重新打开播放器。安装后从应用图标启动会使用独立窗口。

浏览器首次联网时在后台缓存页面、脚本、图标和九个 WASM 模块。离线缓存仅包含播放器静态资源。媒体文件、文件名、直播地址、直播内容和播放记录都不会写入缓存。清除站点数据或浏览器回收缓存后，需要重新联网打开一次。

播放器会在打开、恢复联网和长时间运行时检查更新。下载完成后会显示「新版本已就绪」。请在播放结束后点击「立即更新」，页面会刷新。如有多个播放器窗口，请先关闭其他窗口。也可以关闭所有窗口，下次启动时使用已下载的版本。

## 播放引擎与音画同步

- **拖入本地 MPEG-TS 文件播放**，全程在浏览器本地读取，不上传文件；全屏时隐藏工具栏/信息栏/提示和统计浮层，画面铺满，在底部显示悬浮播放控件和进度条（静止约 2.6 秒自动隐藏，移动鼠标或悬停控制条时显示，支持「退出全屏」按钮、双击画面或 Esc 退出）；
- **mpegts.js 通用播放**：内置带补丁的 mpegts.js 1.8.2（包含 DVB AC-3/E-AC-3 描述符识别、`hasAudio:false` 视频静音回退、Worker 正则修复等必要补丁），使用自定义 loader 直接从本地 `File` 分片读取，用于 H.265/HEVC 等浏览器 MSE 支持的 TS 以及 H.264 的硬解对比。所选音轨为 AC-3/E-AC-3 时优先走**流式转码重封装**：WASM 解码音频并下混为立体声 → WASM AAC-LC 编码器（FFmpeg master NMR 算法，默认 192 kbps）生成 ADTS 帧 → 与原始视频 TS 包实时重封装成新的内存 MPEG-TS（重写 PAT/PMT，按原音频 PTS 并扣除 1 帧编码器预填充写入 AAC PES）→ 喂给 mpegts.js，让视频和 AAC 在同一 MSE 管线中由浏览器原生同步；支持缓冲满暂停后从映射位置继续转码。该路径不依赖 WebCodecs，纯局域网 HTTP 也能工作；仅当浏览器无法加载 WASM 编码器模块时回退到原来的 WebAudio 混合方案（通过 `requestVideoFrameCallback` + 音频输出延迟补偿同步，「解码设置」中的「音频偏移」可手动补偿蓝牙/HDMI 等设备延迟）；
- **WASM 解码播放**：针对 H.264/AVS+/AVS2/MPEG-2 视频 + AC-3/E-AC-3、AAC 或 MPEG Audio 音频，页面内实现流式 TS 取轨/拆帧（PES 重组、H.264 Annex B NAL/AVS+/AVS2/MPEG-2 访问单元切分、音频帧切分）、Web Worker 中的 WASM 解码、WebGPU 或 WebGL2 YUV420P（8/10-bit）渲染与 WebAudio 时钟同步（含输出延迟补偿与手动偏移），支持暂停/继续/停止，可调 AVS2 线程数；H.264 在所选音频为 AC-3/E-AC-3 或无声时默认走 WASM 软解，H.264 + AAC 默认保留 mpegts.js 以提供 AAC 音频，也可手动切换；视频为其他编码时仍可选择「仅音频」模式播放 AC-3/E-AC-3；
- **时长与 seek**：文件探测后解析首个/最后一个 PCR 计算 TS 时长（无 PCR 时回退首尾视频 PES PTS），播放器下方显示进度条与当前/总时长。拖动进度条时按字节比例定位视频关键帧（H.264 IDR、HEVC IRAP、MPEG-2 I 帧、AVS 序列头），从关键帧处重新开始解码/播放：WASM 路径跳解码到请求时间，mpegts/重封装路径从最近关键帧重启；跳转期间保留上一帧，直到新画面就绪。暂停时跳转会显示新画面并保持暂停。
- **AVS2 线程和模式**：默认按逻辑处理器数量选择线程数，最多 8 线程。选择 1 或缺少跨源隔离时使用单线程。多线程默认完整解码，单线程默认对 4K 高帧率素材跳帧。在「AVS2 模式」选择「跳帧」可在任意线程数下跳过非参考帧重建，保留原始时间戳。「完整」解码全部画面。线程对比默认测试完整解码，选择「跳帧」后各档均启用过滤。跳帧测试按输入处理速度估算实时倍率，输出速度按实际保留帧数计算。
- **解码性能测试**：从 TS 中提取指定数量的视频访问单元（H.264/AVS+/AVS2/MPEG-2）或 AC-3/E-AC-3 帧，在 Worker 内统计解码及帧整理耗时。AVS2 另跑一轮跳过画面复制的纯解码测试。结果展示帧数、fps / 音频时长、相对实时倍率、分辨率/位深、采样率/声道和 WASM 堆内存（不含模块加载、TS 解复用与渲染）；
- **轨道列表与选择**：解析 PAT/PMT，列出节目号、PID、类型、编码与 stream_type，可手动选择视频轨/音频轨以及 WASM 模式（自动识别 / AVS+ 视频 / AVS2 视频 / MPEG-2 视频 / H.264 视频 / 仅音频）。
- **按需加载**：离线缓存保存压缩文件。开始播放或测试时，Worker 才会解压并实例化所选轨道需要的模块。
- **音画同步**：AVS+、AVS2、MPEG-2、H.264 软解路径均使用解码器输出帧的真实 PTS 作为视频时间轴，以首个可解码画面为时间锚点并跳过更早的音频前导；重复/回退的 PTS 按递增 1 tick 处理并在下一个有效 PTS 重新对齐，缺失 PTS 时回退到首输入 PTS + 固定帧长合成；音频调度会按 `AudioContext` 输出延迟补偿。mpegts.js + AC-3/E-AC-3 路径通过重封装为 AAC 交给浏览器 MSE 原生同步（AAC 编码器 1 帧预填充延迟已在 PES 时间戳中扣除）；回退的 WebAudio 混合模式以首个视频 PES DTS 为共同时间轴原点，并用 `requestVideoFrameCallback` 对齐浏览器实际呈现帧时刻；演示页工具栏“音频偏移 ms”（正数使音频更早、负数更晚）用于回退混合模式与 WASM 视频播放的手动补偿。

## 去隔行与 50 场渲染

- 「解码设置」提供「去隔行」选择：**自动**（默认，按解码帧的 `interlaced` 标记决定）、**关闭**（整帧 25 fps 输出）、**强制 50 场**（即使没有隔行标记也按两场输出）。播放中切换立即生效。
- 自动识别覆盖 **MPEG-2、AVS+、H.264**：WASM 解码封装都从 FFmpeg `AVFrame` 暴露 `interlaced`、`topFieldFirst`、`repeatPict`；H.264 1080i 样片实测自动识别为隔行 TFF 并按 50 场渲染。
- **H.265/HEVC** 仍由 `mpegts.js + MSE` 交给浏览器/硬件解码（若有 AC-3/E-AC-3 音频则通过转码为 AAC 重新封装进同一 MSE 流同步播放，或在浏览器不支持 AAC 编码时走 WASM 混合音频回退），页面上的 50 场去隔行不作用于 H.265/HEVC。HEVC 的 HDR 由浏览器/系统原生处理：`mpegts.js` 将包含 SPS VUI 的 VPS/SPS/PPS 写入 fMP4 的 `hvcC`，浏览器识别 BT.2020/HLG/PQ 后在支持 HDR 的显示器上直接输出 HDR，在 SDR 显示器上自动映射；无需页面介入 Canvas HDR，也不在页面的 WASM HDR 标签中显示。
- 自动/强制模式下，隔行帧按 `top_field_first` 顺序拆成 top/bottom 两场，以半帧间隔（25i 为 20 ms）调度并输出 50 场/s。WebGPU 和 WebGL2 均使用着色器去隔行：当前帧场行保持原样；缺失行在静态区域复用当前帧另一场的完整垂直细节，并通过对比当前帧与上一帧的缺失行/相邻场行差异检测运动（同时覆盖当前场与缺失行的运动），运动区域改用边缘方向插值（ELA，取上/下场行 ±3 像素多条对角线中差值最小的方向），避免原 bob 垂直插值造成的线条抖动以及时间 weave 在运动边缘产生的梳齿/重影。同一解码帧两场复用同一纹理上传，上一帧 Y 纹理仅用于运动检测。
- 对外 API：
  - `WasmPlayer` 构造函数支持 `deinterlace: 'auto' | 'off' | 'force'`（也接受 `true`→自动、`false`→关闭）；提供 `setDeinterlace(mode)` 动态切换、`deinterlace` 当前模式和 `deinterlaceEnabled` 布尔值。
  - `YuvRenderer.render(frame, { deinterlace: true, field: 0 | 1 })`：`field=0` 为上场（偶数行）、`field=1` 为下场的去隔行渲染；不传选项时与原有整帧渲染完全一致。
  - `Mpeg2Decoder`、`AvsPlusDecoder` 与 `H264Decoder` 输出帧包含 `interlaced` / `topFieldFirst` / `repeatPict`，上层可据此自行决定是否启用去隔行。

本地服务器会发送 COOP/COEP 响应头。通过 `localhost` 启动后，可以在页面顶部查看跨源隔离、SharedArrayBuffer、WebGPU API 和 WebGL2 的检测结果。普通局域网 HTTP 地址通常无法使用 WebGPU 和 AVS2 多线程。

「视频渲染」默认优先使用 WebGPU，初始化失败时自动回退到 WebGL2。也可手动切换到 WebGL2 后重新播放。画面左上角显示片源分辨率和实际后端。

「稳定刷新」默认开启，WebGPU 和 WebGL2 均支持播放时切换。播放器根据浏览器刷新时间戳和视频 PTS 选帧，并用音频时钟缓慢校正偏差。50 fps 视频在 60 Hz 屏幕上通常每 5 帧有一帧保持两个刷新周期。关闭时直接按音频时钟选帧。

「画布分辨率」对两种渲染器都生效，设置旁显示实际画布尺寸。自动模式按播放区域内能容纳的 16∶9 画面宽度和设备像素比选择画布。物理宽度在 1280 像素以内时最高 720p，超过 1280 到 2560 像素时最高 1080p，更大时使用原始分辨率。可手动锁定原始分辨率，或限制在 1920×1080、1280×720 以内。画布保持片源比例，小尺寸视频不会放大。切换时可继续播放或暂停对比。降低画布分辨率能减少着色和合成开销，解码仍按片源分辨率进行。

对 AVS2 HLG/PQ 素材，「HDR 画布」表示已启用扩展动态范围，「SDR 画布」表示使用普通画布。实际高光亮度还取决于浏览器、系统设置和屏幕。

WebGPU 使用 HDR 画布播放 HLG 时，可在「HLG 亮度」中切换显示曲线，暂停时也可对比。自动模式根据浏览器的 `dynamic-range: high` 检测结果选择 HDR 输出或 SDR 高光压缩。若 HDR 屏幕被识别为 SDR，可手动选择「HDR 输出」。播放器的 HDR 增益默认 2.0×，可在 1.0×（原始亮度）到 3.0× 之间调节。增益作用于线性光，超过参考白的高光平滑过渡到 1000 nit 源峰值。

## GitHub Pages 在线演示

仓库内置 `.github/workflows/pages.yml`，推送到 `main`（或手动触发 workflow）时会自动构建并部署静态演示站：

- 部署内容：`_site/demo/`（演示页与 vendor）、`_site/player/`、`_site/src/`、`_site/dist/`、根目录 `coi-sw.js` 以及 `LICENSE`、`LICENSES/`、说明文件；根路径 `/` 会自动跳转到 `./demo/`。
- 使用前在仓库 **Settings → Pages → Build and deployment** 选择 **GitHub Actions** 作为 Source。
- 站点地址：`https://<user>.github.io/<repo>/demo/`（若使用自定义域名则为 `https://<domain>/demo/`）。
- **关于跨源隔离**：GitHub Pages 不支持自定义 COOP/COEP 响应头，演示页会在静态托管环境下注册根作用域 Service Worker（`coi-sw.js`），为同源响应补上 `Cross-Origin-Opener-Policy: same-origin` / `Cross-Origin-Embedder-Policy: require-corp` 并自动刷新一次，使 AVS2 pthread 可以使用 `SharedArrayBuffer`。首次打开可能看到“正在通过 Service Worker 启用跨源隔离”的提示并自动刷新；需要浏览器支持 Service Worker 和 `DecompressionStream`（用于解压 `.wasm.gz`）。若浏览器支持 `DecompressionStream` 但不支持或禁用了 Service Worker，MPEG-2 / AVS+ / AC-3 与 mpegts.js 仍可用，仅 AVS2 多线程不可用；若缺少 `DecompressionStream`，则所有 WASM 解码器都无法加载；可在构建时保留未压缩 `.wasm` 并调整加载方式。
- Pages 工作流使用提交 SHA 区分缓存版本，本地服务根据资源内容生成版本。自行部署静态文件时，请在每次更新资源时同步修改 `coi-sw.js` 中的 `revision`。
- 如果仓库默认分支不是 `main`，请相应修改 workflow 的 `branches` 触发条件。
