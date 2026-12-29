// Splits a raw MPEG-1/MPEG-2 video elementary stream into access units.
// A frame starts at a picture start code (0x00); after one or more slice start
// codes (0x01..0xAF), the next non-slice start code (next picture, sequence
// header, GOP, sequence end, ...) terminates the previous frame, matching the
// frame-end scan used by FFmpeg's mpegvideo parser.

const PICTURE_START_CODE = 0x00
const SLICE_MIN_START_CODE = 0x01
const SLICE_MAX_START_CODE = 0xaf

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes)
  }
  throw new TypeError('ES data must be an ArrayBuffer or ArrayBufferView')
}

function isSliceStartCode(code) {
  return code >= SLICE_MIN_START_CODE && code <= SLICE_MAX_START_CODE
}

export function splitMpeg2Frames(bytes) {
  const input = toUint8Array(bytes)
  const frames = []
  let frameStart = 0
  let inPicture = false
  let hasSlice = false
  let seenSequenceHeader = false

  let offset = 0
  while (offset + 3 < input.length) {
    if (!(input[offset] === 0 && input[offset + 1] === 0 && input[offset + 2] === 1)) {
      offset += 1
      continue
    }
    const code = input[offset + 3]
    if (isSliceStartCode(code)) {
      if (inPicture) {
        hasSlice = true
      }
      offset += 4
      continue
    }
    if (inPicture && hasSlice) {
      if (seenSequenceHeader && offset > frameStart) {
        frames.push(input.subarray(frameStart, offset))
      }
      frameStart = offset
      inPicture = false
      hasSlice = false
    }
    if (code === 0xb3) {
      seenSequenceHeader = true
    } else if (code === PICTURE_START_CODE) {
      inPicture = true
      hasSlice = false
    }
    offset += 4
  }

  if (seenSequenceHeader && inPicture && hasSlice && frameStart < input.length) {
    frames.push(input.subarray(frameStart))
  }
  return frames
}
