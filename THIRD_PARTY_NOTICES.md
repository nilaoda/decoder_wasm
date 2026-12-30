# Third-party notices

Overall project license: GNU General Public License v3.0 (GPL-3.0); see `LICENSE`.

## Emscripten runtime and SIMDe compatibility headers

- Project: https://emscripten.org/
- Components used: Emscripten runtime/JS glue emitted into `dist/*.js`, and SIMDe NEON compatibility headers used when compiling the AVS2 module
- License: MIT or University of Illinois/NCSA Open Source License; license text in `LICENSES/COPYING.Emscripten.txt`
- SIMDe: MIT, see `LICENSES/COPYING.SIMDe.txt`. [Emscripten 7.0.5 arm_neon.h](https://github.com/emscripten-core/emscripten/blob/7.0.5/system/include/compat/arm_neon.h) embeds SIMDe revision `71fd833d9666141edcd1d3c109a80e228303d8d7`.
- The third-party codecs linked into each WASM binary retain their own licenses listed below.

## FFmpeg 9.0.2

- Project: https://ffmpeg.org/
- Source used: FFmpeg n9.0.2
- Component used: `libavcodec` `eac3` decoder (also decodes AC-3) and required `libavutil` support
- License: LGPL-2.1-or-later (built without `--enable-gpl`); license text in `LICENSES/COPYING.LGPLv2.1`
- Built with Emscripten and linked statically into `dist/ac3_decoder.wasm.gz`

The same FFmpeg n9.0.2 source and LGPL-2.1-or-later terms apply to the following standalone builds from `scripts/build-ac3.sh`:

- `dist/aac_decoder.wasm.gz` uses the AAC and AAC-LATM decoders.
- `dist/mpeg_audio_decoder.wasm.gz` uses the floating-point MP1, MP2 and MP3 decoders.

## AAC-LC encoder (FFmpeg master)

- Project: https://ffmpeg.org/
- Source used: FFmpeg master commit d65878e7c9faa64797dcbed7d0a9ba478ac559fe
- Component used: `libavcodec` `aac` encoder (AAC-LC; default NMR coder in this master snapshot) and required `libavutil` support
- License: LGPL-2.1-or-later (built without `--enable-gpl`); license text in `LICENSES/COPYING.LGPLv2.1`
- Build: `scripts/build-aac-encoder.sh` (`--disable-everything --enable-encoder=aac --disable-asm --disable-pthreads`, `-Os`); ADTS framing is produced by `src/aac_encoder_wasm.c`, linked statically into `dist/aac_encoder.wasm.gz`
- Note: AAC encoding is subject to patent pool licensing in various jurisdictions. This project's GPL-3.0 license and FFmpeg's LGPL license do not grant any AAC patent license; redistributors should evaluate patent obligations independently.

## AVS+ (cavs / AVS1-P16) decoder

- Project: https://ffmpeg.org/
- Source used: FFmpeg master commit d65878e7c9faa64797dcbed7d0a9ba478ac559fe
- Component used: `libavcodec` `cavs` decoder, which supports AVS1-P2/P16 (JiZhun and Broadcasting / AVS+ profiles) and required `libavutil` support
- License: LGPL-2.1-or-later (built without `--enable-gpl`); license text in `LICENSES/COPYING.LGPLv2.1`
- Local change: `patches/ffmpeg-cavs-field-padding.patch` accepts zero-byte padding before the second field of AVS+ pictures.
- Built with Emscripten (`--disable-everything --enable-decoder=cavs --disable-asm --disable-pthreads`) and linked statically into `dist/avs_plus_decoder.wasm.gz`

## davs2-10bit (AVS2)

- Project: https://github.com/xatabhk/davs2-10bit (pinned commit 21d64c8f8e36af71fc7a488cd6f789c86cdd1200)
- Original decoder: davs2 (AVS2-P2/IEEE1857.4), VCL/NELVT Peking University
- Patches from FFmpegSharedLibraries `patches/davs2-10bit`:
  - 0001 enable 10-bit build and packet position propagation
  - 0002 x86 AVX codepaths as dispatch-only
  - 0004 export sequence display colour description
  - 0005 x86 10-bit motion compensation
  - 0006 preprocess buffered bitstream on EOF
  - `aarch64/0002..0009`: AArch64 NEON 10-bit primitives (declared GPL-3.0 in `aarch64/README.md`)
- License: davs2 is GPL-2.0-or-later; combined with GPL-3.0 FFmpegSharedLibraries NEON patches, treat the AVS2 WASM module as GPL-3.0 for distribution. See `LICENSES/COPYING.GPLv2`, `LICENSES/COPYING.GPLv3`.
- Project WASM modification: `patches/davs2-wasm.patch` (WASM portability, single-thread fallback, `__EMSCRIPTEN__` CPU/threads hooks, NEON intra dispatch placement fix)
- Buffer allocation: `patches/davs2-dpb.patch` tracks initialized pictures and reports allocation failures.
- Single-thread modification: `patches/davs2-single.patch` preserves reference-list updates for skipped pictures and drains reordered frames without waiting for a separate thread.
- Built with Emscripten (`-msimd128 -pthread -DARCH_AARCH64=1`) and linked statically into `dist/avs2_decoder.wasm.gz`; a single-thread no-pthread variant (`--disable-thread --enable-lto` without `-pthread`) is linked into `dist/avs2_single_decoder.wasm.gz`; both use the SIMDe NEON shim (MIT, bundled with Emscripten) for wasm SIMD.

## H.264 video decoder (FFmpeg 9.0.2)

- Project: https://ffmpeg.org/
- Source used: FFmpeg n9.0.2
- Component used: `libavcodec` `h264` decoder and required `libavutil` support
- License: LGPL-2.1-or-later (built without `--enable-gpl`); license text in `LICENSES/COPYING.LGPLv2.1`
- Built with Emscripten (`--disable-everything --enable-decoder=h264 --enable-small`, `--disable-asm --disable-pthreads`, `-Os`) and linked statically into `dist/h264_decoder.wasm.gz`
- Note: H.264 is subject to patent pool licensing (e.g., Access Advance / Via LA) in various jurisdictions. This project's GPL-3.0 license does not grant any H.264 patent license; redistributors should evaluate patent obligations independently.

## mpegts.js 1.8.2 (demo)

- Project: https://github.com/xqq/mpegts.js
- License: Apache-2.0; license text in `demo/vendor/LICENSE-mpegts.txt`
- Vendored as `demo/vendor/mpegts.js`, patched with three minimal patches:
  - recognize DVB private AC-3/E-AC-3 descriptors (tags 0x6A/0x7A) in TS PMT;
  - honor `hasAudio: false` for TS streams (video-only fallback when MSE lacks AC-3 support);
  - relax the minified worker dependency regex to accept `$` in parameter names.
- Used only by the demo page for general TS playback through MSE; not linked into any WASM module.

## MPEG-2 video decoder (FFmpeg 9.0.2)

- Project: https://ffmpeg.org/
- Source used: FFmpeg n9.0.2
- Component used: `libavcodec` `mpeg2video` decoder and required `libavutil` support
- License: LGPL-2.1-or-later (built without `--enable-gpl`); license text in `LICENSES/COPYING.LGPLv2.1`
- Built with Emscripten (`--disable-everything --enable-decoder=mpeg2video --enable-small`, `-Os`) and linked statically into `dist/mpeg2_decoder.wasm.gz`
