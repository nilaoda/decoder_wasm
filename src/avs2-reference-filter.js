// Parses the small part of the AVS2 sequence/picture header needed to decide
// whether a picture is referenced by later pictures (`refered_by_others`).
// Single-thread playback can safely skip non-reference B pictures on 50 fps
// streams: every other display frame is a reference picture on typical
// broadcast streams, so decoding only references produces an evenly spaced
// 25 fps output while avoiding the expensive, disposable B pictures.

const FRAME_RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60]

class BitReader {
  constructor(bytes, byteOffset = 0) {
    this.bytes = bytes
    this.bit = byteOffset * 8
  }

  readBits(count) {
    let value = 0
    for (let i = 0; i < count; i++) {
      const byteIndex = this.bit >> 3
      if (byteIndex >= this.bytes.length) {
        throw new RangeError('unexpected end of AVS2 header')
      }
      value = (value * 2 + ((this.bytes[byteIndex] >> (7 - (this.bit & 7))) & 1)) >>> 0
      this.bit += 1
    }
    return value
  }

  readUe() {
    let leadingZeros = 0
    while (this.readBits(1) === 0) {
      leadingZeros += 1
      if (leadingZeros > 31) {
        throw new RangeError('invalid AVS2 Exp-Golomb value')
      }
    }
    if (leadingZeros === 0) {
      return 0
    }
    return ((2 ** leadingZeros) - 1 + this.readBits(leadingZeros)) >>> 0
  }
}

/**
 * Locate the start codes relevant to the picture header at the beginning of an
 * access unit. Scanning stops at the first picture start code, so normal
 * frames are handled in O(1) instead of scanning the whole payload.
 */
function locateHeaderStartCodes(bytes) {
  const limit = Math.min(bytes.length - 3, 64 * 1024)
  let sequenceOffset = -1
  for (let i = 0; i < limit; i++) {
    if (bytes[i] !== 0 || bytes[i + 1] !== 0 || bytes[i + 2] !== 1) {
      continue
    }
    const code = bytes[i + 3]
    if (code === 0xb0 && sequenceOffset < 0) {
      sequenceOffset = i
    } else if (code === 0xb3 || code === 0xb6) {
      return { sequenceOffset, pictureOffset: i, pictureCode: code }
    }
    i += 3
  }
  return { sequenceOffset, pictureOffset: -1, pictureCode: 0 }
}

function parseSequenceHeaderAt(bytes, offset) {
  try {
    const br = new BitReader(bytes, offset + 4)
    const profileId = br.readBits(8)
    br.readBits(8) // level_id
    br.readBits(1) // progressive_sequence
    br.readBits(1) // field_coded_sequence
    const width = br.readBits(14)
    const height = br.readBits(14)
    br.readBits(2) // chroma_format
    if (profileId === 0x22) {
      br.readBits(3) // sample_precision
      br.readBits(3) // encoding_precision
    } else {
      br.readBits(3) // sample_precision
    }
    br.readBits(4) // aspect_ratio
    const frameRateId = br.readBits(4)
    br.readBits(18) // bit_rate_lower
    br.readBits(1) // marker
    br.readBits(12) // bit_rate_upper
    const lowDelay = br.readBits(1)
    br.readBits(1) // marker
    const temporalIdExist = br.readBits(1)
    br.readBits(18) // bbv_buffer_size
    br.readBits(3) // log2_lcu_size
    const weightedQuant = br.readBits(1)
    if (weightedQuant) {
      const loadMatrix = br.readBits(1)
      if (loadMatrix) {
        for (let sizeId = 0; sizeId < 2; sizeId++) {
          const size = Math.min(1 << (sizeId + 2), 8)
          for (let i = 0; i < size * size; i++) {
            br.readUe()
          }
        }
      }
    }
    // background_picture_disable flag is the inverse of enable_background_picture
    const backgroundEnabled = br.readBits(1) === 0
    // mhpskip, dhp, wsm, amp, nsqt, sdip, 2nd_transform, sao, alf, pmvr
    for (let i = 0; i < 10; i++) {
      br.readBits(1)
    }
    br.readBits(1) // marker
    const numRps = br.readBits(6)
    const rps = []
    for (let i = 0; i < numRps; i++) {
      const referenced = br.readBits(1)
      const numRefs = br.readBits(3)
      for (let j = 0; j < numRefs; j++) {
        br.readBits(6)
      }
      const numRemove = br.readBits(3)
      for (let j = 0; j < numRemove; j++) {
        br.readBits(6)
      }
      br.readBits(1) // marker
      rps.push(Boolean(referenced))
    }
  const fps = frameRateId >= 1 && frameRateId <= FRAME_RATES.length
    ? FRAME_RATES[frameRateId - 1]
    : 0
  return {
    lowDelay: Boolean(lowDelay),
    temporalIdExist: Boolean(temporalIdExist),
    backgroundEnabled,
    rps,
    width,
    height,
    frameRateId,
    fps,
  }
  } catch {
    return null
  }
}

/** Parse the sequence header fields that affect picture-header alignment and RPS selection. */
export function parseAvs2SequenceHeader(bytes) {
  const { sequenceOffset } = locateHeaderStartCodes(bytes)
  return sequenceOffset >= 0 ? parseSequenceHeaderAt(bytes, sequenceOffset) : null
}

function pictureIsReferencedAt(bytes, pictureOffset, pictureCode, sequence) {
  if (pictureCode === 0xb3) {
    return true
  }
  if (pictureCode !== 0xb6) {
    return true
  }
  try {
    const br = new BitReader(bytes, pictureOffset + 4)
    br.readBits(32) // bbv_delay
    const pictureStruct = br.readBits(2)
    if (sequence?.backgroundEnabled && (pictureStruct === 1 || pictureStruct === 3)) {
      if (pictureStruct === 1) {
        const backgroundPred = br.readBits(1)
        if (backgroundPred === 0) {
          br.readBits(1) // background_reference_enable
        }
      } else {
        br.readBits(1) // background_reference_enable
      }
    }
    br.readBits(8) // coding_order
    if (sequence?.temporalIdExist) {
      br.readBits(3) // temporal_id
    }
    if (sequence && !sequence.lowDelay) {
      br.readUe() // displaydelay
    }
    const useSpsRps = br.readBits(1)
    if (useSpsRps) {
      const index = br.readBits(5)
      if (sequence && index < sequence.rps.length) {
        return sequence.rps[index]
      }
      return true
    }
    return br.readBits(1) !== 0
  } catch {
    return true
  }
}

/** Return true when the access unit is an I picture or a referenced inter picture. */
export function avs2PictureIsReferenced(bytes, sequence) {
  const { pictureOffset, pictureCode } = locateHeaderStartCodes(bytes)
  return pictureIsReferencedAt(bytes, pictureOffset, pictureCode, sequence)
}

export class Avs2ReferenceFilter {
  /**
   * @param {'always'|'auto'|'never'|boolean} mode
   *   `always`/`true` skips every reference-less picture; `auto` enables
   *   skipping only for high-load streams (4K and >=45 fps); `never`/`false`
   *   keeps every picture.
   */
  constructor(mode = 'always') {
    this.mode = mode === true || mode === 'always'
      ? 'always'
      : mode === 'auto'
        ? 'auto'
        : 'never'
    this.sequence = null
  }

  /** Feed one access unit (before decoder input) and return whether to decode it. */
  shouldKeep(bytes) {
    const { sequenceOffset, pictureOffset, pictureCode } = locateHeaderStartCodes(bytes)
    if (sequenceOffset >= 0) {
      const sequence = parseSequenceHeaderAt(bytes, sequenceOffset)
      if (sequence) {
        this.sequence = sequence
      }
    }
    if (this.mode === 'never') {
      return true
    }
    if (this.mode === 'auto') {
      const seq = this.sequence
      const highLoad = Boolean(seq && seq.width * seq.height >= 6_000_000 && seq.fps >= 45)
      if (!highLoad) {
        return true
      }
    }
    return pictureIsReferencedAt(bytes, pictureOffset, pictureCode, this.sequence)
  }
}
