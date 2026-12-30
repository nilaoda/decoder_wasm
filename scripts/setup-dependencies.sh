#!/usr/bin/env bash
# Download and patch the source trees used by the build scripts.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"

FFMPEG_REPO="${FFMPEG_REPO:-https://github.com/FFmpeg/FFmpeg.git}"
FFMPEG_TAG="${FFMPEG_TAG:-n9.0.2}"
FFMPEG_DIR="$WORK_DIR/ffmpeg-9.0.2"
FFMPEG_MASTER_REF="${FFMPEG_MASTER_REF:-d65878e7c9faa64797dcbed7d0a9ba478ac559fe}"
FFMPEG_MASTER_DIR="$WORK_DIR/ffmpeg-master"

SHARED_LIBS_REPO="${FFMPEG_SHARED_LIBS_REPO:-https://github.com/nilaoda/FFmpegSharedLibraries.git}"
SHARED_LIBS_REF="${FFMPEG_SHARED_LIBS_REF:-6fba3b319f74fbdef0829db5ea4ada41565a8495}"
SHARED_LIBS_DIR="$WORK_DIR/FFmpegSharedLibraries"

DAVS2_REPO="${DAVS2_REPO:-https://github.com/xatabhk/davs2-10bit.git}"
DAVS2_REF="${DAVS2_REF:-21d64c8f8e36af71fc7a488cd6f789c86cdd1200}"
DAVS2_BASE_DIR="$WORK_DIR/davs2-10bit"
DAVS2_PATCHED_DIR="$WORK_DIR/davs2-avs2"

mkdir -p "$WORK_DIR"

fetch_git_ref() {
  local dir="$1" url="$2" ref="$3"
  if [ ! -d "$dir/.git" ]; then
    mkdir -p "$dir"
    git -C "$dir" init -q
    git -C "$dir" remote add origin "$url"
  fi
  git -C "$dir" fetch --depth 1 "$url" "$ref"
  if [ "$dir" = "$SHARED_LIBS_DIR" ]; then
    git -C "$dir" sparse-checkout set patches/davs2-10bit
  fi
  git -C "$dir" checkout -f -q --detach FETCH_HEAD
}

apply_patch() {
  local dir="$1" patch_file="$2"
  if ! git -C "$dir" apply --check --recount --ignore-space-change --ignore-whitespace "$patch_file" 2>/dev/null; then
    patch -d "$dir" -p1 --batch --forward -l < "$patch_file"
  else
    git -C "$dir" apply --recount --ignore-space-change --ignore-whitespace "$patch_file"
  fi
}

echo "==> FFmpeg $FFMPEG_TAG -> $FFMPEG_DIR"
fetch_git_ref "$FFMPEG_DIR" "$FFMPEG_REPO" "$FFMPEG_TAG"
if [ "$FFMPEG_TAG" = n9.0.2 ] && [ "$(git -C "$FFMPEG_DIR" rev-parse HEAD)" != 946fcce07b6dcd0331c8cc609192aeff5e1924f8 ]; then
  echo "Unexpected FFmpeg n9.0.2 revision" >&2
  exit 1
fi

echo "==> FFmpeg master ($FFMPEG_MASTER_REF) for upstream AVS+ cavs decoder and AAC encoder -> $FFMPEG_MASTER_DIR"
fetch_git_ref "$FFMPEG_MASTER_DIR" "$FFMPEG_REPO" "$FFMPEG_MASTER_REF"
apply_patch "$FFMPEG_MASTER_DIR" "$ROOT/patches/ffmpeg-cavs-field-padding.patch"

echo "==> FFmpegSharedLibraries ($SHARED_LIBS_REF) -> $SHARED_LIBS_DIR"
fetch_git_ref "$SHARED_LIBS_DIR" "$SHARED_LIBS_REPO" "$SHARED_LIBS_REF"

echo "==> davs2-10bit ($DAVS2_REF) -> $DAVS2_BASE_DIR"
fetch_git_ref "$DAVS2_BASE_DIR" "$DAVS2_REPO" "$DAVS2_REF"

echo "==> patched AVS2 source -> $DAVS2_PATCHED_DIR"
rm -rf "$DAVS2_PATCHED_DIR"
cp -R "$DAVS2_BASE_DIR" "$DAVS2_PATCHED_DIR"
rm -rf "$DAVS2_PATCHED_DIR/.git"
DAVS2_PATCHES="$SHARED_LIBS_DIR/patches/davs2-10bit"
for patch_file in \
  0001-enable-10bit-build-and-propagate-frame-packet-position.patch \
  0002-x86-build-avx-codepaths-as-dispatch-only.patch \
  0004-export-sequence-display-color-description.patch \
  0005-x86-10bit-motion-compensation.patch \
  0006-preprocess-buffered-bitstream-on-eof.patch; do
  apply_patch "$DAVS2_PATCHED_DIR" "$DAVS2_PATCHES/$patch_file"
done
for patch_file in "$DAVS2_PATCHES"/aarch64/000*.patch; do
  apply_patch "$DAVS2_PATCHED_DIR" "$patch_file"
done
apply_patch "$DAVS2_PATCHED_DIR" "$ROOT/patches/davs2-wasm.patch"
apply_patch "$DAVS2_PATCHED_DIR" "$ROOT/patches/davs2-dpb.patch"
# davs2 embeds the wall clock in its version banner. Identify the source
# revision instead so identical builds do not differ by build time.
revision="$(git -C "$DAVS2_BASE_DIR" rev-parse --short=12 HEAD)"
sed -i.bak "s/^BUILD_TIME=.*/BUILD_TIME='source $revision'/" "$DAVS2_PATCHED_DIR/version.sh"
rm -f "$DAVS2_PATCHED_DIR/version.sh.bak" "$DAVS2_PATCHED_DIR/source/common/davs2.cc.orig"

cat <<EOF
Sources are ready under: $WORK_DIR

Build the WASM modules with:
  npm run build:ac3
  npm run build:avs-plus
  npm run build:mpeg2
  npm run build:avs2
  npm run build:avs2-single
  npm run build:h264
  npm run build:aac-encoder

If Emscripten is not already on PATH, install emsdk into $WORK_DIR/emsdk
(see README) or set EMSDK_DIR to an existing emsdk installation.
EOF
