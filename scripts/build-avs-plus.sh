#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
# Upstream FFmpeg source with the mainline cavs decoder (AVS1-P2/P16
# Broadcasting profile / AVS+ support).
FFMPEG_SRC="${FFMPEG_AVS_SRC:-$WORK_DIR/ffmpeg-master}"
FFMPEG_BUILD="${FFMPEG_AVS_BUILD:-$WORK_DIR/build/ffmpeg-master-avs}"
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
if [ ! -f "$FFMPEG_SRC/libavcodec/cavsdec.c" ] || [ ! -f "$FFMPEG_SRC/libavcodec/cavs.c" ]; then
  echo "FFmpeg source with cavs decoder not found at $FFMPEG_SRC." >&2
  echo "Run 'npm run setup' or set FFMPEG_AVS_SRC to an FFmpeg master checkout" >&2
  echo "that includes AVS1-P16 (Broadcasting profile) support in libavcodec/cavsdec.c." >&2
  exit 1
fi
if ! grep -q "AV_PROFILE_CAVS_BROADCASTING" "$FFMPEG_SRC/libavcodec/cavsdec.c"; then
  echo "FFmpeg source at $FFMPEG_SRC does not support AVS+ (AVS1-P16 Broadcasting profile)." >&2
  echo "Run 'npm run setup' to fetch the pinned FFmpeg master commit." >&2
  exit 1
fi

if [ "$FFMPEG_SRC" = "$WORK_DIR/ffmpeg-master" ] &&
   ! git -C "$FFMPEG_SRC" apply --reverse --check "$ROOT/patches/ffmpeg-cavs-field-padding.patch" 2>/dev/null; then
  echo "Run npm run setup to apply the AVS+ field padding patch." >&2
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
    --enable-decoder=cavs \
    --disable-avdevice --disable-avfilter --disable-swscale --disable-swresample --disable-avformat \
    --disable-zlib --disable-bzlib --disable-lzma --disable-iconv --disable-sdl2 \
    --disable-debug --disable-pthreads --disable-w32threads --disable-os2threads \
    --extra-cflags="-O3 -ffunction-sections -fdata-sections" \
    --extra-ldflags="-O3" > configure.log 2>&1
fi
# An existing build may predate the compatibility patch.
if [ -f "$FFMPEG_BUILD/Makefile" ]; then
  cd "$FFMPEG_BUILD"
  emmake make -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)" > make.log 2>&1
fi

mkdir -p "$ROOT/dist"
emcc "$ROOT/src/avs_plus_wasm.c" \
  -I"$FFMPEG_SRC" -I"$FFMPEG_BUILD" \
  "$FFMPEG_BUILD/libavcodec/libavcodec.a" \
  "$FFMPEG_BUILD/libavutil/libavutil.a" \
  -lm -O3 -Wl,--gc-sections \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createAvsPlusDecoderModule \
  -sENVIRONMENT=node,web,worker \
  -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sINITIAL_MEMORY=32MB \
  -sMAXIMUM_MEMORY=1024MB \
  -sSTACK_SIZE=1MB \
  -sNO_EXIT_RUNTIME=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_avsw_create","_avsw_destroy","_avsw_input","_avsw_send","_avsw_receive","_avsw_output","_avsw_width","_avsw_height","_avsw_interlaced","_avsw_top_field_first","_avsw_repeat_pict","_avsw_pts","_avsw_error_text"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAPU8","UTF8ToString"]' \
  -o "$ROOT/dist/avs_plus_decoder.js"

node "$ROOT/scripts/compress-wasm.mjs" "$ROOT/dist/avs_plus_decoder.wasm"
ls -lh "$ROOT/dist/avs_plus_decoder.js" "$ROOT/dist/avs_plus_decoder.wasm.gz"
