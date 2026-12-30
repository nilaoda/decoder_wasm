# Developer guide

[Back to README](../README.en.md)

## Player

From a clone or an extracted release, run `npm run demo` and open the URL printed in the terminal (default `http://localhost:4173/demo/`). Select or drop a TS file. Playback uses the local file in the browser. The server enables cross-origin isolation for AVS2 pthreads. The single-thread build works without shared memory. H.265 playback depends on browser and system support.

The WASM player prefers WebGPU and falls back to WebGL2 on initialization failure. In the demo, **画布分辨率** automatically selects a canvas size based on the playback area and device pixel ratio. You can choose source resolution or cap the output at 1080p or 720p. You can force WebGL2 with `renderBackend: 'webgl2'`. The player renders video on a canvas and schedules PCM using Web Audio. The render rate uses a rolling window of roughly two seconds. WASM playback counts canvas draws. MSE playback counts frames submitted to the compositor through `requestVideoFrameCallback`. Browsers without this API show only the dropped frame count for MSE. The MSE path can transcode AC-3 or E-AC-3 to stereo AAC. Seeking uses a byte estimate and a keyframe scan, so variable bitrate streams may land near the requested time.

Press Space to play or pause, the arrow keys to seek five seconds, M to mute and F to toggle fullscreen. The inspector shows track metadata and decoder settings. The performance tab stops playback and runs isolated benchmarks, including a thread comparison for AVS2 on supported devices.

Use **打开网络地址** to play an HTTP/HTTPS MPEG-TS URL. **自动识别** detects recordings and live streams. Seeking requires a valid HTTP 206 response with a readable `Content-Range` header and a detectable duration. Cross-origin servers must allow CORS and expose `Content-Range`. A full HTTP 200 response with a known size plays sequentially. For recordings without a known size, select **点播文件** to stop at EOF.

**直播流** skips the Range probe for continuous streams, including udpxy `/udp/` and `/rtp/` URLs, with single-connection probing, live buffering, status indicators, reconnect and optional AC-3/E-AC-3 to AAC transcoding for MSE. HTTPS pages require CORS and may be subject to mixed-content and local-network permissions; see the [live stream and browser limitation notes](player.md#网络直播与浏览器限制) and the optional `npm run live-proxy` helper for details (Chinese).

## Installation and offline playback

Open the [online player](https://nilaoda.github.io/decoder_wasm/demo/) or use localhost. In Chrome or Edge, select **安装** in the toolbar or use the browser’s install action. In Safari, use **Add to Dock** on macOS or **Add to Home Screen** on iOS and iPadOS.

Check **运行环境** for **离线资源已就绪** before going offline. The browser caches the player and all nine compressed WASM modules. Local media, file names, live stream URLs/content and playback history stay out of the cache. If the browser clears site data, open the player online again.

Updates download in the background. When **新版本已就绪** appears, finish playback and close other player windows before selecting **立即更新** to reload. Closing all windows also lets the waiting update activate.

## Decode elementary streams

Keep `src/` and `dist/` side by side. The examples use paths relative to the project root.

| Format | Implementation | Output |
| --- | --- | --- |
| AC-3 and E-AC-3 | FFmpeg eac3 | Interleaved float32 PCM |
| MPEG-2, H.264 and AVS+ | FFmpeg mpeg2video, h264 and cavs | 8-bit planar YUV420 |
| AVS2 | davs2-10bit with WASM SIMD, threaded and single-thread variants | Three YUV planes, timestamps and color metadata |
| AAC (ADTS or LOAS/LATM) and MPEG audio | FFmpeg aac, aac_latm and MP1/2/3 float decoders | Interleaved float32 PCM |
| AAC-LC encoding | FFmpeg aac | ADTS, one or two channels |

Import the shared decoder API from `src/decoder.js`. Each call accepts a complete elementary stream access unit and a timestamp in 90 kHz ticks. Both `decode()` and `flush()` return arrays. The frames own their buffers and remain usable after the next call or `close()`.

```js
import { createDecoder } from './src/decoder.js'
import { splitMpeg2Frames } from './src/mpeg2-frames.js'

export async function decodeVideo(bytes, onFrame) {
  const decoder = await createDecoder('mpeg2')
  try {
    for (const unit of splitMpeg2Frames(bytes)) {
      for (const frame of decoder.decode(unit)) onFrame(frame)
    }
    for (const frame of decoder.flush()) onFrame(frame)
  } finally {
    decoder.close()
  }
}
```

Supported names include `ac3`, `eac3`, `aac`, `aac-latm`, `mpeg-audio`, `mp1`, `mp2`, `mp3`, `mpeg2`, `h264`, `avs+` and `avs2`. For AVS2, pass `{ threads: 4 }` or `{ singleThread: true, skipNonReferenceFrames: 'auto' }`. Both AVS2 modules accept `skipNonReferenceFrames: true` to reduce the decoding load. Frame skipping processes every picture header to keep reference-buffer updates in sync and skips pixel reconstruction for disposable pictures. Use `loadDecoder(codec, options)` to share one module among multiple handles. Create a new handle after flushing. A `DecoderError` carries the codec, operation, code and original cause.

The individual codec APIs also expose lower-level controls. AC-3 PCM views are borrowed until the next decode or heap growth. With the low-level AVS2 API call `release()` after processing each frame. Use `copyFrames: true` to keep plane data. See the [codec examples in Chinese](api.md) for the AAC encoder, MPEG-TS demuxer and individual APIs. The demuxer expects 188-byte transport packets and clear streams.

## Build and release

For a Git checkout, install Node.js 22+, Git, Bash, Make and a C/C++ toolchain. Use Emscripten **7.0.5**. Dependencies default to the decoder-wasm directory under the user cache. Set `DECODER_WASM_WORK` to an absolute working directory to override it.

```bash
sdk="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}/emsdk"
git clone --depth 1 --branch 7.0.5 https://github.com/emscripten-core/emsdk.git "$sdk"
"$sdk/emsdk" install 7.0.5
"$sdk/emsdk" activate 7.0.5
source "$sdk/emsdk_env.sh"
npm run setup
npm run build
```

The setup script fetches pinned FFmpeg, davs2 and AVS2 patches. A [local cavs patch](../patches/ffmpeg-cavs-field-padding.patch) accepts zero padding before the expected second-field slice of interlaced AVS+ broadcasts. Run `npm run release` for a clean build and source archive in the working directory. The archive includes all nine compiled modules, the corresponding FFmpeg and patched davs2 sources, build scripts, tests, demo, license texts and notices. To rebuild from an extracted release with the SDK active, run `DECODER_WASM_WORK="$PWD/sources" npm run build` from its root. The developer SDK is installed separately. Attach this archive to the matching GitHub Release so users can obtain the exact codec sources alongside the binaries.

## Tests and benchmarks

- `npm test` runs the Node suite. Tests that require external samples skip when the corresponding inputs are absent.
- `npm ci` installs the pinned Playwright test dependency. Run `npm run test:browser` with Chrome and FFmpeg installed. Set `CHROME_BIN` for a custom executable. The test generates a short MPEG-2 and AC-3 transport stream in memory and exercises playback, pause, seeking and Worker cleanup.
- For raw streams, set `AVS_PLUS_P_ES` (576p), `AVS_PLUS_1080_ES` (1920×1080) or `AVS2_ES` in your shell before running tests or benchmarks. An adjacent AVS+ file with the same stem and the `.yuv` extension enables native comparison. Optionally set `AVS2_FIRST_FRAME_MD5` to a known first-frame checksum.
- For transport streams set any of `AVS_PLUS_P_SAMPLE`, `AVS_PLUS_1080_SAMPLE`, `AVS2_SAMPLE_TS`, `H264_SAMPLE_TS`, `MPEG2_SAMPLE_TS` or `SAMPLE_TS` (both AC-3 and E-AC-3). Run `npm run fixtures` before `npm test`. The default attempts a 576p AVS+ reference. Set `WITH_AVS_REFERENCE=1` to require native reference frames for each supplied AVS+ sample or `0` to skip them. Use `FIXTURES_DIR` to override the generated sample directory.
- Run `npm run benchmark:avs`, `npm run benchmark:avs2` or `npm run benchmark:avs2-single` with the relevant inputs.

## Release checks

With the full sample set, all 28 Node tests passed. AVS+ output matched native FFmpeg byte for byte for 54 frames at 576p and 60 frames at 1080i. The first 4K 10-bit AVS2 frame matched the native libdavs2 checksum. All 767 frames from a separate 1080i stream with field padding matched native YUV checksums. Chrome rendered all three original streams. HDR display output still needs verification.
