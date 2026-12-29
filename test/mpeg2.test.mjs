import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { splitMpeg2Frames } from '../src/mpeg2-frames.js'
import { FIXTURES_DIR } from '../scripts/fixtures-dir.mjs'
import { loadMpeg2Decoder } from '../src/mpeg2-decoder.js'

test('splitMpeg2Frames splits pictures at slice-terminating start codes', () => {
  const start = (code) => [0, 0, 1, code]
  const sequenceHeader = [...start(0xb3), 0x2d, 0x02, 0x40, 0x23, 0x04, 0xd5, 0xa2, 0xb8]
  const picture = (byte) => [...start(0x00), byte, 0x00, 0x0f, 0xff, ...start(0xb5), 0x08, 0x00]
  const slice = (byte) => [...start(0x01), byte, byte, byte, byte]
  const gop = [...start(0xb8), 0x00, 0x08, 0x00, 0x00]
  const stream = Uint8Array.from([
    ...sequenceHeader,
    ...picture(0x11), ...slice(0xaa), ...slice(0xbb),
    ...gop,
    ...picture(0x22), ...slice(0xcc),
  ])
  const frames = splitMpeg2Frames(stream)
  assert.equal(frames.length, 2)
  assert.deepEqual([...frames[0].subarray(0, 4)], [0, 0, 1, 0xb3])
  assert.deepEqual([...frames[0].subarray(-4)], [0xbb, 0xbb, 0xbb, 0xbb])
  assert.deepEqual([...frames[1].subarray(0, 4)], [0, 0, 1, 0xb8])
  assert.ok(frames[1].length > 4)

  // Without a sequence header the leading pictures are undecodable and skipped.
  const noSequence = Uint8Array.from([...picture(0x11), ...slice(0xaa), ...gop, ...picture(0x22), ...slice(0xcc)])
  assert.equal(splitMpeg2Frames(noSequence).length, 0)
})

test('MPEG-2 WASM decoder matches native FFmpeg YUV420P', { skip: !fs.existsSync(path.join(FIXTURES_DIR, 'mpeg2.es')) && 'run scripts/prepare-fixtures.sh with MPEG2_SAMPLE_TS first' }, async () => {
  const frames = splitMpeg2Frames(fs.readFileSync(path.join(FIXTURES_DIR, 'mpeg2.es')))
  assert.ok(frames.length > 0)
  const loaded = await loadMpeg2Decoder()
  const decoder = loaded.createDecoder()
  const outputs = []
  for (const frame of frames) {
    for (const out of decoder.send(frame, 0)) {
      outputs.push(out)
    }
  }
  for (const out of decoder.flush()) {
    outputs.push(out)
  }
  decoder.close()
  assert.ok(outputs.length > 0)
  assert.equal(typeof outputs[0].interlaced, 'boolean')
  assert.equal(typeof outputs[0].topFieldFirst, 'boolean')
  assert.equal(typeof outputs[0].repeatPict, 'number')
  const width = outputs[0].width
  const height = outputs[0].height
  const frameBytes = width * height * 3 / 2
  const reference = fs.readFileSync(path.join(FIXTURES_DIR, 'mpeg2.yuv'))
  const refFrames = Math.floor(reference.byteLength / frameBytes)
  assert.ok(refFrames > 0)
  assert.ok(outputs.length >= refFrames)

  let maxError = 0
  for (let frameIndex = 0; frameIndex < refFrames; frameIndex++) {
    const frame = outputs[frameIndex].data
    assert.equal(frame.length, frameBytes)
    const refOffset = frameIndex * frameBytes
    for (let i = 0; i < frameBytes; i++) {
      const error = Math.abs(frame[i] - reference[refOffset + i])
      if (error > maxError) maxError = error
    }
  }
  assert.ok(maxError <= 1, `max YUV difference vs native FFmpeg: ${maxError}`)
})
