import assert from 'node:assert/strict'
import test from 'node:test'

import { parseAc3Header, parseEac3Header, splitFrames } from '../src/audio-frames.js'

test('parses AC-3 frame sizes across sample rates', () => {
  // frmsizecod 30, fscod 0 (48 kHz): 896 words = 1792 bytes.
  const ac3 = new Uint8Array(32)
  ac3.set([0x0b, 0x77, 0x00, 0x00, 0x1e, 0x00])
  const header = parseAc3Header(ac3, 0)
  assert.equal(header.size, 1792)
  assert.equal(header.sampleRate, 48000)
  assert.equal(header.samplesPerFrame, 1536)

  // frmsizecod 0, fscod 1 (44.1 kHz): 69 words = 138 bytes.
  const ac3_441 = new Uint8Array(32)
  ac3_441.set([0x0b, 0x77, 0x00, 0x00, 0x40, 0x00])
  const header441 = parseAc3Header(ac3_441, 0)
  assert.equal(header441.size, 138)
  assert.equal(header441.sampleRate, 44100)
})

test('parses E-AC-3 frame size, sample rate and block count', () => {
  // frmsiz = 511 -> 1024 bytes, fscod = 0 (48 kHz), numblkscod = 3 (6 blocks),
  // acmod = 7 (5.1), lfeon = 1.
  const eac3 = new Uint8Array(32)
  eac3.set([0x0b, 0x77, 0x01, 0xff, 0x3f, 0x00])
  const header = parseEac3Header(eac3, 0)
  assert.equal(header.size, 1024)
  assert.equal(header.sampleRate, 48000)
  assert.equal(header.samplesPerFrame, 1536)
  assert.equal(header.strmtyp, 0)

  // Half-rate indicator (fscod=3), fscod2=0 -> 24 kHz, 6 blocks.
  eac3[4] = 0xcf
  const halfRate = parseEac3Header(eac3, 0)
  assert.equal(halfRate.sampleRate, 24000)
  assert.equal(halfRate.samplesPerFrame, 1536)
})

test('splitFrames skips leading junk and splits adjacent frames', () => {
  const frame1 = new Uint8Array(448)
  frame1.set([0x0b, 0x77, 0x00, 0x00, 0x1e, 0x00]) // 1792-byte size, padded below
  const ac3 = new Uint8Array(28 + 1792 + 1792)
  ac3.fill(0xaa, 0, 28)
  ac3.set(frame1.subarray(0, 6), 28)
  ac3.set(frame1.subarray(0, 6), 28 + 1792)
  // Fill the rest with recognizable bytes.
  ac3[28 + 10] = 0x11
  ac3[28 + 1792 + 10] = 0x22

  const { frames, skipped } = splitFrames(ac3, 'ac3')
  assert.equal(frames.length, 2)
  assert.deepEqual(frames.map((frame) => frame.size), [1792, 1792])
  assert.deepEqual(skipped, [{ offset: 0, size: 28 }])
  assert.equal(frames[0].data[10], 0x11)
  assert.equal(frames[1].data[10], 0x22)
})
