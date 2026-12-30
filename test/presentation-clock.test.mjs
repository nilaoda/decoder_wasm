import assert from 'node:assert/strict'
import test from 'node:test'
import { PresentationClock } from '../player/presentation-clock.js'

test('50 fps holds one frame every six refreshes despite audio block jitter', () => {
  const clock = new PresentationClock()
  const holds = []
  let previous
  for (let tick = 0; tick < 132; tick++) {
    const vsync = tick * 1000 / 60
    const callback = vsync + (tick % 4)
    const audio = Math.floor(callback * 48 / 128) * 128 / 48000
    const frame = Math.floor(clock.time(vsync, audio, callback) * 50)
    if (tick >= 12 && frame === previous) holds.push(tick)
    previous = frame
  }
  assert.equal(holds.length, 20)
  assert.ok(holds.every((tick, i) => tick === holds[0] + i * 6))
})

test('a delayed refresh or a new audio timeline reanchors presentation time', () => {
  const clock = new PresentationClock()
  clock.time(1000, 1, 1000)
  assert.equal(clock.time(8000, 1.5, 8000), 1.5)
  assert.equal(clock.time(8016, 0, 8016), 0)
})
