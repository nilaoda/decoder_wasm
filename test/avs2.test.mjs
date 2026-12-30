import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import test from 'node:test'

import { Avs2Decoder, createAvs2Decoder } from '../src/avs2-decoder.js'
import { Avs2SingleDecoder, createAvs2SingleDecoder } from '../src/avs2-single-decoder.js'
import { Avs2ReferenceFilter } from '../src/avs2-reference-filter.js'
import { avsFixture } from '../scripts/fixtures-dir.mjs'
import { TsStreamParser } from '../player/ts-utils.js'
import { buildTs } from './ts-builder.mjs'
import { splitAvs2Frames } from '../src/avs2-frames.js'

const ES_PATH = avsFixture('AVS2_ES', 'avs2_4k.es')

test('splitAvs2Frames follows AVS2 picture boundaries and keeps sequence headers', () => {
  const es = new Uint8Array([
    0x00, 0x00, 0x01, 0xb1, 0xaa,             // sequence end (prefix)
    0x00, 0x00, 0x01, 0xb0, 0xbb,             // sequence header
    0x00, 0x00, 0x01, 0xb3, 0xcc,             // I picture
    0x00, 0x00, 0x01, 0x00, 0xdd,             // slice
    0x00, 0x00, 0x01, 0xb6, 0xee,             // P picture
    0x00, 0x00, 0x01, 0x00, 0xff,             // slice
    0x00, 0x00, 0x01, 0xb0, 0x11,             // next sequence header
    0x00, 0x00, 0x01, 0xb3, 0x22,             // next I picture
  ])
  const frames = splitAvs2Frames(es)
  assert.equal(frames.length, 3)
  assert.deepEqual([...frames[0]], [0, 0, 1, 0xb1, 0xaa, 0, 0, 1, 0xb0, 0xbb, 0, 0, 1, 0xb3, 0xcc, 0, 0, 1, 0, 0xdd])
  assert.deepEqual([...frames[1]], [0, 0, 1, 0xb6, 0xee, 0, 0, 1, 0, 0xff])
  assert.deepEqual([...frames[2]], [0, 0, 1, 0xb0, 0x11, 0, 0, 1, 0xb3, 0x22])
})

test('AVS2 retains the PES timestamp when a sequence end precedes the next header', () => {
  const frames = [
    [0, 0, 1, 0xb6, 1],
    [0, 0, 1, 0xb1, 0, 0, 1, 0xb0, 2, 0, 0, 1, 0xb3, 3],
    [0, 0, 1, 0xb6, 4],
  ]
  const timestamps = []
  const parser = new TsStreamParser({
    videoPid: 0x101,
    videoCodec: 'avs2',
    onVideo: frame => timestamps.push(frame.pts),
  })
  parser.push(buildTs({ frames, streamType: 0xd2, framesPerPes: 1 }))
  parser.flush()
  assert.deepEqual(timestamps, [90000, 92880, 95760])
})

test('AVS2 can close after DPB allocation fails', {
  skip: !fs.existsSync(ES_PATH) && 'set AVS2_ES or run npm run fixtures',
}, async t => {
  const frames = splitAvs2Frames(fs.readFileSync(ES_PATH)).slice(0, 6)
  const filter = new Avs2ReferenceFilter('never')
  for (const frame of frames) filter.shouldKeep(frame)
  const seq = filter.sequence
  if (!seq || seq.width * seq.height < 6_000_000) return t.skip('requires a 4K sequence header')
  const decoder = await createAvs2Decoder({ threads: 4 })
  t.after(() => decoder.close())
  const grow = WebAssembly.Memory.prototype.grow
  t.mock.method(WebAssembly.Memory.prototype, 'grow', function (pages) {
    if (pages > 1024) throw new RangeError('Simulated memory pressure')
    return grow.call(this, pages)
  })
  assert.throws(() => {
    for (const frame of frames) decoder.send(frame)
  }, { code: 'AVS2_DPB_ALLOC_FAILED' })
  decoder.close()
})

test('AVS2 WASM (SIMD + pthreads) decodes AVS2 frames consistently', { skip: !fs.existsSync(ES_PATH) && 'set AVS2_ES or run npm run fixtures' }, async () => {
  const frames = splitAvs2Frames(fs.readFileSync(ES_PATH)).slice(0, 6)
  assert.ok(frames.length > 0)
  const decoder = await createAvs2Decoder({ threads: 4, copyFrames: true })
  assert.ok(decoder instanceof Avs2Decoder)
  assert.equal(decoder.threads, 4)

  const decoded = []
  const collect = (frame) => {
    if (!frame) return
    assert.ok(frame.width > 0 && frame.height > 0)
    assert.ok([8, 10].includes(frame.bitDepth))
    assert.equal(frame.bytesPerSample, Math.ceil(frame.bitDepth / 8))
    assert.equal(frame.planes.length, 3)
    decoded.push(crypto.createHash('md5').update(frame.planes[0].data).update(frame.planes[1].data).update(frame.planes[2].data).digest('hex'))
    decoder.release()
  }
  for (let i = 0; i < frames.length; i++) {
    decoder.send(frames[i], i * 1800)
    for (;;) {
      const frame = decoder.receive()
      if (!frame) break
      collect(frame)
    }
  }
  for (;;) {
    const frame = decoder.flush()
    if (!frame) break
    collect(frame)
  }
  decoder.close()
  assert.equal(decoded.length, frames.length)
  if (process.env.AVS2_FIRST_FRAME_MD5) {
    assert.equal(decoded[0], process.env.AVS2_FIRST_FRAME_MD5.toLowerCase())
  }
})

test('AVS2 single-thread WASM matches the pthread decoder output', { skip: !fs.existsSync(ES_PATH) && 'set AVS2_ES or run npm run fixtures' }, async () => {
  // Exercise both normal output and EOF draining beyond the reorder window.
  const frames = splitAvs2Frames(fs.readFileSync(ES_PATH)).slice(0, 20)
  assert.ok(frames.length > 0)
  const multi = await createAvs2Decoder({ threads: 8, copyFrames: true })
  const single = await createAvs2SingleDecoder({ threads: 4, copyFrames: true })
  assert.ok(single instanceof Avs2SingleDecoder)
  assert.equal(single.threads, 1)

  const watch = async (decoder) => {
    const hashes = []
    const collect = (frame) => {
      if (!frame) return
      const hash = crypto.createHash('md5')
      for (const plane of frame.planes) hash.update(plane.data)
      hashes.push([frame.pts, hash.digest('hex')])
      decoder.release()
    }
    for (let i = 0; i < frames.length; i++) {
      decoder.send(frames[i], i * 1800)
      for (;;) {
        const frame = decoder.receive()
        if (!frame) break
        collect(frame)
      }
    }
    for (;;) {
      const frame = decoder.flush()
      if (!frame) break
      collect(frame)
    }
    decoder.close()
    return hashes
  }

  const [multiHashes, singleHashes] = await Promise.all([watch(multi), watch(single)])
  assert.deepEqual(singleHashes, multiHashes)
  assert.equal(singleHashes.length, frames.length)
})


test('AVS2 skipping preserves reference frames in display order across thread counts', { skip: !fs.existsSync(ES_PATH) && 'set AVS2_ES or run npm run fixtures' }, async () => {
  // Cross several reorder windows so skipped pictures must release old references.
  const frames = splitAvs2Frames(fs.readFileSync(ES_PATH)).slice(0, 40)
  assert.ok(frames.length > 0)

  const watch = async (decoder) => {
    const pictures = []
    const collect = (frame) => {
      if (!frame) return
      const hash = crypto.createHash('md5')
      for (const plane of frame.planes) hash.update(plane.data)
      pictures.push([frame.pts, hash.digest('hex')])
      decoder.release()
    }
    for (let i = 0; i < frames.length; i++) {
      decoder.send(frames[i], i * 1000)
      for (;;) {
        const frame = decoder.receive()
        if (!frame) break
        collect(frame)
      }
    }
    for (;;) {
      const frame = decoder.flush()
      if (!frame) break
      collect(frame)
    }
    decoder.close()
    return pictures
  }

  const full = await createAvs2SingleDecoder({ copyFrames: true })
  const fullFrames = await watch(full)
  assert.equal(fullFrames.length, frames.length)
  for (const mode of ['auto', true]) {
    const filter = new Avs2ReferenceFilter(mode)
    const kept = frames.map(frame => filter.shouldKeep(frame))
    const expected = fullFrames.filter(([pts]) => kept[pts / 1000])
    const skipped = await createAvs2SingleDecoder({ copyFrames: true, skipNonReferenceFrames: mode })
    assert.deepEqual(await watch(skipped), expected)
    const threaded = await createAvs2Decoder({ threads: 4, copyFrames: true, skipNonReferenceFrames: mode })
    assert.deepEqual(await watch(threaded), expected)
  }
})
