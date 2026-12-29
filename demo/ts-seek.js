// TS duration and keyframe seeking helpers. Duration prefers the PCR range
// (first/last PCR) because MSE often cannot determine TS duration; falls back
// to first/last video PES timestamps when PCR is unavailable.

import { readPesTimestamp } from '../src/ts-demuxer.js'
import { readFirstPesTiming, readLastPesTiming } from './ts-utils.js'

const TS_SIZE = 188
const PCR_MOD = 2 ** 33 * 300
const PCR_HZ = 27000000

function detectAlignment(bytes) {
  if (bytes.length >= 1 && bytes[0] === 0x47) return 0
  for (let offset = 1; offset < TS_SIZE && offset + TS_SIZE * 2 < bytes.length; offset++) {
    if (
      bytes[offset] === 0x47
      && bytes[offset + TS_SIZE] === 0x47
      && bytes[offset + TS_SIZE * 2] === 0x47
    ) {
      return offset
    }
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

export async function readTsDuration(file, videoPid = null) {
  const probeSize = 2 * 1024 * 1024
  try {
    const firstBuf = new Uint8Array(
      await file.slice(0, Math.min(file.size, probeSize)).arrayBuffer(),
    )
    const alignment = detectAlignment(firstBuf)
    const firstScan = scanPcrs(firstBuf, alignment)
    if (firstScan.first !== null) {
      const rawTailStart = Math.max(alignment, file.size - probeSize)
      const tailStart = alignment + Math.max(
        0,
        Math.floor((rawTailStart - alignment) / TS_SIZE) * TS_SIZE,
      )
      const tailBuf = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer())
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
  } catch {
    // Fall through to PES timestamps.
  }
  if (videoPid !== null && videoPid !== undefined) {
    try {
      const firstTiming = await readFirstPesTiming(file, videoPid)
      const lastTiming = await readLastPesTiming(file, videoPid)
      if (
        firstTiming
        && lastTiming
        && Number.isFinite(firstTiming.pts)
        && Number.isFinite(lastTiming.pts)
        && lastTiming.pts > firstTiming.pts
      ) {
        return {
          duration: (lastTiming.pts - firstTiming.pts) / 90000,
          source: 'pts',
        }
      }
    } catch {
      // No duration.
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

function inspectPesPayload(codec, bytes) {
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
  if (codec === 'mpeg2video') {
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

export async function findSeekKeyframe(file, videoTrack, targetByte) {
  const videoPid = videoTrack.pid
  const codec = videoTrack.codec
  const target = Math.max(
    0,
    Math.min(file.size - 1, Math.floor(targetByte / TS_SIZE) * TS_SIZE),
  )
  let windowSize = 8 * 1024 * 1024
  while (windowSize <= 256 * 1024 * 1024) {
    const startAligned = Math.max(0, Math.floor((target - windowSize) / TS_SIZE) * TS_SIZE)
    const end = Math.min(file.size, target + TS_SIZE)
    if (end <= startAligned) return null

    let best = null
    let lastParamOffset = null
    let lastParamPts = null
    let pendingPes = null
    let pendingParts = []
    let pendingLength = 0

    const finalizePending = () => {
      if (!pendingPes) return
      const payload = new Uint8Array(pendingLength)
      let p = 0
      for (const part of pendingParts) {
        payload.set(part, p)
        p += part.length
      }
      const info = inspectPesPayload(codec, payload)
      if (isParamCodec(codec)) {
        if (info.hasParam) {
          lastParamOffset = pendingPes.offset
          lastParamPts = pendingPes.pts
        }
        if (info.hasKey) {
          let startOffset = pendingPes.offset
          let startPts = pendingPes.pts
          if (
            lastParamOffset !== null
            && pendingPes.pts !== null
            && lastParamPts !== null
            && Math.abs(pendingPes.pts - lastParamPts) < 180000
          ) {
            startOffset = lastParamOffset
            startPts = lastParamPts
          }
          if (startOffset <= target) {
            best = {
              offset: startOffset,
              pts: startPts,
              keyOffset: pendingPes.offset,
              keyPts: pendingPes.pts,
            }
          }
        }
      } else {
        if (info.hasParam) {
          lastParamOffset = pendingPes.offset
          lastParamPts = pendingPes.pts
        }
        if (info.hasKey) {
          const startOffset = lastParamOffset ?? pendingPes.offset
          const startPts = lastParamOffset !== null ? lastParamPts : pendingPes.pts
          if (startOffset <= target) {
            best = {
              offset: startOffset,
              pts: startPts,
              keyOffset: pendingPes.offset,
              keyPts: pendingPes.pts,
            }
          }
        }
      }
      pendingPes = null
      pendingParts = []
      pendingLength = 0
    }

    let filePos = startAligned
    let remainder = new Uint8Array(0)
    scanLoop: while (filePos < end) {
      const readEnd = Math.min(end, filePos + 1024 * 1024)
      const chunk = new Uint8Array(await file.slice(filePos, readEnd).arrayBuffer())
      const chunkStart = filePos
      filePos = readEnd
      let data = chunk
      if (remainder.length > 0) {
        data = new Uint8Array(remainder.length + chunk.length)
        data.set(remainder, 0)
        data.set(chunk, remainder.length)
      }
      const usable = Math.floor(data.length / TS_SIZE) * TS_SIZE
      remainder = data.slice(usable)
      const dataStart = chunkStart - (data.length - chunk.length)
      for (let off = 0; off < usable; off += TS_SIZE) {
        if (data[off] !== 0x47) continue
        const pid = ((data[off + 1] & 0x1f) << 8) | data[off + 2]
        if (pid !== videoPid) continue
        const pusi = (data[off + 1] >> 6) & 1
        const afc = (data[off + 3] >> 4) & 3
        let payloadStart = off + 4
        if (afc === 2 || afc === 3) payloadStart += 1 + data[off + 4]
        if (!(afc === 1 || afc === 3) || payloadStart >= off + TS_SIZE) continue
        const payload = data.subarray(payloadStart, off + TS_SIZE)
        if (pusi) {
          finalizePending()
          const packetOffset = dataStart + off
          if (packetOffset > target) {
            break scanLoop
          }
          if (
            payload.length >= 14
            && payload[0] === 0
            && payload[1] === 0
            && payload[2] === 1
          ) {
            const flags = payload[7] >> 6
            const pts = flags >= 2 ? readPesTimestamp(payload, 9) : null
            const headerLength = payload[8]
            const start = 9 + headerLength
            pendingPes = { offset: packetOffset, pts }
            pendingParts = start < payload.length
              ? [payload.slice(start, Math.min(payload.length, start + 2048))]
              : []
            pendingLength = pendingParts[0]?.length ?? 0
          }
        } else if (pendingPes && pendingLength < 2048) {
          const take = Math.min(payload.length, 2048 - pendingLength)
          const part = payload.slice(0, take)
          pendingParts.push(part)
          pendingLength += take
        }
      }
    }
    finalizePending()
    if (best) return best
    if (startAligned === 0) break
    windowSize *= 2
  }
  return null
}

export async function resolveSeek(requestFile, videoTrack, targetSeconds, fileDuration, fileFirstVideoPts) {
  const targetByte = Math.min(
    Math.max(0, requestFile.size - 1),
    Math.max(0, Math.floor((targetSeconds / fileDuration) * requestFile.size / 188) * 188),
  )
  const keyframe = videoTrack
    ? await findSeekKeyframe(requestFile, videoTrack, targetByte).catch(() => null)
    : null
  const startOffset = keyframe
    ? Math.max(0, Math.floor(keyframe.offset / 188) * 188)
    : targetByte
  const playbackFile = startOffset > 0 ? requestFile.slice(startOffset) : requestFile
  const keyframePts = keyframe
    ? (Number.isFinite(keyframe.keyPts) ? keyframe.keyPts : keyframe.pts)
    : null
  const keyframeTime = Number.isFinite(keyframePts) && Number.isFinite(fileFirstVideoPts)
    ? Math.max(0, (keyframePts - fileFirstVideoPts) / 90000)
    : (requestFile.size > 0 ? (startOffset / requestFile.size) * fileDuration : 0)
  const targetPts = Number.isFinite(fileFirstVideoPts)
    ? Math.max(fileFirstVideoPts + targetSeconds * 90000, keyframePts ?? 0)
    : null
  return { playbackFile, keyframeTime, targetPts }
}
