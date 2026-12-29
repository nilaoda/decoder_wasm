#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
work="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
mkdir -p "$work"
stage="$(mktemp -d "$work/sdk.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
export COPYFILE_DISABLE=1
version="$(node -p "require('./package.json').version")"
out="$work/decoder-wasm-sdk-$version.tar.gz"
sdk="$stage/decoder-wasm"
mkdir -p "$sdk"/{dist,src,player,LICENSES}
cp player/*.js player/index.d.ts "$sdk/player/"
cp src/*.js "$sdk/src/"
for module in ac3_decoder aac_decoder mpeg_audio_decoder aac_encoder h264_decoder mpeg2_decoder avs_plus_decoder avs2_decoder avs2_single_decoder; do
  cp "dist/$module.js" "dist/$module.wasm.gz" "$sdk/dist/"
done
cp LICENSE THIRD_PARTY_NOTICES.md "$sdk/"
cp LICENSES/COPYING.* "$sdk/LICENSES/"
cp docs/sdk.md "$sdk/README.md"
echo "export * from './player/index.js'" > "$sdk/index.js"
cp "$sdk/index.js" "$sdk/index.d.ts"
echo "{\"name\":\"decoder-wasm\",\"version\":\"$version\",\"type\":\"module\",\"main\":\"./index.js\",\"types\":\"./index.d.ts\",\"license\":\"GPL-3.0-only\"}" > "$sdk/package.json"
echo "Corresponding source: decoder-wasm-$version.tar.gz, distributed alongside this SDK." > "$sdk/SOURCE.txt"
if [[ "$(tar --version)" == *bsdtar* ]]; then
  owner=(--uid 0 --gid 0 --uname root --gname root --no-xattrs --no-acls --no-fflags)
else
  owner=(--owner=0 --group=0 --numeric-owner)
fi
tar "${owner[@]}" -czf "$stage/sdk.tar.gz" -C "$stage" decoder-wasm
mv "$stage/sdk.tar.gz" "$out"
echo "SDK: $out"
