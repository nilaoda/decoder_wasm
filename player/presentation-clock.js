// Map the rAF timestamp to audio time. AudioContext advances in blocks, so
// following each reading directly can move a frame across a vsync boundary.
export class PresentationClock {
  constructor() {
    this.reset()
  }

  reset() {
    this.lastRefresh = null
    this.offset = null
    this.interval = 0
    this.samples = []
  }

  time(timestamp, audioTime, callbackTime) {
    const elapsed = timestamp - this.lastRefresh
    const measured = audioTime * 1000 - callbackTime
    if (this.lastRefresh === null || elapsed <= 0 || elapsed > 100
        || Math.abs(measured - this.offset) > 40) {
      this.reset()
      this.offset = measured
    } else {
      // Use the median to ignore missed callbacks, including during startup.
      this.samples.push(elapsed)
      if (this.samples.length === 9) {
        this.samples.sort((a, b) => a - b)
        this.interval = this.samples[4]
        this.samples.length = 0
      }
      const drift = measured - this.offset
      // Ignore audio block jitter and gradually follow hardware clock drift.
      if (Math.abs(drift) > 2) {
        const limit = elapsed * 0.003
        this.offset += Math.max(-limit, Math.min(limit, drift * 0.01))
      }
    }
    this.lastRefresh = timestamp
    // Sample the centre of the refresh window. At 50 fps on 60 Hz this
    // distributes five source frames over six refreshes without retiming audio.
    return (timestamp + this.offset + this.interval / 2) / 1000
  }
}
