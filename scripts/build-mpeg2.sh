#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
FFMPEG_SRC="${FFMPEG_SRC:-$WORK_DIR/ffmpeg-9.0.2}"
FFMPEG_BUILD="${FFMPEG_MPEG2_BUILD:-$WORK_DIR/build/ffmpeg-mpeg2}"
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
if [ ! -f "$FFMPEG_SRC/configure" ]; then
  echo "FFmpeg source not found at $FFMPEG_SRC." >&2
  echo "Run 'npm run setup' or set FFMPEG_SRC to an FFmpeg n9.0.2 checkout." >&2
  exit 1
fi

if [ "${FORCE_FFMPEG_REBUILD:-0}" = "1" ] || [ ! -f "$FFMPEG_BUILD/libavcodec/libavcodec.a" ] || [ ! -f "$FFMPEG_BUILD/libavutil/libavutil.a" ]; then
  mkdir -p "$FFMPEG_BUILD"
  cd "$FFMPEG_BUILD"
  emconfigure "$FFMPEG_SRC/configure" \
    --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm \
    --target-os=none --arch=wasm32 --cpu=wasm32 --enable-cross-compile \
    --disable-asm --disable-inline-asm --disable-x86asm --disable-stripping \
    --disable-programs --disable-doc --disable-network --disable-autodetect \
    --disable-everything --enable-avcodec --enable-avutil \
    --enable-decoder=mpeg2video --enable-small \
    --disable-avdevice --disable-avfilter --disable-swscale --disable-swresample --disable-avformat \
    --disable-zlib --disable-bzlib --disable-lzma --disable-iconv --disable-sdl2 \
    --disable-debug --disable-pthreads --disable-w32threads --disable-os2threads \
    --extra-cflags="-Os -ffunction-sections -fdata-sections" \
    --extra-ldflags="-Os" > configure.log 2>&1
  emmake make -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)" > make.log 2>&1
fi

mkdir -p "$ROOT/dist"
emcc "$ROOT/src/mpeg2_wasm.c" \
  -I"$FFMPEG_SRC" -I"$FFMPEG_BUILD" \
  "$FFMPEG_BUILD/libavcodec/libavcodec.a" \
  "$FFMPEG_BUILD/libavutil/libavutil.a" \
  -lm -Os -Wl,--gc-sections \
  -sMALLOC=emmalloc \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createMpeg2DecoderModule \
  -sENVIRONMENT=node,web,worker \
  -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=8MB \
  -sMAXIMUM_MEMORY=256MB \
  -sSTACK_SIZE=256KB \
  -sNO_EXIT_RUNTIME=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_mpeg2w_create","_mpeg2w_destroy","_mpeg2w_input","_mpeg2w_send","_mpeg2w_receive","_mpeg2w_output","_mpeg2w_width","_mpeg2w_height","_mpeg2w_interlaced","_mpeg2w_top_field_first","_mpeg2w_repeat_pict","_mpeg2w_pts","_mpeg2w_error_text"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAPU8","UTF8ToString"]' \
  -o "$ROOT/dist/mpeg2_decoder.js"

node "$ROOT/scripts/compress-wasm.mjs" "$ROOT/dist/mpeg2_decoder.wasm"
ls -lh "$ROOT/dist/mpeg2_decoder.js" "$ROOT/dist/mpeg2_decoder.wasm.gz"
