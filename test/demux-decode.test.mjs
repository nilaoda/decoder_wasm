import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { Ac3Decoder, loadAc3Decoder } from '../src/ac3-decoder.js'
import { splitFrames } from '../src/audio-frames.js'
import { TsAudioDemuxer } from '../src/ts-demuxer.js'
import { FIXTURES_DIR } from '../scripts/fixtures-dir.mjs'
import { ac3Descriptor, buildTs, eac3Descriptor } from './ts-builder.mjs'

const fixtureAvailable = fs.existsSync(path.join(FIXTURES_DIR, 'ac3.bin')) &&
  fs.existsSync(path.join(FIXTURES_DIR, 'eac3.bin'))

function readFixture(codec) {
  const raw = fs.readFileSync(path.join(FIXTURES_DIR, `${codec}.bin`))
  const refBuffer = fs.readFileSync(path.join(FIXTURES_DIR, `${codec}.f32`))
  const ref = new Float32Array(refBuffer.buffer, refBuffer.byteOffset, refBuffer.byteLength / 4)
  return { raw, frames: splitFrames(raw, codec).frames, ref }
}

test('decodes AC-3 and E-AC-3 fixtures matching native FFmpeg PCM', { skip: !fixtureAvailable && 'run scripts/prepare-fixtures.sh first' }, async () => {
  const loaded = await loadAc3Decoder()
  for (const codec of ['ac3', 'eac3']) {
    const { frames, ref } = readFixture(codec)
    const samples = frames.reduce((sum, frame) => sum + frame.header.samplesPerFrame, 0)
    assert.ok(samples > 0)
    const channels = ref.length / samples
    const decoder = loaded.createDecoder()
    let referenceOffset = 0
    let maxDiff = 0
    let decodedFrames = 0
    for (const frame of frames) {
      const out = decoder.decode(frame.data, referenceOffset)
      if (!out) {
        continue
      }
      decodedFrames += 1
      assert.equal(out.sampleRate, frame.header.sampleRate)
      assert.equal(out.channels, channels)
      assert.equal(out.samples, frame.header.samplesPerFrame)
      const referenceSamples = ref.subarray(referenceOffset, referenceOffset + out.pcm.length)
      assert.equal(referenceSamples.length, out.pcm.length)
      for (let i = 0; i < out.pcm.length; i++) {
        const diff = Math.abs(out.pcm[i] - referenceSamples[i])
        if (diff > maxDiff) {
          maxDiff = diff
        }
      }
      referenceOffset += out.pcm.length
    }
    decoder.close()
    assert.equal(decodedFrames, frames.length)
    assert.equal(referenceOffset, ref.length)
    assert.ok(maxDiff < 1e-5, `${codec} max PCM diff ${maxDiff}`)
  }
})

test('decoder flushes without extra frames and rejects closed handles', async () => {
  const decoder = await import('../src/ac3-decoder.js').then((module) => module.createDecoder())
  assert.ok(decoder instanceof Ac3Decoder)
  assert.equal(decoder.flush(), null)
  decoder.close()
  assert.throws(() => decoder.decode(new Uint8Array([0x0b, 0x77])), /closed/)
})

function makeAudioFrames(codec) {
  // 512-byte frames, 1536 samples at 48 kHz. The demuxer only reads headers.
  const header = codec === 'ac3'
    ? [0x0b, 0x77, 0, 0, 16, 0x40]
    : [0x0b, 0x77, 0, 0xff, 0x30, 0x80]
  return Array.from({ length: 5 }, (_, index) => {
    const frame = new Uint8Array(512).fill(index)
    frame.set(header)
    return frame
  })
}

test('TS demuxer extracts AC-3/E-AC-3 ES frames from ATSC and DVB signalling', () => {
  const ac3Frames = makeAudioFrames('ac3')
  const eac3Frames = makeAudioFrames('eac3')

  const cases = [
    { codec: 'ac3', frames: ac3Frames, streamType: 0x81, descriptors: [] },
    { codec: 'eac3', frames: eac3Frames, streamType: 0x87, descriptors: [] },
    { codec: 'ac3', frames: ac3Frames, streamType: 0x06, descriptors: ac3Descriptor() },
    { codec: 'eac3', frames: eac3Frames, streamType: 0x06, descriptors: eac3Descriptor() },
  ]

  for (const testCase of cases) {
    const ts = buildTs({
      frames: testCase.frames,
      streamType: testCase.streamType,
      descriptors: testCase.descriptors,
    })
    const demuxer = new TsAudioDemuxer()
    const output = []
    // Feed small odd-sized chunks to exercise transport packet reassembly.
    for (let offset = 0; offset < ts.length; offset += 137) {
      output.push(...demuxer.push(ts.subarray(offset, offset + 137)))
    }
    output.push(...demuxer.flush())

    assert.deepEqual(demuxer.trackList(), [{ pid: 0x101, codec: testCase.codec }])
    assert.equal(output.length, testCase.frames.length)
    for (let i = 0; i < output.length; i++) {
      assert.equal(output[i].codec, testCase.codec)
      assert.equal(output[i].pid, 0x101)
      assert.deepEqual(output[i].data, new Uint8Array(testCase.frames[i]))
      assert.equal(output[i].pts, 90000 + i * 2880)
    }
  }
})

test('Dolby sync frames use their own bitstream ID even when the PMT disagrees', () => {
  const [ac3] = makeAudioFrames('ac3')
  const [eac3] = makeAudioFrames('eac3')
  const invalid = Uint8Array.of(0x0b, 0x77, 0, 0, 16, 0xf8)
  for (const streamType of [0x81, 0x87]) {
    const ts = buildTs({ streamType, frames: [invalid, eac3, ac3], framesPerPes: 3 })
    const demuxer = new TsAudioDemuxer()
    const output = [...demuxer.push(ts), ...demuxer.flush()]
    assert.deepEqual(output.map(frame => frame.data), [eac3, ac3])
    assert.deepEqual(output.map(frame => frame.pts), [90000, 92880])
  }
})

test('TS demuxer keeps split headers and previously returned frames', () => {
  const frame = new Uint8Array(128)
  frame.set([0x0b, 0x77])
  const ptsStart = 2 ** 32 + 90000
  const ts = buildTs({ frames: [frame], streamType: 0x81, chunkSize: 4, ptsStart })
  const demuxer = new TsAudioDemuxer()
  const output = demuxer.push(ts)
  assert.equal(output.length, 1)
  demuxer.flush()
  assert.equal(output[0].pts, ptsStart)
  assert.deepEqual(output[0].data, frame)
})

test('TS demuxer skips unsupported private audio instead of decoding it as AC-3', () => {
  const ts = buildTs({
    frames: makeAudioFrames('ac3'),
    streamType: 0x06,
    descriptors: [0x05, 0x04, 0x44, 0x52, 0x41, 0x31],
  })
  const demuxer = new TsAudioDemuxer()
  assert.deepEqual(demuxer.push(ts), [])
  assert.deepEqual(demuxer.trackList(), [])
})

test('TS demuxer reassembles frames split across PES packets', () => {
  const frames = makeAudioFrames('eac3')
  // 300-byte PES payloads cut every 512-byte frame into multiple PES packets.
  const ts = buildTs({ frames, streamType: 0x87, chunkSize: 300 })
  const demuxer = new TsAudioDemuxer()
  const output = [...demuxer.push(ts), ...demuxer.flush()]
  assert.equal(output.length, frames.length)
  for (let i = 0; i < output.length; i++) {
    assert.deepEqual(output[i].data, new Uint8Array(frames[i]))
  }
})

test('TS demuxer handles frames spanning multiple TS packets', () => {
  const frames = makeAudioFrames('ac3')
  const ts = buildTs({ frames, streamType: 0x81, framesPerPes: 1 })
  const demuxer = new TsAudioDemuxer()
  const output = [...demuxer.push(ts), ...demuxer.flush()]
  assert.equal(output.length, frames.length)
  for (let i = 0; i < output.length; i++) {
    assert.deepEqual(output[i].data, new Uint8Array(frames[i]))
  }
})
