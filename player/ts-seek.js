// TS duration and keyframe seeking helpers. Duration prefers the PCR range
// (first/last PCR) because MSE often cannot determine TS duration; falls back
// to first/last video PES timestamps when PCR is unavailable.

import { readPesTimestamp } from '../src/ts-demuxer.js'
import { readFirstPesTiming, readLastPesTiming, TsPacketReader } from './ts-utils.js'

const TS_SIZE = 188
const PCR_MOD = 2 ** 33 * 300
const PCR_HZ = 27000000

function detectAlignment(bytes) {
  for (let offset = 0; offset + TS_SIZE <= bytes.length; offset++) {
    if (bytes[offset] !== 0x47) continue
    if (offset + TS_SIZE < bytes.length && bytes[offset + TS_SIZE] !== 0x47) continue
    if (offset + TS_SIZE * 2 < bytes.length && bytes[offset + TS_SIZE * 2] !== 0x47) continue
    return offset
  }
  return 0
}

function scanPcrs(bytes, alignment, wantedPid = null) {
  let first = null
  let last = null
  let pidSeen = wantedPid
  for (let offset = alignment; offset + TS_SIZE <= bytes.length; offset += TS_SIZE) {
    if (bytes[offset] !== 0x47) continue
    const pid = ((bytes[offset + 1] & 0x1f) << 8) | bytes[offset + 2]
    if (pidSeen !== null && pid !== pidSeen) continue
    const afc = (bytes[offset + 3] >> 4) & 0x3
    if (!(afc & 0x2)) continue
    const afLength = bytes[offset + 4]
    if (afLength < 7) continue
    const flags = bytes[offset + 5]
    if (!(flags & 0x10)) continue
    const b0 = bytes[offset + 6]
    const b1 = bytes[offset + 7]
    const b2 = bytes[offset + 8]
    const b3 = bytes[offset + 9]
    const b4 = bytes[offset + 10]
    const b5 = bytes[offset + 11]
    const base = b0 * 33554432 + b1 * 131072 + b2 * 512 + b3 * 2 + ((b4 >> 7) & 1)
    const ext = ((b4 & 1) << 8) | b5
    const pcr = base * 300 + ext
    if (pidSeen === null) pidSeen = pid
    if (first === null) first = pcr
    last = pcr
  }
  return { first, last, pid: pidSeen }
}

export async function readTsDuration(file, videoPid = null, { signal, probeSize = 2 * 1024 * 1024 } = {}) {
  if (!Number.isSafeInteger(probeSize) || probeSize < TS_SIZE) throw new RangeError('Invalid duration probe size')
  const firstBuf = new Uint8Array(
    await file.slice(0, Math.min(file.size, probeSize)).arrayBuffer(signal),
  )
  const alignment = detectAlignment(firstBuf)
  const firstScan = scanPcrs(firstBuf, alignment)
  if (firstScan.first !== null) {
    const rawTailStart = Math.max(alignment, file.size - probeSize)
    const tailStart = alignment + Math.max(
      0,
      Math.floor((rawTailStart - alignment) / TS_SIZE) * TS_SIZE,
    )
    const tailBuf = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer(signal))
    let tailScan = scanPcrs(tailBuf, 0, firstScan.pid)
    let lastPcr = tailScan.last
    if (lastPcr === null) {
      tailScan = scanPcrs(tailBuf, 0)
      lastPcr = tailScan.last
    }
    if (lastPcr !== null) {
      let delta = lastPcr - firstScan.first
      if (delta < 0) delta += PCR_MOD
      const seconds = delta / PCR_HZ
      if (Number.isFinite(seconds) && seconds > 0.05) {
        return { duration: seconds, source: 'pcr' }
      }
    }
  }
  if (videoPid !== null && videoPid !== undefined) {
    const firstTiming = await readFirstPesTiming(file, videoPid, { signal })
    const lastTiming = await readLastPesTiming(file, videoPid, { signal })
    if (
      firstTiming
      && lastTiming
      && Number.isFinite(firstTiming.pts)
      && Number.isFinite(lastTiming.pts)
      && lastTiming.pts !== firstTiming.pts
    ) {
      return {
        duration: ((lastTiming.pts - firstTiming.pts + 2 ** 33) % 2 ** 33) / 90000,
        source: 'pts',
      }
    }
  }
  return { duration: null, source: null }
}

function scanStartCodes(bytes) {
  const codes = []
  for (let i = 0; i + 3 < bytes.length;) {
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
      codes.push({ offset: i + 3, code: bytes[i + 3] })
      i += 4
    } else {
      i += 1
    }
  }
  return codes
}

export function inspectPesPayload(codec, bytes) {
  const info = { hasParam: false, hasKey: false }
  if (codec === 'h264') {
    for (const { offset } of scanStartCodes(bytes)) {
      if (offset >= bytes.length) continue
      const type = bytes[offset] & 0x1f
      if (type === 7 || type === 8) info.hasParam = true
      if (type === 5) info.hasKey = true
    }
    return info
  }
  if (codec === 'hevc') {
    for (const { offset } of scanStartCodes(bytes)) {
      if (offset + 1 >= bytes.length) continue
      const type = (bytes[offset] >> 1) & 0x3f
      if (type === 32 || type === 33 || type === 34) info.hasParam = true
      if (type >= 16 && type <= 21) info.hasKey = true
    }
    return info
  }
  if (codec === 'mpeg2video' || codec === 'mpeg2') {
    for (const { offset, code } of scanStartCodes(bytes)) {
      if (code === 0xb3) info.hasParam = true
      if (code === 0x00 && offset + 2 < bytes.length) {
        const pictureType = (bytes[offset + 2] >> 3) & 0x07
        if (pictureType === 1) info.hasKey = true
      }
    }
    return info
  }
  // AVS+/AVS2: start at sequence header (0xB0); its first picture is normally I.
  for (const { offset, code } of scanStartCodes(bytes)) {
    if (code === 0xb0) {
      info.hasParam = true
      if (offset + 1 < bytes.length) info.hasKey = true
    }
  }
  return info
}

function isParamCodec(codec) {
  return codec === 'h264' || codec === 'hevc'
}

export async function findSeekKeyframe(file, videoTrack, targetByte, { signal } = {}) {
  const videoPid = videoTrack.pid
  const codec = videoTrack.codec
  const target = Math.max(0, Math.min(file.size - 1, Math.floor(targetByte)))
  let windowSize = 8 * 1024 * 1024
  while (windowSize <= 256 * 1024 * 1024) {
    const start = Math.max(0, target - windowSize)
    // Include enough packets to inspect a keyframe starting exactly at the target.
    const end = Math.min(file.size, target + 16 * TS_SIZE)
    let best = null
    let params = null
    let pendingOffset = null
    // PES fixed header, optional header and the beginning of the access unit.
    const prefix = new Uint8Array(9 + 255 + 2048)
    let length = 0

    function inspect() {
      if (pendingOffset === null || length < 9 || prefix[0] || prefix[1] || prefix[2] !== 1) return
      const payloadStart = 9 + prefix[8]
      if (payloadStart >= length) return
      const pts = (prefix[7] >> 6) >= 2 && prefix[8] >= 5 ? readPesTimestamp(prefix, 9) : null
      const info = inspectPesPayload(codec, prefix.subarray(payloadStart, length))
      if (info.hasParam) params = { offset: pendingOffset, pts }
      if (!info.hasKey) return
      const useParams = params && (!isParamCodec(codec)
        || (pts !== null && params.pts !== null && Math.abs(pts - params.pts) < 180000))
      best = {
        offset: useParams ? params.offset : pendingOffset,
        pts: useParams ? params.pts : pts,
        keyOffset: pendingOffset,
        keyPts: pts,
      }
    }

    const reader = new TsPacketReader(({ pid, payloadUnitStart, payload, offset }) => {
      if (pid !== videoPid) return
      if (payloadUnitStart) {
        inspect()
        pendingOffset = start + offset <= target ? start + offset : null
        length = 0
      }
      if (pendingOffset === null || length === prefix.length) return
      const part = payload.subarray(0, prefix.length - length)
      prefix.set(part, length)
      length += part.length
    })
    for (let pos = start; pos < end; pos += 1024 * 1024) {
      const part = file.slice(pos, Math.min(end, pos + 1024 * 1024))
      reader.push(new Uint8Array(await part.arrayBuffer(signal)))
    }
    inspect()
    if (best) return best
    if (start === 0) break
    windowSize *= 2
  }
  return null
}

export async function resolveSeek(requestFile, videoTrack, targetSeconds, fileDuration, fileFirstVideoPts, { signal, offset } = {}) {
  const targetByte = Math.min(
    Math.max(0, requestFile.size - 1),
    Math.max(0, Math.floor(offset ?? (targetSeconds / fileDuration) * requestFile.size)),
  )
  const keyframe = videoTrack
    ? await findSeekKeyframe(requestFile, videoTrack, targetByte, { signal })
    : null
  const startOffset = keyframe?.offset ?? Math.floor(targetByte / TS_SIZE) * TS_SIZE
  const playbackFile = startOffset > 0 ? requestFile.slice(startOffset) : requestFile
  let keyframePts = keyframe
    ? (Number.isFinite(keyframe.keyPts) ? keyframe.keyPts : keyframe.pts)
    : null
  if (Number.isFinite(keyframePts) && Number.isFinite(fileFirstVideoPts)) {
    const expected = fileFirstVideoPts + targetSeconds * 90000
    keyframePts += Math.round((expected - keyframePts) / 2 ** 33) * 2 ** 33
  }
  const keyframeTime = Number.isFinite(keyframePts) && Number.isFinite(fileFirstVideoPts)
    ? Math.max(0, (keyframePts - fileFirstVideoPts) / 90000)
    : (requestFile.size > 0 ? (startOffset / requestFile.size) * fileDuration : 0)
  const targetPts = Number.isFinite(fileFirstVideoPts)
    ? Math.max(fileFirstVideoPts + targetSeconds * 90000, keyframePts ?? 0)
    : null
  return { playbackFile, keyframeTime, targetPts }
}
