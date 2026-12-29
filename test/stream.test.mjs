import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import {
  createAudioRemuxer, createDecoder, createPlayer, openTsSource, resolveSeek, TsProbe, TsStreamParser,
  UnknownDurationError,
} from '../player/index.js'
import { createAacEncoder } from '../src/aac-encoder.js'
import { parseMpegAudioHeader } from '../src/audio-frames.js'
import { buildTs } from './ts-builder.mjs'

test('network probing replays every byte on the original live connection and cancels it', async t => {
  const ts = buildTs({ frames: [new Uint8Array(512)], streamType: 0x04 })
  const input = Buffer.concat([Buffer.from([1, 2, 3]), ts])
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    res.write(input)
  })
  const closed = once(server, 'connection').then(([socket]) => once(socket, 'close'))
  server.listen(0, '127.0.0.1')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  await once(server, 'listening')
  const abort = new AbortController()
  const source = await openTsSource(`http://127.0.0.1:${server.address().port}`, { live: true, signal: abort.signal })
  const info = await source.probe()
  assert.equal(info.audio[0].codec, 'mpeg-audio')
  const received = []
  const reader = source.chunks()
  while (Buffer.concat(received).length < input.length) {
    received.push((await reader.next()).value)
  }
  assert.deepEqual(Buffer.concat(received), input)
  assert.equal(requests, 1)
  const waiting = reader.next()
  abort.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await closed
  assert.equal(source.signal.aborted, true)
})

test('a range source preserves absolute offsets across slices and rejects truncated reads', async () => {
  const input = Uint8Array.from({ length: 256 }, (_, i) => i)
  const source = await openTsSource({ size: input.length, readRange: async (start, end) => input.slice(start, end) })
  const slice = source.file.slice(12).slice(24, 28)
  assert.deepEqual([...new Uint8Array(await slice.arrayBuffer())], [36, 37, 38, 39])
  source.close()
  const short = await openTsSource({ size: 20, readRange: async () => input.slice(0, 10) })
  await assert.rejects(short.file.arrayBuffer(), /Short range read/)
  short.close()
})

test('ADTS across arbitrary TS boundaries survives PTS wrap and decodes to PCM', async t => {
  const encoder = await createAacEncoder({ sampleRate: 48000, channels: 2 })
  const decoder = await createDecoder('aac')
  t.after(() => { decoder.close(); encoder.close() })
  const frames = []
  for (let i = 0; i < 3; i++) frames.push(...encoder.encode(new Float32Array(2048)))
  frames.push(...encoder.flush())
  const ptsStart = 2 ** 33 - 1000
  const ts = buildTs({ streamType: 0x0f, frames, framesPerPes: 1, ptsStart })
  const output = []
  const parser = new TsStreamParser({
    audioPid: 0x101, audioCodec: 'aac',
    onAudio: frame => output.push(...decoder.decode(frame.data, frame.pts)),
  })
  for (let i = 0; i < ts.length; i += 37) parser.push(ts.subarray(i, i + 37))
  parser.flush()
  assert.equal(output.length, frames.length)
  assert.equal(output[1].pts, ptsStart + 2880)
  assert.equal(output[0].pcm.length, 2048)
})

test('MPEG audio framing distinguishes Layer II and low sample rate Layer III', () => {
  assert.deepEqual(parseMpegAudioHeader([0xff, 0xfd, 0x84, 0]), {
    layer: 2, sampleRate: 48000, samplesPerFrame: 1152, size: 384,
  })
  assert.deepEqual(parseMpegAudioHeader([0xff, 0xf3, 0x84, 0]), {
    layer: 3, sampleRate: 24000, samplesPerFrame: 576, size: 192,
  })
})

test('remuxer preserves split video packets and emits an AAC PMT even for a silent PID', async t => {
  const ts = buildTs({ frames: [new Uint8Array(700)], streamType: 0x1b })
  const output = []
  const mux = await createAudioRemuxer({
    videoTrack: { pid: 0x101, codec: 'h264' },
    audioTrack: { pid: 0x102, codec: 'ac3' },
    async onData(data) { output.push(data) },
  })
  t.after(() => mux.destroy())
  for (let i = 0; i < ts.length; i += 113) await mux.push(ts.subarray(i, i + 113))
  await mux.flush()
  const bytes = Buffer.concat(output)
  const probe = new TsProbe()
  probe.push(bytes)
  assert.deepEqual(probe.getTracks().map(track => track.codec), ['h264', 'aac'])
  assert.deepEqual(new Uint8Array(bytes.subarray(376)), ts.subarray(376))
})

test('seeking preserves the TS sync offset and propagates range errors', async () => {
  const frame = Uint8Array.of(0, 0, 1, 0x67, 1, 0, 0, 1, 0x65, 2)
  const data = buildTs({ streamType: 0x1b, frames: [frame, frame], framesPerPes: 1 })
  const file = new Blob([new Uint8Array(9), data])
  const track = { codec: 'h264', pid: 0x101 }
  const result = await resolveSeek(file, track, 1, 1, 90000)
  assert.equal(result.playbackFile.size, 188)
  assert.deepEqual(new Uint8Array(await result.playbackFile.arrayBuffer()), data.slice(-188))
  const source = await openTsSource({
    size: file.size,
    async readRange() { throw new Error('Recording unavailable') },
  })
  await assert.rejects(resolveSeek(source.file, track, 1, 1, 90000), /Recording unavailable/)
  source.close()
})

test('time seeking reports a stable error when no duration is available', async t => {
  const ts = buildTs({ streamType: 0x81, frames: [new Uint8Array(256)] })
  const player = await createPlayer({ source: new Blob([ts]) })
  t.after(() => player.destroy())
  await assert.rejects(player.seek(1), error =>
    error instanceof UnknownDurationError && error.code === 'DURATION_UNKNOWN')
})

test('cancelling a remuxer interrupts a stalled output callback', { timeout: 3000 }, async () => {
  const controller = new AbortController()
  const mux = await createAudioRemuxer({
    videoTrack: { pid: 0x101, codec: 'h264' },
    audioTrack: { pid: 0x102, codec: 'eac3' },
    signal: controller.signal,
    onData: () => new Promise(() => {}),
  })
  const pending = mux.flush()
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})
