// Minimal MPEG-TS packetizer used by tests: builds PAT/PMT/PES packets around
// pre-built audio ES frames without needing an external muxer.

const TS_PACKET_SIZE = 188

function appendCrc(section) {
  // The demuxer does not validate CRC32; append four placeholder bytes so the
  // section length matches real broadcast tables.
  const result = new Uint8Array(section.length + 4)
  result.set(section, 0)
  return result
}

function buildPat(pmtPid) {
  const body = [
    0x00, 0xb0, 0x0d,
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe0 | ((pmtPid >> 8) & 0x1f), pmtPid & 0xff,
  ]
  return appendCrc(body)
}

function buildPmt(pmtPid, streamPid, streamType, descriptors = []) {
  const sectionLength = 9 + 5 + descriptors.length + 4
  const body = [
    0x02, 0xb0 | ((sectionLength >> 8) & 0x0f), sectionLength & 0xff,
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe0 | ((streamPid >> 8) & 0x1f), streamPid & 0xff,
    0xf0, 0x00,
    streamType,
    0xe0 | ((streamPid >> 8) & 0x1f), streamPid & 0xff,
    0xf0 | ((descriptors.length >> 8) & 0x0f), descriptors.length & 0xff,
    ...descriptors,
  ]
  return appendCrc(body)
}

function packetizePsi(pid, section) {
  const packet = new Uint8Array(TS_PACKET_SIZE).fill(0xff)
  packet[0] = 0x47
  packet[1] = 0x40 | ((pid >> 8) & 0x1f)
  packet[2] = pid & 0xff
  packet[3] = 0x10
  packet[4] = 0 // pointer_field
  packet.set(section, 5)
  return packet
}

function encodePts(pts, output, offset) {
  output[offset] = 0x21 | (Math.floor(pts / 2 ** 30) << 1)
  output[offset + 1] = (pts >> 22) & 0xff
  output[offset + 2] = 0x01 | (((pts >> 15) & 0x7f) << 1)
  output[offset + 3] = (pts >> 7) & 0xff
  output[offset + 4] = 0x01 | ((pts & 0x7f) << 1)
}

function packetizePes(pid, esPayload, pts) {
  const header = new Uint8Array(14)
  header.set([0x00, 0x00, 0x01, 0xbd], 0)
  const pesPacketLength = 3 + 5 + esPayload.length
  header[4] = (pesPacketLength >> 8) & 0xff
  header[5] = pesPacketLength & 0xff
  header[6] = 0x80
  header[7] = 0x80
  header[8] = 5
  encodePts(pts, header, 9)

  const pes = new Uint8Array(header.length + esPayload.length)
  pes.set(header, 0)
  pes.set(esPayload, header.length)

  const packets = []
  for (let offset = 0; offset < pes.length; offset += 184) {
    const packet = new Uint8Array(TS_PACKET_SIZE).fill(0xff)
    packet[0] = 0x47
    packet[1] = (offset === 0 ? 0x40 : 0x00) | ((pid >> 8) & 0x1f)
    packet[2] = pid & 0xff
    const continuation = (offset / 184) & 0x0f
    packet[3] = 0x10 | continuation
    packet.set(pes.subarray(offset, Math.min(offset + 184, pes.length)), 4)
    packets.push(packet)
  }
  return packets
}

export function buildTs({ frames, streamType, descriptors = [], streamPid = 0x101, ptsStart = 90000, framesPerPes = 2, chunkSize = 0 }) {
  const pmtPid = 0x100
  const packets = [
    packetizePsi(0x0000, buildPat(pmtPid)),
    packetizePsi(pmtPid, buildPmt(pmtPid, streamPid, streamType, descriptors)),
  ]
  if (chunkSize > 0) {
    // Ignore frame boundaries when packetizing into PES: exercises the ES
    // assembler stitching frames back together across PES packets.
    const total = frames.reduce((sum, frame) => sum + frame.length, 0)
    const all = new Uint8Array(total)
    let offset = 0
    for (const frame of frames) {
      all.set(frame, offset)
      offset += frame.length
    }
    let pesIndex = 0
    for (let start = 0; start < all.length; start += chunkSize) {
      const payload = all.subarray(start, Math.min(start + chunkSize, all.length))
      packets.push(...packetizePes(streamPid, payload, ptsStart + pesIndex * 2880))
      pesIndex += 1
    }
  } else {
    for (let i = 0; i < frames.length; i += framesPerPes) {
      const group = frames.slice(i, i + framesPerPes)
      const payload = new Uint8Array(group.reduce((sum, frame) => sum + frame.length, 0))
      let offset = 0
      for (const frame of group) {
        payload.set(frame, offset)
        offset += frame.length
      }
      packets.push(...packetizePes(streamPid, payload, ptsStart + i * 2880))
    }
  }
  const result = new Uint8Array(packets.length * TS_PACKET_SIZE)
  packets.forEach((packet, index) => result.set(packet, index * TS_PACKET_SIZE))
  return result
}

export function ac3Descriptor() {
  return [0x6a, 0x01, 0x00]
}

export function eac3Descriptor() {
  return [0x7a, 0x01, 0x00]
}
