// The audio session belongs to the page. Share the playback request across
// players and leave an explicit host policy (e.g. play-and-record) alone.
let playbackUsers = 0

function requestPlaybackSession() {
  try {
    const session = navigator.audioSession
    if (!session) return
    if (playbackUsers === 0) {
      if (session.type !== 'auto') return
      session.type = 'playback'
    }
    if (session.type !== 'playback') return
    playbackUsers++
    let released = false
    return () => {
      if (released) return
      released = true
      playbackUsers--
      try {
        if (!playbackUsers && session.type === 'playback') session.type = 'auto'
      } catch {
        // A browser may restrict session changes during page teardown.
      }
    }
  } catch {
    // Web Audio can still work when the optional Audio Session API is denied.
  }
}

export function createPlaybackAudio(volume, hasAudio) {
  // Request media playback before creating the context so iOS uses the
  // media volume even when the ringer is silenced.
  const releaseAudioSession = hasAudio ? requestPlaybackSession() : undefined
  let ctx
  try {
    ctx = new AudioContext()
    const gain = ctx.createGain()
    gain.gain.value = volume
    gain.connect(ctx.destination)
    const resumePromise = ctx.state === 'running' ? Promise.resolve() : ctx.resume()
    return { ctx, gain, resumePromise, releaseAudioSession }
  } catch (error) {
    releaseAudioSession?.()
    ctx?.close().catch(() => {})
    throw error
  }
}
