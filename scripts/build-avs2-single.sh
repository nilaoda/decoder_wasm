#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
DAVS2_SRC="${DAVS2_SRC:-$WORK_DIR/davs2-avs2}"
# A separate build tree is used so the existing pthread build in davs2-avs2 is
# never reconfigured or its object files overwritten.
DAVS2_SINGLE_SRC="${DAVS2_SINGLE_SRC:-$WORK_DIR/davs2-avs2-single}"
EMSDK_DIR="${EMSDK_DIR:-$WORK_DIR/emsdk}"
FORCE_REBUILD="${FORCE_DAVS2_SINGLE_REBUILD:-${FORCE_DAVS2_REBUILD:-0}}"

if ! command -v em++ >/dev/null 2>&1 && [ -d "$EMSDK_DIR" ]; then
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
# These shared sources are copied as-is before applying the single-thread patch.
if [ "$DAVS2_SINGLE_SRC" = "$WORK_DIR/davs2-avs2-single" ]; then
  for file in common.h mc.cc deblock.cc davs2.cc decoder.cc frame.cc; do
    if [ -f "$DAVS2_SINGLE_SRC/source/common/$file" ] &&
       ! cmp -s "$DAVS2_SRC/source/common/$file" "$DAVS2_SINGLE_SRC/source/common/$file"; then
      FORCE_REBUILD=1
      break
    fi
  done
fi
if [ "$FORCE_REBUILD" = "1" ] || [ ! -f "$DAVS2_SINGLE_SRC/source/davs2.h" ]; then
  rm -rf "$DAVS2_SINGLE_SRC"
  cp -R "$DAVS2_SRC" "$DAVS2_SINGLE_SRC"
  rm -rf "$DAVS2_SINGLE_SRC/.git"
  (cd "$DAVS2_SINGLE_SRC/build/linux" && make distclean >/dev/null 2>&1 || true)
  rm -f "$DAVS2_SINGLE_SRC/build/linux/config.mak" \
        "$DAVS2_SINGLE_SRC/build/linux/config.h" \
        "$DAVS2_SINGLE_SRC/build/linux/davs2_config.h"
fi
DAVS2_SINGLE_SRC="$(cd "$DAVS2_SINGLE_SRC" && pwd)"

# A synchronous decoder cannot wait for another worker to release DPB space.
SINGLE_PATCH="$ROOT/patches/davs2-single.patch"
if ! git -C "$DAVS2_SINGLE_SRC" apply --reverse --check "$SINGLE_PATCH" 2>/dev/null; then
  git -C "$DAVS2_SINGLE_SRC" apply "$SINGLE_PATCH"
  FORCE_REBUILD=1
fi

cd "$DAVS2_SINGLE_SRC/build/linux"
if [ "$FORCE_REBUILD" = "1" ] || [ ! -f config.mak ]; then
  [ "$FORCE_REBUILD" = "1" ] && make clean >/dev/null 2>&1 || true
  CC=em++ AR=emar RANLIB=emranlib ./configure \
    --host=wasm32-unknown-linux-gnu \
    --disable-asm --disable-cli --disable-opencl --enable-lto --disable-thread --bit-depth=10 \
    --extra-cflags="-msimd128 -O3 -DARCH_AARCH64=1 -ffile-prefix-map=$DAVS2_SINGLE_SRC=." \
    --extra-ldflags="-O3 -msimd128" > configure.out 2>&1
fi
make lib-static -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 4)" > make.log 2>&1

mkdir -p "$ROOT/dist"
em++ "$ROOT/src/avs2_wasm.cpp" \
  --js-library "$ROOT/src/avs2-refresh.js" \
  -I"$DAVS2_SINGLE_SRC/source" \
  "$DAVS2_SINGLE_SRC/build/linux/libdavs2.a" \
  -O3 -msimd128 -flto -Wl,--gc-sections \
  -ffile-prefix-map="$DAVS2_SINGLE_SRC=." -ffile-prefix-map="$ROOT=." \
  -sMODULARIZE=1 \
  -sEXPORT_ES6=1 \
  -sEXPORT_NAME=createAvs2SingleDecoderModule \
  -sENVIRONMENT=node,web,worker \
  -sFILESYSTEM=0 \
  -sALLOW_MEMORY_GROWTH=1 \
  -sMEMORY_GROWTH_GEOMETRIC_CAP=16MB \
  -sINITIAL_MEMORY=64MB \
  -sMAXIMUM_MEMORY=3072MB \
  -sSTACK_SIZE=2MB \
  -sNO_EXIT_RUNTIME=1 \
  -sASSERTIONS=0 \
  -sEXPORTED_FUNCTIONS='["_malloc","_free","_avs2w_create","_avs2w_destroy","_avs2w_input","_avs2w_send","_avs2w_receive","_avs2w_flush","_avs2w_release","_avs2w_plane","_avs2w_width","_avs2w_height","_avs2w_plane_width","_avs2w_plane_height","_avs2w_stride","_avs2w_bit_depth","_avs2w_bytes_per_sample","_avs2w_pts","_avs2w_pic_type","_avs2w_colour_description","_avs2w_colour_primaries","_avs2w_transfer_characteristics","_avs2w_matrix_coefficients","_avs2w_sample_range","_avs2w_refresh"]' \
  -sEXPORTED_RUNTIME_METHODS='["HEAPU8"]' \
  -o "$ROOT/dist/avs2_single_decoder.js"

node "$ROOT/scripts/compress-wasm.mjs" "$ROOT/dist/avs2_single_decoder.wasm"
ls -lh "$ROOT/dist/avs2_single_decoder.js" "$ROOT/dist/avs2_single_decoder.wasm.gz"
