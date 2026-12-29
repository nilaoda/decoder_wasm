#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
FFMPEG_SRC="${FFMPEG_SRC:-$WORK_DIR/ffmpeg-9.0.2}"
case "${1:-ac3}" in
  ac3)
    name=ac3
    decoders=eac3
    factory=createAc3DecoderModule
    FFMPEG_BUILD="${FFMPEG_BUILD:-$WORK_DIR/build/ffmpeg-eac3}"
    ;;
  aac)
    name=aac
    decoders=aac,aac_latm
    factory=createAacDecoderModule
    FFMPEG_BUILD="${FFMPEG_AAC_DEC_BUILD:-$WORK_DIR/build/ffmpeg-aac-decoder}"
    ;;
  mpeg_audio)
    name=mpeg_audio
    decoders=mp1float,mp2float,mp3float
    factory=createMpegAudioDecoderModule
    FFMPEG_BUILD="${FFMPEG_MPA_BUILD:-$WORK_DIR/build/ffmpeg-mpeg-audio}"
    ;;
  *) echo "Expected ac3, aac or mpeg_audio" >&2; exit 1 ;;
esac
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
    --enable-decoder="$decoders" --enable-small \
    --disable-avdevice --disable-avfilter --disable-swscale --disable-swresample --disable-avformat \
    --disable-zlib --disable-bzlib --disable-lzma --disable-iconv --disable-sdl2 \
    --disable-debug --disable-pthreads --disable-w32threads --disable-os2threads \
    --extra-cflags="-Os -ffunction-sections -fdata-sections" \
    --extra-ldflags="-Os" > configure.log 2>&1
  emmake make -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)" > make.log 2>&1
fi

mkdir -p "$ROOT/dist"
emcc "$ROOT/src/ac3_wasm.c" \
  -I"$FFMPEG_SRC" -I"$FFMPEG_BUILD" \
  "$FFMPEG_BUILD/libavcodec/libavcodec.a" \
  "$FFMPEG_BUILD/libavutil/libavutil.a" \
  -lm \
  -Os -Wl,--gc-sections \
  -sMALLOC=emmalloc \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME="$factory" \
  -sENVIRONMENT=node,web,worker \
  -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=8MB \
  -sMAXIMUM_MEMORY=256MB \
  -sSTACK_SIZE=256KB \
  -sNO_EXIT_RUNTIME=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_ac3w_create","_ac3w_destroy","_ac3w_input","_ac3w_decode","_ac3w_flush","_ac3w_output","_ac3w_channels","_ac3w_sample_rate","_ac3w_samples","_ac3w_error_text"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAPF32","HEAPU8","UTF8ToString"]' \
  -o "$ROOT/dist/${name}_decoder.js"

node "$ROOT/scripts/compress-wasm.mjs" "$ROOT/dist/${name}_decoder.wasm"
ls -lh "$ROOT/dist/${name}_decoder.js" "$ROOT/dist/${name}_decoder.wasm.gz"
