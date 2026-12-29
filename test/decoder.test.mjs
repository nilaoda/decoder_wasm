import assert from 'node:assert/strict'
import test from 'node:test'
import { createDecoder, DecoderError, loadDecoder } from '../src/decoder.js'

test('shared decoder API drains once and keeps handles independent', async () => {
  const loaded = await loadDecoder('ac3')
  const first = loaded.createDecoder()
  const second = loaded.createDecoder()
  try {
    assert.deepEqual(first.flush(), [])
    assert.deepEqual(first.flush(), [])
    assert.throws(() => first.decode(new Uint8Array()), DecoderError)
    first.close()
    assert.throws(() => first.flush(), { name: 'DecoderError', operation: 'flush', codec: 'ac3' })
    assert.deepEqual(second.decode(new Uint8Array()), [])
  } finally {
    first.close()
    second.close()
  }
})

test('unsupported codecs reject with the original cause', async () => {
  await assert.rejects(createDecoder('unknown'), error =>
    error instanceof DecoderError && error.operation === 'load' && error.cause instanceof RangeError)
})
