#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
FFMPEG_AAC_SRC="${FFMPEG_AAC_SRC:-$WORK_DIR/ffmpeg-master}"
FFMPEG_AAC_BUILD="${FFMPEG_AAC_BUILD:-$WORK_DIR/build/ffmpeg-aac-encoder}"
EMSDK_DIR="${EMSDK_DIR:-$WORK_DIR/emsdk}"

if ! command -v emcc >/dev/null 2>&1 && [ -d "$EMSDK_DIR" ]; then
  export EMSDK="$EMSDK_DIR"
  for node_bin in "$EMSDK_DIR"/node/*/bin/node "$EMSDK_DIR"/node/*_64bit/bin/node; do
    if [ -x "$node_bin" ]; then
      export EMSDK_NODE="$node_bin"
      export PATH="$(dirname "$node_bin"):$PATH"
      break
    fi
  done
  for python_bin in "$EMSDK_DIR"/python/*/bin/python3 "$EMSDK_DIR"/python/*_64bit/bin/python3; do
    if [ -x "$python_bin" ]; then
      export EMSDK_PYTHON="$python_bin"
      break
    fi
  done
  export PATH="$EMSDK_DIR:$EMSDK_DIR/upstream/emscripten:$PATH"
fi

if ! command -v emcc >/dev/null 2>&1; then
  echo "emcc not found. Activate Emscripten (source emsdk_env.sh) or set EMSDK_DIR." >&2
  exit 1
fi
if [ ! -f "$FFMPEG_AAC_SRC/configure" ]; then
  echo "FFmpeg master source not found at $FFMPEG_AAC_SRC." >&2
  echo "Run 'npm run setup' or set FFMPEG_AAC_SRC to the FFmpeg master checkout." >&2
  exit 1
fi
if ! grep -q 'AAC_CODER_NMR' "$FFMPEG_AAC_SRC/libavcodec/aacenc.h"; then
  echo "FFmpeg source at $FFMPEG_AAC_SRC does not include the mainline NMR AAC encoder." >&2
  echo "Run 'npm run setup' or update FFMPEG_AAC_SRC." >&2
  exit 1
fi

if [ "${FORCE_FFMPEG_REBUILD:-0}" = "1" ] || [ ! -f "$FFMPEG_AAC_BUILD/libavcodec/libavcodec.a" ] || [ ! -f "$FFMPEG_AAC_BUILD/libavutil/libavutil.a" ]; then
  mkdir -p "$FFMPEG_AAC_BUILD"
  cd "$FFMPEG_AAC_BUILD"
  # Only the native AAC-LC encoder is enabled; ADTS framing is done in the
  # small C bridge so no muxer, demuxer, protocol or filter is built.
  emconfigure "$FFMPEG_AAC_SRC/configure" \
    --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --target-os=none --arch=wasm32 --cpu=wasm32 --enable-cross-compile \
    --disable-asm --disable-inline-asm --disable-x86asm --disable-stripping \
    --disable-programs --disable-doc --disable-network --disable-autodetect \
    --disable-everything --enable-avcodec --enable-avutil \
    --enable-encoder=aac --enable-small \
    --disable-avdevice --disable-avfilter --disable-swscale --disable-swresample --disable-avformat \
    --disable-zlib --disable-bzlib --disable-lzma --disable-iconv --disable-sdl2 \
    --disable-debug --disable-pthreads --disable-w32threads --disable-os2threads \
    --extra-cflags="-Os -ffunction-sections -fdata-sections" \
    --extra-ldflags="-Os" > configure.log 2>&1
  emmake make -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)" > make.log 2>&1
fi

mkdir -p "$ROOT/dist"
emcc "$ROOT/src/aac_encoder_wasm.c" \
  -I"$FFMPEG_AAC_SRC" -I"$FFMPEG_AAC_BUILD" \
  "$FFMPEG_AAC_BUILD/libavcodec/libavcodec.a" \
  "$FFMPEG_AAC_BUILD/libavutil/libavutil.a" \
  -lm \
  -Os -Wl,--gc-sections \
  -sMALLOC=emmalloc \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createAacEncoderModule \
  -sENVIRONMENT=node,web,worker \
  -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=8MB \
  -sMAXIMUM_MEMORY=256MB \
  -sSTACK_SIZE=256KB \
  -sNO_EXIT_RUNTIME=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_aacw_create","_aacw_destroy","_aacw_frame_size","_aacw_sample_rate","_aacw_channels","_aacw_input","_aacw_encode","_aacw_flush","_aacw_receive","_aacw_output","_aacw_output_size","_aacw_error_text"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAPF32","HEAPU8","UTF8ToString"]' \
  -o "$ROOT/dist/aac_encoder.js"

node "$ROOT/scripts/compress-wasm.mjs" "$ROOT/dist/aac_encoder.wasm"
ls -lh "$ROOT/dist/aac_encoder.js" "$ROOT/dist/aac_encoder.wasm.gz"
