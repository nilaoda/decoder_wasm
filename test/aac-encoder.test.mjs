import assert from 'node:assert/strict'
import test from 'node:test'

import { createAacEncoder } from '../src/aac-encoder.js'
import { isAacTranscodeSupported } from '../player/remux-loader.js'

const SAMPLE_RATE_INDEX = new Map([
  [96000, 0], [88200, 1], [64000, 2], [48000, 3], [44100, 4], [32000, 5],
  [24000, 6], [22050, 7], [16000, 8], [12000, 9], [11025, 10], [8000, 11], [7350, 12],
])

function parseAdts(frame) {
  assert.ok(frame.length >= 7, 'ADTS frame is too short')
  assert.equal(frame[0], 0xff)
  assert.equal(frame[1] & 0xf6, 0xf0, 'expected MPEG-4 ADTS header without CRC')
  const profile = (frame[2] >> 6) & 0x03
  const sampleRateIndex = (frame[2] >> 2) & 0x0f
  const channels = ((frame[2] & 0x01) << 2) | ((frame[3] >> 6) & 0x03)
  const frameLength = ((frame[3] & 0x03) << 11)
    | (frame[4] << 3)
    | ((frame[5] & 0xe0) >> 5)
  assert.equal(frameLength, frame.length)
  return { profile, sampleRateIndex, channels, frameLength }
}

test('AAC encoder emits ADTS-LC frames aligned to 1024-sample blocks', async () => {
  const encoder = await createAacEncoder({ sampleRate: 48000, channels: 2, bitrate: 192000 })
  assert.equal(encoder.frameSize, 1024)
  assert.equal(encoder.sampleRate, 48000)
  assert.equal(encoder.channels, 2)

  const chunks = []
  for (let block = 0; block < 5; block++) {
    const planar = new Float32Array(encoder.frameSize * 2)
    if (block === 2) {
      for (let n = 0; n < encoder.frameSize; n++) {
        const sample = Math.sin(2 * Math.PI * 1000 * n / 48000) * 0.5
        planar[n] = sample
        planar[encoder.frameSize + n] = sample
      }
    }
    chunks.push(...encoder.encode(planar))
  }
  chunks.push(...encoder.flush())

  // FFmpeg's AAC encoder emits one initial priming frame before the packet
  // corresponding to the first 1024 input samples.
  assert.equal(chunks.length, 6)
  for (const chunk of chunks) {
    const header = parseAdts(chunk)
    assert.equal(header.profile, 1, 'AAC-LC profile')
    assert.equal(header.sampleRateIndex, SAMPLE_RATE_INDEX.get(48000))
    assert.equal(header.channels, 2)
  }
  assert.ok(chunks[3].length > 300, 'the tone block should produce a larger frame')
  assert.ok(chunks[1].length < 100, 'silence should encode to a small frame')

  assert.deepEqual(encoder.flush(), [])
  encoder.close()
  assert.throws(() => encoder.encode(new Float32Array(1024 * 2), 1024), /closed/)
})

test('AAC encoder supports mono ADTS output and rejects invalid channel counts', async () => {
  await assert.rejects(
    createAacEncoder({ sampleRate: 48000, channels: 3 }),
    /supports 1 or 2 channels/,
  )
  const encoder = await createAacEncoder({ sampleRate: 48000, channels: 1, bitrate: 128000 })
  const frames = encoder.encode(new Float32Array(encoder.frameSize), encoder.frameSize)
  frames.push(...encoder.flush())
  assert.ok(frames.length >= 1)
  for (const frame of frames) {
    assert.equal(parseAdts(frame).channels, 1)
  }
  encoder.close()
})

test('WASM AAC transcoding is available without WebCodecs', async () => {
  const previousAudioEncoder = globalThis.AudioEncoder
  const previousAudioData = globalThis.AudioData
  try {
    delete globalThis.AudioEncoder
    delete globalThis.AudioData
    assert.equal(typeof globalThis.AudioEncoder, 'undefined')
    assert.equal(await isAacTranscodeSupported(), true)
  } finally {
    if (previousAudioEncoder !== undefined) globalThis.AudioEncoder = previousAudioEncoder
    if (previousAudioData !== undefined) globalThis.AudioData = previousAudioData
  }
})
