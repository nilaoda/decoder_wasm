export function dpbAllocationError() {
  const error = new Error('Insufficient memory for the AVS2 decoded picture buffer')
  error.code = 'AVS2_DPB_ALLOC_FAILED'
  return error
}

// Splits a raw AVS2 elementary stream into access units for Avs2Decoder.send().
// Follows the frame-end scan used by FFmpeg's AVS2 parser: a new picture starts
// at 0xB3 (intra) / 0xB6 (inter), and the previous picture ends at the next
// unit start code (0xB0 sequence header, 0xB3 or 0xB6).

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

export function splitAvs2Frames(bytes) {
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
  for (const token of tokens) {
    const isPicture = token.code === 0xb3 || token.code === 0xb6
    if ((token.code === 0xb0 || isPicture) && hasPicture) {
      if (token.offset > frameStart) {
        frames.push(input.subarray(frameStart, token.offset))
      }
      frameStart = token.offset
      hasPicture = isPicture
    } else if (isPicture) {
      hasPicture = true
    }
  }
  if (hasPicture && frameStart < input.length) {
    frames.push(input.subarray(frameStart))
  }
  return frames
}
