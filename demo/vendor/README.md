# Vendored third-party files

## mpegts.js 1.8.2

- Source: https://github.com/xqq/mpegts.js (npm package `mpegts.js@1.8.2`)
- License: Apache-2.0 (see `LICENSE-mpegts.txt`)
- Local patches:
  1. Recognize DVB private AC-3/E-AC-3 descriptors (descriptor tags 0x6A/0x7A) in addition to ATSC stream types 0x81/0x87.
  2. Honor `hasAudio: false` for TS streams so video-only playback works when the browser cannot decode AC-3/E-AC-3 via MSE (also wired into TSDemuxer setup and read via `_hasAudioFlagOverrided` / `_hasAudio`, because this plain setter-only property has no getter).
  3. Fix the minified worker dependency regex so parameter names like `$` work with `enableWorker: true`.
