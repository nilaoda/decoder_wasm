import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { AvsPlusDecoder, createAvsPlusDecoder } from '../src/avs-plus-decoder.js'
import { avsFixture } from '../scripts/fixtures-dir.mjs'
import { splitAvsFrames } from '../src/avs-frames.js'

test('splitAvsFrames separates pictures and keeps sequence headers with the next picture', () => {
  const es = new Uint8Array([
    0x00, 0x00, 0x01, 0xb0, 0xaa,                   // sequence header
    0x00, 0x00, 0x01, 0xb3, 0xbb,                   // I picture
    0x00, 0x00, 0x01, 0x00, 0xcc,                   // slice
    0x00, 0x00, 0x01, 0xb6, 0xdd,                   // P picture
    0x00, 0x00, 0x01, 0x00, 0xee,                   // slice
    0x00, 0x00, 0x01, 0xb0, 0xff,                   // next sequence header
    0x00, 0x00, 0x01, 0xb3, 0x11,                   // next I picture
  ])
  const frames = splitAvsFrames(es)
  assert.equal(frames.length, 3)
  assert.deepEqual([...frames[0]], [0x00, 0x00, 0x01, 0xb0, 0xaa, 0x00, 0x00, 0x01, 0xb3, 0xbb, 0x00, 0x00, 0x01, 0x00, 0xcc])
  assert.deepEqual([...frames[1]], [0x00, 0x00, 0x01, 0xb6, 0xdd, 0x00, 0x00, 0x01, 0x00, 0xee])
  assert.deepEqual([...frames[2]], [0x00, 0x00, 0x01, 0xb0, 0xff, 0x00, 0x00, 0x01, 0xb3, 0x11])
})

for (const spec of [
  { name: 'avsplus_576', variable: 'AVS_PLUS_P_ES', width: 720, height: 576 },
  { name: 'avsplus_1080', variable: 'AVS_PLUS_1080_ES', width: 1920, height: 1080 },
]) {
  const esPath = avsFixture(spec.variable, `${spec.name}.es`)
  test(`AVS+ WASM decodes ${spec.width}x${spec.height} and matches native YUV when reference exists`, { skip: !fs.existsSync(esPath) && `set ${spec.variable} or run npm run fixtures` }, async (t) => {
    const frames = splitAvsFrames(fs.readFileSync(esPath))
    assert.ok(frames.length > 0)
    const decoder = await createAvsPlusDecoder()
    t.after(() => decoder.close())
    assert.ok(decoder instanceof AvsPlusDecoder)

    const referencePath = path.join(path.dirname(esPath), path.parse(esPath).name + '.yuv')
    const referenceFd = fs.existsSync(referencePath) ? fs.openSync(referencePath, 'r') : null
    if (referenceFd !== null) t.after(() => fs.closeSync(referenceFd))
    const frameSize = spec.width * spec.height * 3 / 2
    let referenceBuffer = null
    let outputFrames = 0

    const checkFrames = (decoded) => {
      for (const frame of decoded) {
        assert.equal(frame.width, spec.width)
        assert.equal(frame.height, spec.height)
        assert.equal(frame.format, 'yuv420p')
        assert.equal(frame.data.length, frameSize)
        if (referenceFd !== null) {
          if (referenceBuffer === null) {
            referenceBuffer = Buffer.alloc(frameSize)
          }
          const read = fs.readSync(referenceFd, referenceBuffer, 0, frameSize, outputFrames * frameSize)
          assert.equal(read, frameSize)
          assert.ok(Buffer.compare(frame.data, referenceBuffer) === 0, `frame ${outputFrames} differs from native reference`)
        }
        outputFrames++
      }
    }

    for (let i = 0; i < frames.length; i++) {
      checkFrames(decoder.send(frames[i], i * 3600))
    }
    checkFrames(decoder.flush())
    assert.equal(outputFrames, frames.length)
    assert.deepEqual(decoder.flush(), [])
    if (referenceFd !== null) {
      assert.equal(outputFrames * frameSize, fs.statSync(referencePath).size)
    }
  })
}

test('AVS+ tolerates zero padding before the second field of a 1080i picture', async (t) => {
  const file = avsFixture('AVS_PLUS_1080_ES', 'avsplus_1080.es')
  if (!fs.existsSync(file)) return t.skip('set AVS_PLUS_1080_ES or run npm run fixtures')

  const [first] = splitAvsFrames(fs.readFileSync(file))
  assert.ok(first)
  const unit = Buffer.from(first)
  const picture = unit.indexOf('000001b3', 0, 'hex')
  // No time code, progressive_frame = 0, picture_structure = 0.
  if (picture < 0 || (unit[picture + 7] & 0x80) || (unit[picture + 8] & 0x30)) {
    return t.skip('requires a field-coded I picture without time code')
  }
  // Each field of a 1080i picture occupies 34 macroblock rows.
  const boundary = unit.indexOf('00000122', picture + 4, 'hex')
  assert.ok(boundary > 0)
  const padded = Buffer.concat([unit.subarray(0, boundary), Buffer.alloc(4096), unit.subarray(boundary)])

  async function decode(bytes) {
    const decoder = await createAvsPlusDecoder()
    try {
      const frames = [...decoder.send(bytes), ...decoder.flush()]
      assert.equal(frames.length, 1)
      return frames[0].data
    } finally {
      decoder.close()
    }
  }

  assert.equal(Buffer.compare(await decode(padded), await decode(unit)), 0)
})
