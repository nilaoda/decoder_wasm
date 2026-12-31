export type AudioCodec = 'ac3' | 'eac3' | 'aac' | 'aac-latm' | 'mpeg-audio' | 'mp1' | 'mp2' | 'mp3'
export type VideoCodec = 'mpeg2' | 'mpeg2video' | 'h264' | 'avs+' | 'avsplus' | 'avs2'
export type Smoothing = 'off' | 'standard'
export type Deinterlace = 'auto' | 'off' | 'force'
export type Bytes = Uint8Array | ArrayBuffer
export const audioCodecs: readonly AudioCodec[]

export interface Track {
  pid: number
  codec: string
  programNumber?: number
  streamType?: number
  pcrPid?: number
  kind?: 'video' | 'audio' | 'data'
}

export interface ProbeResult {
  tracks: Track[]
  video: Track[]
  audio: Track[]
  bytesRead: number
}

export class TsProbe {
  readonly complete: boolean
  push(chunk: Bytes): void
  getTracks(): Track[]
}
export function createTsProbe(): TsProbe

export interface AccessUnit {
  data: Uint8Array
  pts: number | null
}
export class TsStreamParser {
  constructor(options: {
    videoPid?: number
    videoCodec?: VideoCodec
    audioPid?: number
    audioCodec?: AudioCodec
    initialPts?: number
    onVideo?(frame: AccessUnit): void
    onAudio?(frame: AccessUnit): void
    onPacket?(packet: Uint8Array, pid: number): void
    onDiscontinuity?(pid: number): void
  })
  reset(): void
  push(chunk: Bytes): void
  flush(): void
}

export interface RangeReader {
  size: number
  /** Byte offsets, end exclusive. */
  readRange(start: number, end: number, signal?: AbortSignal): Promise<Bytes>
}
export interface Seekable {
  readonly size: number
  slice(start?: number, end?: number): Seekable
  arrayBuffer(signal?: AbortSignal): Promise<ArrayBuffer>
}
export type TsInput = string | URL | Blob | RangeReader | ReadableStream<Uint8Array>
export interface SourceOptions {
  live?: boolean
  /** Use a single GET for a recording without byte-range support. */
  sequential?: boolean
  headers?: HeadersInit
  signal?: AbortSignal
  maxProbeBytes?: number
}
export interface TsSource {
  readonly live: boolean
  readonly file: Seekable | null
  readonly signal: AbortSignal
  probe(): Promise<ProbeResult>
  chunks(options?: { offset?: number; signal?: AbortSignal }): AsyncGenerator<Uint8Array>
  close(reason?: unknown): void
}
export class TsSourceError extends Error {
  code: string
  status?: number
  cause?: unknown
}
export function openTsSource(input: TsInput, options?: SourceOptions): Promise<TsSource>

export type LiveStatus = 'idle' | 'connecting' | 'probing' | 'buffering' | 'reconnecting'
export interface LiveStatusEvent {
  status: LiveStatus
  attempt?: number
  delay?: number
  reconnect?: boolean
  error?: Error
}
export interface LiveSourceEvent {
  type: 'status' | 'reconnect'
  info?: ProbeResult
  attempt?: number
  status?: LiveStatus
  delay?: number
  error?: Error
}
export interface ReconnectOptions {
  minDelay?: number
  maxDelay?: number
  factor?: number
  stallTimeout?: number
  probeTimeout?: number
}
export interface LiveSourceOptions {
  /** Reuse a previously opened response body for the first connection. */
  initialStream?: ReadableStream<Uint8Array>
  headers?: HeadersInit
  signal?: AbortSignal
  maxProbeBytes?: number
  reconnect?: boolean | ReconnectOptions
  stallTimeout?: number
  probeTimeout?: number
  minDelay?: number
  maxDelay?: number
  factor?: number
  onStatus?(event: LiveStatusEvent): void
}
export interface LiveTsSource extends Omit<TsSource, 'file'> {
  readonly live: true
  readonly file: null
  readonly redactedUrl: string
  readonly status: LiveStatus
  readonly bytesReceived: number
  setReconnect(reconnect?: boolean | ReconnectOptions): boolean
  subscribe(listener: (event: LiveSourceEvent) => void): () => void
}
export class LiveSourceError extends Error {
  code: 'INVALID_URL' | 'CONNECTION_FAILED' | 'HTTP_ERROR' | 'PROBE_TIMEOUT' | 'PROBE_FAILED'
    | 'STALL_TIMEOUT' | 'STREAM_ENDED' | 'LIVE_TRACKS_CHANGED' | string
  status?: number
  info?: ProbeResult
  cause?: unknown
}
export function openLiveTsSource(input: string | URL, options?: LiveSourceOptions): Promise<LiveTsSource>
export function redactUrl(value: string | URL): string
export function readFirstPesTiming(file: Seekable, pid: number, options?: { maxBytes?: number; signal?: AbortSignal }):
  Promise<{ pts: number; dts: number | null } | null>
export function readTsDuration(file: Seekable, videoPid?: number | null, options?: { signal?: AbortSignal; probeSize?: number }):
  Promise<{ duration: number | null; source: 'pcr' | 'pts' | null }>
export function findSeekKeyframe(file: Seekable, video: Track, byte: number, options?: { signal?: AbortSignal }):
  Promise<{ offset: number; pts: number | null; keyOffset: number; keyPts: number | null } | null>
export function resolveSeek(file: Seekable, video: Track | null, time: number, duration: number, firstPts: number | null, options?: { signal?: AbortSignal; offset?: number }):
  Promise<{ playbackFile: Seekable; targetPts: number | null; keyframeTime: number }>

export interface ModuleOptions {
  wasmBaseUrl?: string | URL
  [key: string]: unknown
}
export interface DecoderOptions {
  threads?: number
  singleThread?: boolean
  skipNonReferenceFrames?: 'auto' | boolean
  moduleOptions?: ModuleOptions
}
export interface AudioFrame {
  pcm: Float32Array
  sampleRate: number
  samples: number
  channels: number
  pts: number | null
}
export interface Plane {
  data: Uint8Array
  width: number
  height: number
  stride: number
}
export interface VideoFrame {
  width: number
  height: number
  pts: number
  bitDepth?: number
  interlaced?: boolean
  topFieldFirst?: boolean
  repeatPict?: number
  data?: Uint8Array
  planes?: Plane[]
  colorSpace?: Record<string, number | boolean>
}
export type Codec = AudioCodec | VideoCodec
export interface Decoder<C extends Codec> {
  decode(data: Bytes, pts?: number): Array<C extends AudioCodec ? AudioFrame : VideoFrame>
  flush(): Array<C extends AudioCodec ? AudioFrame : VideoFrame>
  close(): void
}
export class DecoderError extends Error {
  codec: string
  operation: string
  code: string | number
  cause: unknown
}
export function loadDecoder<C extends Codec>(codec: C, options?: DecoderOptions): Promise<{
  module: { HEAPU8: Uint8Array }
  singleThread: boolean
  createDecoder(): Decoder<C>
}>
export function createDecoder<C extends Codec>(codec: C, options?: DecoderOptions): Promise<Decoder<C>>

export interface AudioRemuxerOptions {
  videoTrack: Track
  audioTrack: Track
  bitrate?: number
  signal?: AbortSignal
  wasmBaseUrl?: string | URL
  onData(data: Uint8Array): void | Promise<void>
  onError?(error: Error): void
  onDiscontinuity?(pid: number): void
}
export interface AudioRemuxer {
  push(data: Bytes): Promise<void>
  flush(): Promise<void>
  reset(): void
  destroy(): void
}
export function createAudioRemuxer(options: AudioRemuxerOptions): Promise<AudioRemuxer>
export function isAacTranscodeSupported(): Promise<boolean>
export function createRemuxAudioLoader(mpegts: object, file: Seekable, video: Track, audio: Track): new (...args: unknown[]) => object

export interface LiveLoaderOptions {
  source: LiveTsSource | TsSource
  videoTrack?: Track
  audioTrack?: Track
  onLoading?(codec: string, loading: Promise<unknown>): void
  wasmBaseUrl?: string | URL
  getBufferedAhead?(): number
  maxBufferedSeconds?: number
}
export function createLiveTsLoader(mpegts: object, options: LiveLoaderOptions): new (...args: unknown[]) => object
export function createLiveRemuxAudioLoader(mpegts: object, options: LiveLoaderOptions): new (...args: unknown[]) => object

export interface LiveConfig {
  targetLatency?: number
  maxBufferDuration?: number
  maxBufferBytes?: number
  catchUpOnResume?: boolean
}
export interface MediaInfo {
  videoCodec?: string | null
  audioCodec?: string | null
  width?: number
  height?: number
  bitDepth?: number
  sourceFps?: number | null
  interlaced?: boolean
  audioSampleRate?: number
  audioChannels?: number
  threads?: number
  singleThread?: boolean
}
export interface PlayerStats extends MediaInfo {
  renderBackend: 'webgl2' | 'webgpu' | null
  hdrMode: 'HLG' | 'PQ' | null
  hdrRequested: boolean
  smoothing: Smoothing
  audioOnly: boolean
  renderedFrames: number
  decodedFrames: number
  droppedFrames: number
  renderedFps: number
  decodeFps: number | null
  frameCopyMs: number | null
  renderSubmitMs: number | null
  audioFrames: number
  heapBytes: number
  displayQueue: number
  bufferedBytes?: number
  liveLatency?: number
  elapsed: number
}
export interface PlayOptions extends SourceOptions {
  videoTrack?: Track
  audioTrack?: Track
  videoPid?: number | null
  audioPid?: number | null
  threads?: number | 'auto'
  singleThread?: boolean
  skipNonReferenceFrames?: 'auto' | boolean
  liveConfig?: LiveConfig
  reconnect?: boolean | ReconnectOptions
  onLiveStatus?(event: LiveStatusEvent): void
  audioOffsetMs?: number
}
export interface PlayerOptions extends PlayOptions {
  canvas?: HTMLCanvasElement
  /** Fit within a 16:9 box of this width in pixels. Infinity uses source resolution. */
  canvasLimit?: number
  renderBackend?: 'webgl2' | 'webgpu'
  source?: TsInput | TsSource
  workerUrl?: string | URL
  wasmBaseUrl?: string | URL
  deinterlace?: Deinterlace
  smoothing?: Smoothing
  onStateChange?(state: MediaInfo & { status: 'loading' | 'playing' | 'paused' | 'ended' }): void
  onMediaInfo?(info: MediaInfo): void
  onStats?(stats: PlayerStats): void
  onWarning?(event: { code: string; error?: Error; track?: Track; threads?: number }): void
  onError?(error: Error): void
}
export class UnknownDurationError extends Error {
  readonly code: 'DURATION_UNKNOWN'
}

export interface Player {
  readonly currentTime: number
  open(input: TsInput | TsSource, options?: PlayOptions): Promise<ProbeResult>
  play(): Promise<void>
  pause(): boolean
  stop(): void
  destroy(): void
  reset(): Promise<void>
  push(chunk: Bytes): Promise<void>
  flush(): Promise<void>
  /** Rejects with UnknownDurationError if neither PCR nor PTS yields a duration. */
  seek(seconds: number): Promise<void>
  seekBytes(offset: number): Promise<void>
  setVolume(volume: number): void
  setMuted(muted: boolean): void
  setAudioOffsetMs(ms: number): void
  /** Accepts a positive integer or Infinity. Redraws the last frame when paused. */
  setCanvasLimit(maxWidth: number): void
  setDeinterlace(mode: Deinterlace): Deinterlace
  setSmoothing(mode: Smoothing): Smoothing
}
export function createWasmPlayer(options?: PlayerOptions): Promise<Player>
export const createPlayer: typeof createWasmPlayer
