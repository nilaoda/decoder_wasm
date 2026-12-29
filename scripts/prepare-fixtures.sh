#!/usr/bin/env bash
set -euo pipefail

FFMPEG="${FFMPEG_BIN:-ffmpeg}"
FFPROBE="${FFPROBE_BIN:-ffprobe}"
DURATION="${FIXTURE_DURATION:-15}"
WORK_DIR="${DECODER_WASM_WORK:-${XDG_CACHE_HOME:-$HOME/.cache}/decoder-wasm}"
OUT="${FIXTURES_DIR:-$WORK_DIR/fixtures}"

if ! command -v "$FFMPEG" >/dev/null 2>&1; then
  echo "ffmpeg not found. Install ffmpeg or set FFMPEG_BIN." >&2
  exit 1
fi
if [ -n "${SAMPLE_TS:-}${H264_SAMPLE_TS:-}" ] && ! command -v "$FFPROBE" >/dev/null 2>&1; then
  echo "Install ffprobe or set FFPROBE_BIN." >&2
  exit 1
fi
selected=0
for key in SAMPLE_TS H264_SAMPLE_TS MPEG2_SAMPLE_TS AVS2_SAMPLE_TS AVS_PLUS_P_SAMPLE AVS_PLUS_1080_SAMPLE; do
  if [ -n "${!key:-}" ]; then
    if [ ! -f "${!key}" ]; then
      echo "$key must point to a readable media file." >&2
      exit 1
    fi
    selected=1
  fi
done
if [ "$selected" = 0 ]; then
  echo "Set SAMPLE_TS, H264_SAMPLE_TS, MPEG2_SAMPLE_TS, AVS2_SAMPLE_TS, AVS_PLUS_P_SAMPLE or AVS_PLUS_1080_SAMPLE." >&2
  exit 1
fi

mkdir -p "$OUT"

find_index() {
  local codec="$1"
  "$FFPROBE" -v error -select_streams a -show_entries stream=index,codec_name -of csv=p=0 "$SAMPLE_TS" |
    awk -F, -v codec="$codec" '$2 == codec { print $1; exit }'
}

if [ -n "${SAMPLE_TS:-}" ]; then
  for codec in ac3 eac3; do
    idx="$(find_index "$codec")"
    if [ -z "$idx" ]; then
      echo "SAMPLE_TS has no $codec stream" >&2
      exit 1
    fi
    echo "$codec: stream #$idx"

    # Test fixture: short ES excerpt plus native FFmpeg float PCM reference.
    "$FFMPEG" -y -v error -t "$DURATION" -i "$SAMPLE_TS" -map "0:$idx" -c copy -f "$codec" "$OUT/$codec.bin"
    "$FFMPEG" -y -v error -f "$codec" -i "$OUT/$codec.bin" -c:a pcm_f32le -f f32le "$OUT/$codec.f32"

    # Full-length ES for throughput comparisons against native FFmpeg.
    "$FFMPEG" -y -v error -i "$SAMPLE_TS" -map "0:$idx" -c copy -f "$codec" "$OUT/$codec-full.bin"
  done
fi

if [ -n "${MPEG2_SAMPLE_TS:-}" ] && [ -f "$MPEG2_SAMPLE_TS" ]; then
  "$FFMPEG" -y -v error -t "$DURATION" -i "$MPEG2_SAMPLE_TS" -map 0:v:0 -c copy -f mpeg2video "$OUT/mpeg2.es"
  "$FFMPEG" -y -v error -f mpegvideo -i "$OUT/mpeg2.es" -frames:v "${MPEG2_REF_FRAMES:-12}" -f rawvideo -pix_fmt yuv420p "$OUT/mpeg2.yuv"
else
  echo "Skipping MPEG-2 fixture (set MPEG2_SAMPLE_TS to a TS sample with MPEG-2 video)."
fi

if [ -n "${H264_SAMPLE_TS:-}" ] && [ -f "$H264_SAMPLE_TS" ]; then
  "$FFMPEG" -y -v error -t "$DURATION" -i "$H264_SAMPLE_TS" -map 0:v:0 -c copy -f h264 "$OUT/h264.es"
  "$FFMPEG" -y -v error -f h264 -i "$OUT/h264.es" -frames:v "${H264_REF_FRAMES:-8}" -f rawvideo -pix_fmt yuv420p "$OUT/h264.yuv"
  "$FFPROBE" -v error -f h264 -read_intervals "%+#${H264_REF_FRAMES:-8}" -show_entries frame=interlaced_frame,top_field_first -of json "$OUT/h264.es" > "$OUT/h264-fields.json"
else
  echo "Skipping H.264 fixture (set H264_SAMPLE_TS to a TS sample with H.264 video)."
fi

# Keep an existing ES/reference pair intact if extraction fails.
stage="$(mktemp -d "$OUT/.avs.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
extract_avs() {
  local input="$1" name="$2"
  if [ -z "$input" ]; then return; fi
  "$FFMPEG" -y -v error -t "$DURATION" -i "$input" -map 0:v:0 -c copy -f data "$stage/$name.es"
  test -s "$stage/$name.es"
  local reference="${WITH_AVS_REFERENCE:-auto}"
  if [ "$reference" = auto ] && [ "$name" = avsplus_576 ]; then
    reference=optional
  fi
  if [[ "$name" = avsplus_* && ( "$reference" = 1 || "$reference" = optional ) ]]; then
    # Some FFmpeg builds return success with no output for AVS+ broadcast profiles.
    if ! "$FFMPEG" -y -v fatal -f cavsvideo -i "$stage/$name.es" -pix_fmt yuv420p -f rawvideo "$stage/$name.yuv" || [ ! -s "$stage/$name.yuv" ]; then
      echo "No $name reference frames. Set FFMPEG_BIN to an AVS+ capable FFmpeg or WITH_AVS_REFERENCE=0." >&2
      if [ "$reference" = 1 ]; then return 1; fi
      rm -f "$stage/$name.yuv"
    fi
  fi
  rm -f "$OUT/$name.yuv"
  mv "$stage/$name.es" "$OUT/"
  if [ -f "$stage/$name.yuv" ]; then mv "$stage/$name.yuv" "$OUT/"; fi
}

extract_avs "${AVS2_SAMPLE_TS:-}" avs2_4k
extract_avs "${AVS_PLUS_P_SAMPLE:-}" avsplus_576
extract_avs "${AVS_PLUS_1080_SAMPLE:-}" avsplus_1080
