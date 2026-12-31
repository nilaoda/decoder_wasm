# decoder_wasm

**[Live demo](https://nilaoda.github.io/decoder_wasm/demo/)** · [简体中文](README.md)

Decode AVS+, AVS2, H.264, MPEG-2, AC-3, E-AC-3, AAC and MPEG Audio, or encode AAC-LC with WebAssembly in browsers and Node.js. The repository includes prebuilt modules that load on demand and an MPEG-TS player for local files, on-demand recordings and live streams.

The player supports **AVS2 HDR rendering (HLG and PQ)**. It prefers WebGPU and falls back to WebGL2 if initialization fails. HDR output requires a compatible browser, operating system and display. For HLG video on WebGPU, you can adjust HDR brightness or switch to SDR tone mapping.

Install the player as a standalone app or use it offline in your browser once caching is complete. [Installation and updates](docs/guide.en.md#installation-and-offline-playback)

## Run locally

With Node.js 22 or later, run this command from the project root.

```bash
npm run demo
```

Open the URL printed in the terminal, drop a TS file with 188-byte packets and select your tracks. The browser reads the file locally. Use **打开网络地址** to play HTTP/HTTPS MPEG-TS recordings or live streams such as udpxy. Seeking requires byte-range support and a detectable duration. [Network playback](docs/guide.en.md#player)

The demo server enables cross-origin isolation for multithreaded AVS2. HEVC playback requires browser and OS support through MSE. The player can transcode AC-3 and E-AC-3 to stereo AAC in real time.

**iOS Safari** — Open the player over HTTPS, even on a LAN. Some versions of Safari may apply Enhanced Security to HTTP pages and restrict just-in-time compilation (JIT). This can slow down single-threaded WebAssembly decoding even when the video is already in memory. In one iPhone test, the same 1080i H.264 clip decoded at 3.4 fps over HTTP and 114.2 fps over HTTPS, including frame copies. [WebKit HTTP policy](https://github.com/WebKit/WebKit/commit/389048b3fa78d076fdf31b5705dd43b088882a32)

## Performance

Codec throughput on Apple M4 with Node.js 22.21.0. Browser playback also involves demuxing, synchronization and rendering.

| Codec | Sample | Threads | WASM throughput |
| --- | --- | ---: | ---: |
| AVS2 | 4K50 10-bit | 2 | 57.9 fps |
| AVS2 | 4K50 10-bit | 4 | 80.1 fps |
| AVS2 | 4K50 10-bit | 8 | 118.8 fps |
| AVS+ | 1920×1080 | 1 | 87.3 fps |
| H.264 | 1920×1080 | 1 | 62.2 fps |
| MPEG-2 | 1920×1080 | 1 | 274.3 fps |
| AC-3 / E-AC-3 | 48 kHz 5.1 | 1 | 661× / 676× real time |
| AAC-LC encoding | 48 kHz stereo, 192 kbps | 1 | ~87× real time |

## Documentation

- [Browser SDK](docs/sdk.md) · HTTP live streams, range playback, audio remuxing and TypeScript integration (Chinese)
- [Player](docs/guide.en.md#player) · [Decoder API](docs/guide.en.md#decode-elementary-streams) · [Build and release](docs/guide.en.md#build-and-release) · [Tests and benchmarks](docs/guide.en.md#tests-and-benchmarks)
- In Chinese · [Detailed benchmarks](docs/performance.md) · [Codec examples](docs/api.md) · [Implementation notes](docs/internals.md)

## License and credits

[GPL-3.0-only](LICENSE) · [Third-party licenses and patent considerations](THIRD_PARTY_NOTICES.md)

DeepSeek V4.1 Flash generated the initial project code. GPT 6.3 Astra (OpenAI Codex) contributed to code review, decoder compatibility fixes, testing and the player UI redesign.
