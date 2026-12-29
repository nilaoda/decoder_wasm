// Audio access unit framing shared by raw streams and TS PES assembly.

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

export const audioCodecs = Object.freeze(['ac3', 'eac3', 'aac', 'aac-latm', 'mp1', 'mp2', 'mp3', 'mpeg-audio'])

const aacRates = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]

function parseAdts(bytes, offset) {
  if (offset + 7 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xf6) !== 0xf0) return null
  const sampleRate = aacRates[(bytes[offset + 2] >> 2) & 15]
  const size = ((bytes[offset + 3] & 3) << 11) | (bytes[offset + 4] << 3) | (bytes[offset + 5] >> 5)
  if (!sampleRate || size <= ((bytes[offset + 1] & 1) ? 7 : 9)) return null
  return { size, sampleRate, samplesPerFrame: 1024 * (1 + (bytes[offset + 6] & 3)) }
}

// ISO/IEC 11172-3 and 13818-3 bitrates indexed by layer and bitrate_index.
const mpeg1Rates = [
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
]
const lowLayer1 = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256]
const lowLayer23 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]

export function parseMpegAudioHeader(bytes, offset = 0) {
  if (offset + 4 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null
  const version = (bytes[offset + 1] >> 3) & 3
  const layer = 4 - ((bytes[offset + 1] >> 1) & 3)
  if (version === 1 || layer === 4) return null
  const rates = version === 3 ? mpeg1Rates[layer - 1] : (layer === 1 ? lowLayer1 : lowLayer23)
  const bitrate = rates[bytes[offset + 2] >> 4] * 1000
  const sampleRate = [44100, 48000, 32000][(bytes[offset + 2] >> 2) & 3] / [4, 0, 2, 1][version]
  if (!sampleRate || !bitrate) return null
  const padding = (bytes[offset + 2] >> 1) & 1
  const samplesPerFrame = layer === 1 ? 384 : (layer === 3 && version !== 3 ? 576 : 1152)
  const slot = layer === 1 ? 4 : 1
  const size = (Math.floor(samplesPerFrame * bitrate / (8 * sampleRate * slot)) + padding) * slot
  return { size, sampleRate, samplesPerFrame, layer }
}

export function parseAudioFrameHeader(bytes, offset, codec) {
  switch (codec) {
    case 'ac3':
    case 'eac3': {
      // Both formats share the sync word and bsid position. Some TS muxers
      // signal legacy AC-3 for a PID carrying E-AC-3 (or a mixture of both).
      if (offset + 6 > bytes.length || bytes[offset] !== 0x0b || bytes[offset + 1] !== 0x77) return null
      const bsid = bytes[offset + 5] >> 3
      if (bsid <= 10) return parseAc3Header(bytes, offset)
      if (bsid > 16) return null
      const header = parseEac3Header(bytes, offset)
      return header && header.strmtyp !== 3 && header.size >= 8 ? header : null
    }
    case 'aac': return parseAdts(bytes, offset)
    case 'aac-latm': {
      if (offset + 3 > bytes.length || bytes[offset] !== 0x56 || (bytes[offset + 1] & 0xe0) !== 0xe0) return null
      // LOAS carries the sampling configuration inside the LATM payload.
      const size = 3 + ((bytes[offset + 1] & 31) << 8) + bytes[offset + 2]
      return size > 3 ? { size } : null
    }
    default: return parseMpegAudioHeader(bytes, offset)
  }
}

export function splitFrames(bytes, codec) {
  // Normalize Buffer inputs so returned frame views are plain Uint8Arrays.
  const input = bytes instanceof Uint8Array
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes)
  const frames = []
  const skipped = []
  let offset = 0
  let skipStart = -1

  while (offset < input.length) {
    const header = parseAudioFrameHeader(input, offset, codec)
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
