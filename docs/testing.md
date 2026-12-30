# 测试与基准

[返回首页](../README.md)

在项目根目录运行命令。各模块的实测吞吐、内存与验证结果见[性能数据](performance.md)。

## 快速检查

下面的命令能在没有媒体样片时验证 WASM 加载、解码器创建和关闭：

```bash
node --input-type=module -e "import { createDecoder } from './src/decoder.js'; const d = await createDecoder('ac3'); d.close(); console.log('AC-3 OK')"
```

直接运行 `npm test` 可以执行无素材测试。执行一次 `npm ci` 安装浏览器测试依赖，再运行 `npm run test:browser`。该测试用 FFmpeg 在内存生成 MPEG-2 + AC-3 测试流，在 Chrome 中检查九个 WASM 模块的缓存，断网刷新后验证跨源隔离、实际渲染、暂停、跳转、停止和 Worker 释放。可通过 `CHROME_BIN` 指定浏览器可执行文件。

设置 `AVS2_SAMPLE_TS` 指向一段可播放数秒以上的 AVS2 录像，可一并验证多线程画面复用和暂停恢复。

当 FFmpeg 支持 libx264 时，浏览器测试还会生成 H.264 + E-AC-3 录像，通过 HTTP 206 分段读取，检查 mpegts.js 多次自动恢复读取后 AAC 时间戳和缓冲区间是否连续，以及播放能否正常结束。

`test/live.test.mjs` 覆盖连续 HTTP MPEG-TS 直播源的单连接探测重放、响应头超时、主动取消、断流超时重连、轨道变化、HTTP 4xx 终止，以及直通 Loader 换实例后的续读与实时转 AAC Loader。浏览器测试还会启动临时分块 HTTP 直播服务器，验证 WASM 单连接探测播放与断流重连、直播界面状态与地址脱敏、MSE 重封装直播、重建会话后切换原生 AAC 音轨和停止。

## 准备测试素材

已有 AVS 裸流时，在本地 Shell 设置以下任一环境变量，即可直接运行 `npm test` 和对应基准。变量优先于缓存目录。

| 环境变量 | 输入 |
|---|---|
| `AVS_PLUS_P_ES` | 720×576 AVS+ 裸流 |
| `AVS_PLUS_1080_ES` | 1920×1080 AVS+ 裸流 |
| `AVS2_ES` | 带序列头、从可解码画面开始的 AVS2 裸流 |
| `AVS2_FIRST_FRAME_MD5` | 可选，首帧三个平面按 Y、U、V 顺序拼接后的参考 MD5 |

AVS+ 裸流旁存在同名 `.yuv` 时，测试逐帧对比参考图像。只有 TS 文件时，设置任一 TS 输入变量，运行 `npm run fixtures` 后再执行 `npm test`。例如只提供 AVS2 时，可在终端交互输入路径：

```bash
echo "输入 AVS2 TS 文件路径"
IFS= read -r AVS2_SAMPLE_TS
export AVS2_SAMPLE_TS
npm run fixtures
npm test
```

`AVS_PLUS_P_SAMPLE`、`AVS_PLUS_1080_SAMPLE` 和 `AVS2_SAMPLE_TS` 均可单独使用。默认尝试生成 576p AVS+ 参考图像，FFmpeg 无法解码时会提示并跳过参考对比。设置 `WITH_AVS_REFERENCE=1` 可要求为所有提供的 AVS+ 视频生成参考帧，生成失败时终止。设置 `WITH_AVS_REFERENCE=0` 可只抽取裸流。

`prepare-fixtures.sh` 的默认输出为 `$FIXTURES_DIR`（即 `$DECODER_WASM_WORK/fixtures`），会生成：

- `ac3.bin` / `eac3.bin`（15 s 裸 ES）与对应的原生 float32 PCM 参考 `*.f32`；
- `ac3-full.bin` / `eac3-full.bin`（完整长度 ES，用于吞吐对比）；
- 可选的 `mpeg2.es` 与原生解码参考 `mpeg2.yuv`（默认前 12 帧）；
- 可选的 `h264.es` 与原生解码参考 `h264.yuv`（默认前 8 帧）及场序信息 `h264-fields.json`；
- 可选的 `avs2_4k.es`、`avsplus_576.es`、`avsplus_1080.es`、`avsplus_576.yuv`、`avsplus_1080.yuv`。

然后运行：

```bash
npm test                  # Node 测试；缺少样片时跳过对应的集成测试
npm run benchmark         # 单线程 AC-3/E-AC-3 + 原生 ffmpeg 对比
npm run benchmark:workers # Worker 池多线程扩展性
npm run benchmark:mpeg2   # MPEG-2 纯解码吞吐
npm run benchmark:avs     # AVS+ 性能
npm run benchmark:avs2    # AVS2 多线程性能与内存
AVS2_SKIP_NON_REF=1 npm run benchmark:avs2 # 多线程跳帧，另列输入处理速度
npm run benchmark:avs2-single # AVS2 单线程（无 pthread）完整解码性能
AVS2_SKIP_NON_REF=1 npm run benchmark:avs2-single # 仅参考帧（25fps 回退模式）输入等效速度
```
