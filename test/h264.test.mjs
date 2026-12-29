import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import { H264FrameSplitter } from '../player/ts-utils.js'
import { FIXTURES_DIR } from '../scripts/fixtures-dir.mjs'
import { loadH264Decoder } from '../src/h264-decoder.js'

function splitH264Es(bytes) {
  const frames = []
  const splitter = new H264FrameSplitter((frame) => frames.push(frame))
  splitter.push(bytes, 0)
  splitter.flush()
  return frames
}

test('H264FrameSplitter splits Annex B access units and keeps SPS/PPS with IDR', () => {
  const start = (type, payload = []) => [0, 0, 0, 1, type, ...payload]
  const sps = start(0x67, [0x64, 0x00, 0x1f])
  const pps = start(0x68, [0xee, 0x3c])
  const idr = start(0x65, [0x88, 0x84, 0x21])
  const bframe = start(0x41, [0x9a, 0x22])
  const es = Uint8Array.from([
    ...sps, ...pps, ...idr,
    ...start(0x06, [0x05, 0x01]),
    ...bframe,
    ...start(0x41, [0x5a, 0x24]),
  ])
  const frames = splitH264Es(es)
  assert.equal(frames.length, 2)
  // SPS/PPS stay at the front of the first access unit.
  assert.deepEqual([...frames[0].data.slice(0, 5)], [0, 0, 0, 1, 0x67])
  assert.deepEqual([...frames[1].data.slice(0, 5)], [0, 0, 0, 1, 0x06])
  assert.ok(frames[1].data.length > 12)
})

test('H.264 WASM decoder matches native FFmpeg YUV420P', { skip: !fs.existsSync(path.join(FIXTURES_DIR, 'h264.es')) && 'run scripts/prepare-fixtures.sh with H264_SAMPLE_TS first' }, async () => {
  const frames = splitH264Es(fs.readFileSync(path.join(FIXTURES_DIR, 'h264.es')))
  assert.ok(frames.length > 0)
  const loaded = await loadH264Decoder()
  const decoder = loaded.createDecoder()
  const outputs = []
  for (const frame of frames) {
    for (const out of decoder.send(frame.data, 0)) {
      outputs.push(out)
    }
  }
  for (const out of decoder.flush()) {
    outputs.push(out)
  }
  decoder.close()
  assert.ok(outputs.length > 0)
  const fieldsPath = path.join(FIXTURES_DIR, 'h264-fields.json')
  if (fs.existsSync(fieldsPath)) {
    const { frames } = JSON.parse(fs.readFileSync(fieldsPath, 'utf8'))
    assert.ok(frames.length > 0 && frames.length <= outputs.length)
    for (const [i, frame] of frames.entries()) {
      assert.equal(outputs[i].interlaced, Boolean(frame.interlaced_frame))
      assert.equal(outputs[i].topFieldFirst, Boolean(frame.top_field_first))
    }
  }

  const width = outputs[0].width
  const height = outputs[0].height
  const frameBytes = width * height * 3 / 2
  const reference = fs.readFileSync(path.join(FIXTURES_DIR, 'h264.yuv'))
  const refFrames = Math.floor(reference.byteLength / frameBytes)
  assert.ok(refFrames > 0)
  assert.ok(outputs.length >= refFrames)
  let maxError = 0
  for (let frameIndex = 0; frameIndex < refFrames; frameIndex++) {
    const frame = outputs[frameIndex].data
    const refOffset = frameIndex * frameBytes
    for (let i = 0; i < frameBytes; i++) {
      const error = Math.abs(frame[i] - reference[refOffset + i])
      if (error > maxError) maxError = error
    }
  }
  assert.ok(maxError <= 1, `max YUV difference vs native FFmpeg: ${maxError}`)
})
