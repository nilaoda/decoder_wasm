// Splits a raw AVS+/AVS1-P16 elementary stream into access units suitable for
// AvsPlusDecoder.send(). Each returned frame starts at a picture start code, or
// at the sequence/extension header immediately preceding it.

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

const PREFIX_CODES = new Set([0xb0, 0xb1, 0xb2, 0xb5, 0xb7])
const PICTURE_CODES = new Set([0xb3, 0xb6])

export function splitAvsFrames(bytes) {
  const input = toUint8Array(bytes)
  const tokens = []
  for (let i = 0; i + 3 < input.length; i++) {
    if (input[i] === 0 && input[i + 1] === 0 && input[i + 2] === 1) {
      tokens.push({ offset: i, code: input[i + 3] })
      i += 3
    }
  }

  const frames = []
  let frameStart = 0
  let hasPicture = false
  let pendingPrefix = -1

  for (const token of tokens) {
    if (PREFIX_CODES.has(token.code)) {
      if (hasPicture && pendingPrefix < 0 && token.offset > frameStart) {
        pendingPrefix = token.offset
      }
      continue
    }
    if (!PICTURE_CODES.has(token.code)) {
      continue
    }
    if (hasPicture) {
      const nextStart = pendingPrefix >= 0 ? pendingPrefix : token.offset
      if (nextStart > frameStart) {
        frames.push(input.subarray(frameStart, nextStart))
      }
      frameStart = nextStart
      pendingPrefix = -1
    }
    hasPicture = true
  }

  if (hasPicture) {
    const end = pendingPrefix >= 0 ? pendingPrefix : input.length
    if (end > frameStart) {
      frames.push(input.subarray(frameStart, end))
    }
  }
  return frames
}
