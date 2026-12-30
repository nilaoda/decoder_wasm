# 从源码构建与发布

[返回首页](../README.md)

在项目根目录执行以下命令。已有预编译模块时，可以直接[运行播放器](player.md)或[进行测试](testing.md)。

## 前置要求

- Node.js 22+、git、bash、make、C/C++ 工具链；
- Emscripten SDK（测试版本 7.0.5）。可自行安装 emsdk 并激活，或将 emsdk 放到工作目录的 `emsdk/` 下（见下文）。

如果你解压的是附带 `sources/` 的发布包，可以直接使用[包内源码重建](#发布源码与预编译模块)。下面的依赖准备步骤适用于 Git 仓库。

## 一键准备源码

```bash
npm run setup
```

脚本默认把依赖放到 `${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm`（可用 `DECODER_WASM_WORK` 覆盖），执行：

1. 克隆 FFmpeg `n9.0.2` 到 `ffmpeg-9.0.2`（用于 AC-3/E-AC-3、MPEG-2）；
2. 拉取 FFmpeg master 固定提交 `d65878e7c9faa64797dcbed7d0a9ba478ac559fe` 到 `ffmpeg-master`，应用 `patches/ffmpeg-cavs-field-padding.patch` 兼容 AVS+ 两场之间的零字节填充；
3. 从 `nilaoda/FFmpegSharedLibraries` 固定提交 `6fba3b31` 稀疏检出 `patches/davs2-10bit` 目录；
4. 拉取 `xatabhk/davs2-10bit` 固定提交 `21d64c8f` 到 `davs2-10bit`，复制为 `davs2-avs2` 后依次应用 base 补丁（0001/0002/0004/0005/0006）、`aarch64/000*.patch` 与项目内的 `patches/davs2-wasm.patch`、`patches/davs2-dpb.patch`。

需要联网；重复执行会重新拉取并覆盖这些目录（不会触碰本仓库源码）。

如果还没有 Emscripten SDK：

```bash
git clone --depth 1 --branch 7.0.5 https://github.com/emscripten-core/emsdk.git "${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}/emsdk"
(
  cd "${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}/emsdk"
  ./emsdk install 7.0.5 && ./emsdk activate 7.0.5
)
```

构建脚本会自动尝试 `$DECODER_WASM_WORK/emsdk`（包括其内置 node/python）。如果 emsdk 装在别处，请先 `source emsdk_env.sh`，或通过 `EMSDK_DIR` 指定。注意 `build-*.sh` 中使用的是 `EMSDK_NODE` / `EMSDK_PYTHON` 路径，若你安装的 emsdk 版本内置 Node/Python 目录不同，请手动激活环境后设置相应的环境变量，或修改脚本里的路径。

## 构建模块

```bash
npm run build:ac3       # dist/ac3_decoder.{js,wasm.gz}
npm run build:aac       # dist/aac_decoder.{js,wasm.gz}
npm run build:mpeg-audio # dist/mpeg_audio_decoder.{js,wasm.gz}
npm run build:avs-plus  # dist/avs_plus_decoder.{js,wasm.gz}
npm run build:mpeg2     # dist/mpeg2_decoder.{js,wasm.gz}
npm run build:avs2      # dist/avs2_decoder.{js,wasm.gz}
npm run build:avs2-single # dist/avs2_single_decoder.{js,wasm.gz}
npm run build:h264      # dist/h264_decoder.{js,wasm.gz}
npm run build:aac-encoder # dist/aac_encoder.{js,wasm.gz}
npm run build           # 依次构建全部模块（含 AVS2 单线程变体）
```

- 各构建脚本在 emcc 链接完成后调用 `scripts/compress-wasm.mjs` 生成 `.wasm.gz` 并删除原始 `.wasm`。`build-ac3.sh`：`--disable-everything --enable-decoder=eac3 --enable-small`，按需启用解码器及所需依赖，`--disable-asm --disable-pthreads`；`-Os` + `-Wl,--gc-sections` + `-sMALLOC=emmalloc`。
- `build-ac3.sh aac` 和 `build-ac3.sh mpeg_audio` 分别启用 FFmpeg 9.0.2 的 `aac,aac_latm` 和 `mp1float,mp2float,mp3float`，使用独立的构建目录。
- `build-avs-plus.sh`：使用 FFmpeg master 的 `cavs` 解码器（支持 AVS1-P2/P16 Broadcasting profile）与 libavutil，关闭 asm/pthreads 构建单线程 WASM 模块；不再需要 `FFmpegSharedLibraries` 的 libcavs 补丁。
- `build-mpeg2.sh`：FFmpeg 仅启用 `mpeg2video` 解码器与 libavutil，关闭全部 demuxer/muxer/filter 等组件，`--disable-asm --disable-pthreads`，`-Os -Wl,--gc-sections -sMALLOC=emmalloc`。
- `build-h264.sh`：FFmpeg 仅启用 `h264` 解码器与 libavutil，同样关闭其余组件与线程，`-Os -Wl,--gc-sections -sMALLOC=emmalloc`，输出 `dist/h264_decoder.js` 与 gzip 后的 `.wasm.gz`。
- `build-aac-encoder.sh`：使用 FFmpeg master（固定提交 `d65878e7`）仅启用 `aac` 编码器与 libavutil，关闭全部 demuxer/muxer/filter/其他组件，`--disable-asm --disable-pthreads`，`-Os -Wl,--gc-sections -sMALLOC=emmalloc`；默认 `FFMPEG_AAC_SRC=$WORK_DIR/ffmpeg-master`，输出 `dist/aac_encoder.js` 与 gzip 后的 `.wasm.gz`。
- 两个 AVS2 模块都使用 WASM SIMD 的 16 位有符号点积做亮度和色度插值。垂直去块滤波使用交错合并完成 8×8 转置，滤波掩码全零时跳过计算和写回。
- `build-avs2-single.sh`：与 `build-avs2.sh` 共用同一份已打补丁的 davs2 源码（复制到独立目录 `DAVS2_SINGLE_SRC` 后应用 `patches/davs2-single.patch`），以 `--disable-thread --enable-lto`、`-msimd128 -O3 -DARCH_AARCH64=1 -flto` 构建单线程无 pthread 版本，输出 `dist/avs2_single_decoder.{js,wasm.gz}`。
- `build-avs2.sh`：`em++` 以 `--host=wasm32-unknown-linux-gnu --bit-depth=10` 配置，启用 pthread；编译参数含 `-msimd128 -O3 -DARCH_AARCH64=1 -pthread`，链接参数含 `-pthread -sPTHREAD_POOL_SIZE=8 -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=3072MB`，并链接 `src/avs2-refresh.js` 刷新共享内存视图。提交线程通过条件变量等待空闲任务和输出帧。多线程解码根据码流的重排延迟为在途帧预留最多 4 个额外位置。使用旧版 davs2 源码树时，先执行 `npm run setup` 更新补丁。

可用环境变量：

| 变量 | 作用 | 默认值 |
|---|---|---|
| `DECODER_WASM_WORK` | 依赖源码、构建目录和默认 fixtures 的根目录 | `${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm` |
| `EMSDK_DIR` | emsdk 安装目录 | `$DECODER_WASM_WORK/emsdk` |
| `FFMPEG_SRC` / `FFMPEG_BUILD` | AC-3、MPEG-2 和 H.264 模块的 FFmpeg 源码 / AC-3 构建目录 | `$DECODER_WASM_WORK/ffmpeg-9.0.2` / `$DECODER_WASM_WORK/build/ffmpeg-eac3` |
| `FFMPEG_AVS_SRC` / `FFMPEG_AVS_BUILD` | AVS+ 模块的 FFmpeg master 源码 / 构建目录 | `$DECODER_WASM_WORK/ffmpeg-master` / `$DECODER_WASM_WORK/build/ffmpeg-master-avs` |
| `FFMPEG_AAC_SRC` / `FFMPEG_AAC_BUILD` | AAC 编码器模块的 FFmpeg master 源码 / 构建目录 | `$DECODER_WASM_WORK/ffmpeg-master` / `$DECODER_WASM_WORK/build/ffmpeg-aac-encoder` |
| `FFMPEG_MASTER_REF` | `npm run setup` 拉取的 FFmpeg master 固定提交（AVS+ 解码器与 AAC 编码器共用） | `d65878e7c9faa64797dcbed7d0a9ba478ac559fe` |
| `DAVS2_SRC` | 已打补丁的 davs2 源码目录 | `$DECODER_WASM_WORK/davs2-avs2` |
| `DAVS2_SINGLE_SRC` | AVS2 单线程构建的独立源码副本 | `$DECODER_WASM_WORK/davs2-avs2-single` |
| `FFMPEG_MPEG2_BUILD` | MPEG-2 模块的 FFmpeg 构建目录 | `$DECODER_WASM_WORK/build/ffmpeg-mpeg2` |
| `FFMPEG_H264_BUILD` | H.264 模块的 FFmpeg 构建目录 | `$DECODER_WASM_WORK/build/ffmpeg-h264` |
| `FORCE_FFMPEG_REBUILD` / `FORCE_DAVS2_REBUILD` | 设为 `1` 时强制重新 configure/编译 | 未设置 |
| `FIXTURES_DIR` | 测试与基准读取的 fixture 目录 | `$DECODER_WASM_WORK/fixtures` |
| `FFMPEG_BIN` / `FFPROBE_BIN` | 生成 fixture 和原生对比用的 ffmpeg / ffprobe | `ffmpeg` / `ffprobe` |
| `SAMPLE_TS` | 含 AC-3 与 E-AC-3 音轨的 MPEG-TS 样片（可选） | 无 |
| `MPEG2_SAMPLE_TS` | 含 MPEG-2 视频轨的 MPEG-TS 样片（可选） | 无 |
| `H264_SAMPLE_TS` | 含 H.264 视频轨的 MPEG-TS 样片（可选，建议含隔行帧） | 无 |
| `AVS2_SAMPLE_TS` | AVS2 的 MPEG-TS 样片（可选，性能基准以 4K50 为例） | 无 |
| `AVS_PLUS_P_SAMPLE` / `AVS_PLUS_1080_SAMPLE` | AVS+ 720×576 / 1920×1080 样片（可选） | 无 |

## 发布源码与预编译模块

执行 `npm run release`，脚本检查 Emscripten 7.0.5，在独立目录拉取固定版本依赖、应用补丁、编译九个模块并执行无素材测试。生成的 `decoder-wasm-<版本>.tar.gz` 位于 `DECODER_WASM_WORK` 指定的工作目录，包含项目源码、构建脚本、许可、测试、演示页、编译产物及对应的 FFmpeg 和已打补丁的 davs2 源码。解压后在根目录激活 SDK，运行 `DECODER_WASM_WORK="$PWD/sources" npm run build` 即可使用包内源码重建。

发布脚本还会生成 `decoder-wasm-sdk-<版本>.tar.gz`。使用已有预编译模块时可单独执行 `npm run package:sdk`。发布 GitHub Release 时，请在对应版本的标签下同时附加 SDK 和完整源码压缩包。GitHub 自动生成的源码下载只包含 Git 跟踪的文件。
