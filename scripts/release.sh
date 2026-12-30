#!/usr/bin/env bash
# Stage the exact source trees before compilation adds generated files.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
work="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
mkdir -p "$work"
work="$(cd "$work" && pwd)"
export EMSDK_DIR="${EMSDK_DIR:-$work/emsdk}"
if [ -x "$EMSDK_DIR/upstream/emscripten/emcc" ]; then
  export PATH="$EMSDK_DIR/upstream/emscripten:$PATH"
fi
if ! emcc --version | grep -Eq ' 7\.0\.5( |$)'; then
  echo "Release builds require Emscripten 7.0.5" >&2
  exit 1
fi

stage="$(mktemp -d "$work/release.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
export COPYFILE_DISABLE=1
# Avoid recording local account names in release archive headers.
if [[ "$(tar --version)" == *bsdtar* ]]; then
  owner=(--uid 0 --gid 0 --uname root --gname root --no-xattrs --no-acls --no-fflags)
else
  owner=(--owner=0 --group=0 --numeric-owner)
fi
export DECODER_WASM_WORK="$stage/sources"
unset FFMPEG_AAC_DEC_BUILD FFMPEG_MPA_BUILD
unset FFMPEG_SRC FFMPEG_BUILD FFMPEG_AVS_SRC FFMPEG_AVS_BUILD FFMPEG_AAC_SRC FFMPEG_AAC_BUILD
unset FFMPEG_H264_BUILD FFMPEG_MPEG2_BUILD DAVS2_SRC DAVS2_SINGLE_SRC
unset AVS2_ES AVS_PLUS_P_ES AVS_PLUS_1080_ES AVS2_FIRST_FRAME_MD5
unset FFMPEG_TAG FFMPEG_MASTER_REF FFMPEG_SHARED_LIBS_REF DAVS2_REF
unset FFMPEG_REPO FFMPEG_SHARED_LIBS_REPO DAVS2_REPO

mkdir -p "$stage/player" "$stage/src" "$stage/scripts" "$stage/patches"
cp player/*.{js,ts} "$stage/player/"
cp src/*.{c,cpp,js} "$stage/src/"
cp scripts/*.{mjs,sh} "$stage/scripts/"
cp patches/davs2-wasm.patch patches/davs2-dpb.patch patches/davs2-single.patch patches/ffmpeg-cavs-field-padding.patch "$stage/patches/"
cp package.json package-lock.json "$stage/"
mkdir -p "$stage/docs" "$stage/demo/vendor" "$stage/test" "$stage/LICENSES"
cp docs/*.md "$stage/docs/"
cp demo/*.{js,html,css} demo/favicon.svg demo/manifest.webmanifest demo/icon-{192,512}.png "$stage/demo/"
cp demo/vendor/{mpegts.js,README.md,LICENSE-mpegts.txt} "$stage/demo/vendor/"
cp test/*.mjs "$stage/test/"
cp LICENSES/COPYING.* "$stage/LICENSES/"
cp LICENSE README.md README.en.md THIRD_PARTY_NOTICES.md coi-sw.js "$stage/"
bash "$stage/scripts/setup-dependencies.sh"
for dep in ffmpeg-9.0.2 ffmpeg-master; do
  rm -rf "$stage/sources/$dep/.git"
done
tar "${owner[@]}" -cf "$stage/release.tar" -C "$stage" sources/ffmpeg-9.0.2 sources/ffmpeg-master sources/davs2-avs2
npm --prefix "$stage" run build

FIXTURES_DIR="$stage/empty" npm --prefix "$stage" test
tar "${owner[@]}" -rf "$stage/release.tar" -C "$stage" src scripts patches dist player demo docs test LICENSES \
  LICENSE README.md README.en.md THIRD_PARTY_NOTICES.md coi-sw.js package.json package-lock.json
gzip -n "$stage/release.tar"
output="$work/decoder-wasm-$(node -p "require('./package.json').version").tar.gz"
mv "$stage/release.tar.gz" "$output"
DECODER_WASM_WORK="$work" npm --prefix "$stage" run package:sdk
echo "Release: $output"
