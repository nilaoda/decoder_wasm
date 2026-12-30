import { inspectPesPayload } from './ts-seek.js'

// All durations are in seconds. Only compressed access units are kept here;
// decoded pictures are bounded separately by the renderer queue.
export class LiveBuffer {
  constructor(session, config, reset) {
    this.session = session
    this.reset = reset
    this.target = config.targetLatency ?? 0.35
    this.maximum = config.maxBufferDuration ?? 5
    this.byteLimit = config.maxBufferBytes ?? 32 * 1024 * 1024
    this.catchUp = config.catchUpOnResume !== false
    if (!(this.target >= 0 && this.target < this.maximum && Number.isFinite(this.maximum)
      && Number.isSafeInteger(this.byteLimit) && this.byteLimit > 0)) {
      throw new RangeError('Invalid live buffer limits')
    }
    this.preRoll = this.target
    this.bytes = 0
    this.waitForKey = Boolean(session.hasVideo)
    this.lastVideo = null
    this.lastAudio = null
  }

  get latency() {
    const session = this.session
    if (this.lastVideo == null || session.timelineStartPts == null) return 0
    const position = session.ctx.currentTime - session.startCtxTime
    return Math.max(0, (this.lastVideo - session.timelineStartPts) / 90000 - position)
  }

  resume() {
    // At EOF there is no future keyframe to catch up to.
    if (!this.session.readerDone && this.catchUp && this.latency > this.target + 0.5) this.discontinuity()
  }

  discontinuity() {
    this.preRoll = Math.min(0.08, this.target)
    this.bytes = 0
    this.lastVideo = null
    this.lastAudio = null
    this.waitForKey = this.session.hasVideo
    this.reset()
  }

  enqueue(frame, video) {
    const session = this.session
    const previous = video ? this.lastVideo : this.lastAudio
    const pts = frame.pts
    const jump = previous !== null && pts !== null && Math.abs(pts - previous) > 180000
    const queue = video ? session.videoEsQueue : session.audioEsQueue
    const oldest = queue[0]?.pts
    const overflow = (video && this.latency > this.maximum)
      || this.bytes + frame.data.length > this.byteLimit
      || (oldest != null && pts !== null && pts - oldest > this.maximum * 90000)
      || queue.length >= 2048
    if (jump || overflow) this.discontinuity()
    if (frame.data.length > this.byteLimit) return
    if (this.waitForKey) {
      if (!video) return
      const header = inspectPesPayload(session.videoCodec, frame.data.subarray(0, 65536))
      if (!header.hasKey) return
      this.waitForKey = false
    }
    if (video) this.lastVideo = pts
    else this.lastAudio = pts
    this.bytes += frame.data.length
    queue.push(frame)
  }

  consume(item) {
    this.bytes -= item.data.length
  }
}
