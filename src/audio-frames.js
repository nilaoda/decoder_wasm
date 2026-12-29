// Frame splitters for raw AC-3 and E-AC-3 elementary streams.

// Frame size in 16-bit words indexed by [frmsizecod][fscod].
// fscod: 0 = 48 kHz, 1 = 44.1 kHz, 2 = 32 kHz.
const AC3_FRAME_SIZE_TABLE = [
  [64, 69, 96], [64, 70, 96], [80, 87, 120], [80, 88, 120],
  [96, 104, 144], [96, 105, 144], [112, 121, 168], [112, 122, 168],
  [128, 139, 192], [128, 140, 192], [160, 174, 240], [160, 175, 240],
  [192, 208, 288], [192, 209, 288], [224, 243, 336], [224, 244, 336],
  [256, 278, 384], [256, 279, 384], [320, 348, 480], [320, 349, 480],
  [384, 417, 576], [384, 418, 576], [448, 487, 672], [448, 488, 672],
  [512, 557, 768], [512, 558, 768], [640, 696, 960], [640, 697, 960],
  [768, 835, 1152], [768, 836, 1152], [896, 975, 1344], [896, 976, 1344],
  [1024, 1114, 1536], [1024, 1115, 1536], [1280, 1393, 1920], [1280, 1394, 1920],
  [1536, 1670, 2304], [1536, 1671, 2304],
]

export function parseAc3Header(bytes, offset) {
  if (offset + 6 > bytes.length || bytes[offset] !== 0x0b || bytes[offset + 1] !== 0x77) {
    return null
  }
  const fscod = (bytes[offset + 4] >> 6) & 0x03
  const frmsizecod = bytes[offset + 4] & 0x3f
  if (fscod === 3 || frmsizecod > 37) {
    return null
  }
  const words = AC3_FRAME_SIZE_TABLE[frmsizecod][fscod]
  return {
    size: words * 2,
    fscod,
    frmsizecod,
    sampleRate: [48000, 44100, 32000][fscod],
    samplesPerFrame: 1536,
  }
}

const EAC3_NUM_BLOCKS = [1, 2, 3, 6]

export function parseEac3Header(bytes, offset) {
  if (offset + 6 > bytes.length || bytes[offset] !== 0x0b || bytes[offset + 1] !== 0x77) {
    return null
  }
  const b2 = bytes[offset + 2]
  const b3 = bytes[offset + 3]
  const b4 = bytes[offset + 4]
  const strmtyp = (b2 >> 6) & 0x03
  const substreamid = (b2 >> 3) & 0x07
  const frmsiz = ((b2 & 0x07) << 8) | b3
  const fscod = (b4 >> 6) & 0x03
  let sampleRate
  let numBlocks
  if (fscod === 3) {
    const fscod2 = (b4 >> 4) & 0x03
    if (fscod2 === 3) {
      return null
    }
    sampleRate = [24000, 22050, 16000][fscod2]
    numBlocks = 6
  } else {
    sampleRate = [48000, 44100, 32000][fscod]
    numBlocks = EAC3_NUM_BLOCKS[(b4 >> 4) & 0x03]
  }
  const acmod = (b4 >> 1) & 0x07
  const lfeon = b4 & 0x01
  return {
    size: (frmsiz + 1) * 2,
    strmtyp,
    substreamid,
    sampleRate,
    samplesPerFrame: numBlocks * 256,
    numBlocks,
    acmod,
    lfeon,
  }
}

export function parseAudioFrameHeader(bytes, offset, codec) {
  return codec === 'eac3' ? parseEac3Header(bytes, offset) : parseAc3Header(bytes, offset)
}

export function splitFrames(bytes, codec) {
  // Normalize Buffer inputs so returned frame views are plain Uint8Arrays.
  const input = bytes instanceof Uint8Array
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
  const parseHeader = codec === 'eac3' ? parseEac3Header : parseAc3Header
  const frames = []
  const skipped = []
  let offset = 0
  let skipStart = -1

  while (offset < input.length) {
    const header = offset + 4 <= input.length ? parseHeader(input, offset) : null
    if (header && offset + header.size <= input.length) {
      if (skipStart >= 0) {
        skipped.push({ offset: skipStart, size: offset - skipStart })
        skipStart = -1
      }
      frames.push({
        offset,
        size: header.size,
        data: input.subarray(offset, offset + header.size),
        header,
      })
      offset += header.size
      continue
    }
    if (skipStart < 0) {
      skipStart = offset
    }
    offset += 1
  }

  if (skipStart >= 0) {
    skipped.push({ offset: skipStart, size: input.length - skipStart })
  }
  return { frames, skipped }
}
