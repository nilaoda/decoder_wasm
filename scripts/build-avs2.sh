#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
DAVS2_SRC="${DAVS2_SRC:-$WORK_DIR/davs2-avs2}"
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

if ! command -v em++ >/dev/null 2>&1; then
  echo "em++ not found. Activate Emscripten (source emsdk_env.sh) or set EMSDK_DIR." >&2
  exit 1
fi
if [ ! -f "$DAVS2_SRC/source/davs2.h" ] || [ ! -f "$DAVS2_SRC/build/linux/configure" ]; then
  echo "davs2 source not found at $DAVS2_SRC." >&2
  echo "Run 'npm run setup' or set DAVS2_SRC to a patched davs2 source tree." >&2
  exit 1
fi
if ! grep -q "__EMSCRIPTEN__" "$DAVS2_SRC/source/common/osdep.h" ||
   ! grep -q "can_advance_past_skipped" "$DAVS2_SRC/source/common/davs2.cc" ||
   ! grep -q "DAVS2_DPB_ALLOC_FAILED" "$DAVS2_SRC/source/davs2.h" ||
   ! grep -q "interpolate_2d_wasm" "$DAVS2_SRC/source/common/mc.cc"; then
  echo "DAVS2_SRC needs the latest WASM patches. Run 'npm run setup' or apply patches/davs2-wasm.patch and patches/davs2-dpb.patch" >&2
  echo "after the FFmpegSharedLibraries davs2-10bit patches (see README)." >&2
  exit 1
fi

DAVS2_SRC="$(cd "$DAVS2_SRC" && pwd)"
cd "$DAVS2_SRC/build/linux"
if [ "${FORCE_DAVS2_REBUILD:-0}" = "1" ] || [ ! -f config.mak ]; then
  [ "${FORCE_DAVS2_REBUILD:-0}" = "1" ] && make clean >/dev/null 2>&1 || true
  CC=em++ AR=emar RANLIB=emranlib ./configure \
    --host=wasm32-unknown-linux-gnu \
    --disable-asm --disable-cli --disable-opencl --disable-lto --bit-depth=10 \
    --extra-cflags="-msimd128 -O3 -DARCH_AARCH64=1 -pthread -ffile-prefix-map=$DAVS2_SRC=." \
    --extra-ldflags="-O3 -msimd128 -pthread" > configure.out 2>&1
fi
make lib-static -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)" > make.log 2>&1

mkdir -p "$ROOT/dist"
em++ "$ROOT/src/avs2_wasm.cpp" \
  --js-library "$ROOT/src/avs2-refresh.js" \
  -I"$DAVS2_SRC/source" \
  "$DAVS2_SRC/build/linux/libdavs2.a" \
  -O3 -msimd128 -pthread -Wl,--gc-sections \
  -ffile-prefix-map="$DAVS2_SRC=." -ffile-prefix-map="$ROOT=." \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createAvs2DecoderModule \
  -sENVIRONMENT=node,web,worker \
  -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sMEMORY_GROWTH_GEOMETRIC_CAP=16MB \
  -sINITIAL_MEMORY=64MB \
  -sMAXIMUM_MEMORY=3072MB \
  -sSTACK_SIZE=2MB \
  -sPTHREAD_POOL_SIZE=8 \
  -sDEFAULT_PTHREAD_STACK_SIZE=1MB \
  -sPTHREAD_POOL_SIZE_STRICT=0 \
  -sNO_EXIT_RUNTIME=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_avs2w_create","_avs2w_destroy","_avs2w_input","_avs2w_send","_avs2w_receive","_avs2w_flush","_avs2w_release","_avs2w_plane","_avs2w_width","_avs2w_height","_avs2w_plane_width","_avs2w_plane_height","_avs2w_stride","_avs2w_bit_depth","_avs2w_bytes_per_sample","_avs2w_pts","_avs2w_pic_type","_avs2w_colour_description","_avs2w_colour_primaries","_avs2w_transfer_characteristics","_avs2w_matrix_coefficients","_avs2w_sample_range","_avs2w_refresh"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAPU8"]' \
  -o "$ROOT/dist/avs2_decoder.js"

node "$ROOT/scripts/compress-wasm.mjs" "$ROOT/dist/avs2_decoder.wasm"
ls -lh "$ROOT/dist/avs2_decoder.js" "$ROOT/dist/avs2_decoder.wasm.gz"
