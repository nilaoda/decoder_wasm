# decoder_wasm

**[在线体验](https://nilaoda.github.io/decoder_wasm/demo/)** · [English](README.en.md)

在浏览器和 Node.js 中使用 WebAssembly 解码 AVS+、AVS2、H.264、MPEG-2、AC-3、E-AC-3、AAC 和 MPEG Audio，并编码 AAC-LC。仓库提供按需加载的预编译模块和支持本地文件、网络点播和直播的 MPEG-TS 播放器。

播放器支持 **AVS2 HDR 渲染（HLG / PQ）**，优先使用 WebGPU，初始化失败时自动回退到 WebGL2。HDR 输出需要浏览器、系统和显示器共同支持。使用 WebGPU 播放 HLG 片源时，可调节 HDR 亮度或切换到 SDR 显示。

播放器支持安装为独立应用。等「运行环境」显示「离线资源已就绪」即可断网播放。[安装与更新](docs/player.md#安装与离线使用)

## 本地运行

安装 Node.js 22 或更高版本后，在项目根目录启动播放器。

```bash
npm run demo
```

打开终端显示的播放器地址，拖入 188 字节包长的 TS 文件，选择轨道后播放。本地文件由浏览器直接读取。点击「打开网络地址」可播放 HTTP/HTTPS TS 文件直链或直播流（如 udpxy）。服务器支持 Range 且可识别时长时，可拖动进度条定位。[网络播放与代理设置](docs/player.md#网络点播)

AVS2 多线程需要跨源隔离，本地服务已启用。HEVC 播放依赖浏览器和系统的 MSE 支持，播放器可将 AC-3 / E-AC-3 实时转为立体声 AAC。

**iOS Safari**：在局域网内也建议通过 HTTPS 打开播放器。部分版本可能对 HTTP 页面启用增强安全模式，限制即时编译（JIT），显著降低单线程 WASM 解码速度。即使播放本地文件，播放器页面的访问方式也可能影响性能。[实测与排查](docs/player.md#ios-safari-软解性能)

## 性能

以下数据在 Apple M4 上使用 Node.js 22.21.0 测得，仅统计编解码耗时。

| 模块 | 测试素材 | 线程数 | WASM 吞吐 |
| --- | --- | ---: | ---: |
| AVS2 | 4K50 10-bit | 2 | 57.9 fps |
| AVS2 | 4K50 10-bit | 4 | 80.1 fps |
| AVS2 | 4K50 10-bit | 8 | 118.8 fps |
| AVS+ | 1920×1080 | 1 | 87.3 fps |
| H.264 | 1920×1080 | 1 | 62.2 fps |
| MPEG-2 | 1920×1080 | 1 | 274.3 fps |
| AC-3 / E-AC-3 | 48 kHz 5.1 | 1 | 661× / 676× 实时 |
| AAC-LC 编码 | 48 kHz 立体声，192 kbps | 1 | 约 87× 实时 |

[完整基准、模块体积与内存占用](docs/performance.md)

## 文档

- [播放器 SDK](docs/sdk.md) · HTTP 直播、Range 录像、流式音频转码和 TypeScript 接入
- [播放器与部署](docs/player.md) · [编解码 API、TS 解复用与已知限制](docs/api.md)
- [构建与发布](docs/build.md) · [测试与基准](docs/testing.md) · [项目结构与实现](docs/internals.md)

## 许可与致谢

[GPL-3.0-only](LICENSE) · [第三方许可与专利说明](THIRD_PARTY_NOTICES.md)

项目最初由 DeepSeek V4.1 Flash 生成代码。GPT 6.3 Astra（OpenAI Codex）参与了后续代码审查、解码兼容性修复、测试和前端界面改版。
