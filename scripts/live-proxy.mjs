#!/usr/bin/env node
// Optional local HTTP proxy for udpxy streams and MPEG-TS recordings. It forwards a
// single GET stream without buffering and adds CORS headers so an HTTPS demo
// page can fetch a LAN HTTP stream after the browser grants local network
// access. Binds to 127.0.0.1 and only allows private/loopback targets by
// default to avoid becoming an open proxy.

import http from 'node:http'
import { BlockList } from 'node:net'
import https from 'node:https'
import { pipeline } from 'node:stream/promises'
import { lookup } from 'node:dns/promises'

const DEFAULT_PORT = 8080
const DEFAULT_HOST = '127.0.0.1'

function parseArgs(argv) {
  const options = { port: Number(process.env.PORT || DEFAULT_PORT), host: process.env.HOST || DEFAULT_HOST, allowAny: false }
  options.origins = new Set(['https://nilaoda.github.io'])
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port') options.port = Number(argv[++i])
    else if (arg === '--host') options.host = argv[++i]
    else if (arg === '--origin') {
      const origin = new URL(argv[++i])
      if (!['https:', 'http:'].includes(origin.protocol)) throw new Error('Invalid origin')
      options.origins.add(origin.origin)
    } else if (arg === '--allow-any') options.allowAny = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`Unknown option: ${arg}`)
  }
  if (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535) {
    throw new RangeError('Invalid port')
  }
  if (!options.host) throw new RangeError('Invalid host')
  return options
}

function redact(value) {
  try {
    const url = new URL(value)
    const query = [...url.searchParams.keys()].map(key => `${encodeURIComponent(key)}=***`).join('&')
    return `${url.protocol}//${url.host}${url.pathname}${query ? `?${query}` : ''}`
  } catch {
    return '[invalid url]'
  }
}

// BlockList provides CIDR matching, including IPv4-mapped IPv6 addresses.
const localNetworks = new BlockList()
localNetworks.addSubnet('10.0.0.0', 8)
localNetworks.addSubnet('127.0.0.0', 8)
localNetworks.addSubnet('172.16.0.0', 12)
localNetworks.addSubnet('192.168.0.0', 16)
localNetworks.addSubnet('169.254.0.0', 16)
localNetworks.addAddress('::1', 'ipv6')
localNetworks.addSubnet('fc00::', 7, 'ipv6')
localNetworks.addSubnet('fe80::', 10, 'ipv6')

function allowedOrigin(origin, options) {
  if (!origin || options.origins.has(origin)) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol)
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

async function openUpstream(target, options, signal, method, range) {
  for (let redirect = 0; redirect <= 5; redirect++) {
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      throw new Error('Unsupported upstream URL')
    }
    const host = target.hostname.replace(/^\[|\]$/g, '')
    const addresses = await lookup(host, { all: true })
    signal.throwIfAborted()
    if (!options.allowAny && !addresses.every(item =>
      localNetworks.check(item.address, item.family === 4 ? 'ipv4' : 'ipv6'))) {
      return null
    }
    const client = target.protocol === 'https:' ? https : http
    // Connect to the checked addresses, preserving the original Host and TLS name.
    const response = await new Promise((resolve, reject) => {
      const request = client.request(target, {
        method,
        signal, agent: false,
        headers: { Accept: '*/*', ...(range ? { Range: range } : {}) },
        lookup(_hostname, opts, done) {
          if (opts.all) done(null, addresses)
          else done(null, addresses[0].address, addresses[0].family)
        },
      }, resolve)
      request.on('error', reject)
      request.end()
    })
    if (![301, 302, 303, 307, 308].includes(response.statusCode) || !response.headers.location) {
      return response
    }
    response.destroy()
    target = new URL(response.headers.location, target)
  }
  throw new Error('Too many redirects')
}

function corsHeaders() {
  return {
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'cross-origin',
  }
}

function sendText(res, status, message) {
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(message),
    ...corsHeaders(),
  })
  res.end(message)
}

async function handleStream(req, res, options) {
  const origin = req.headers.origin
  if (!allowedOrigin(origin, options)) {
    sendText(res, 403, 'Origin not allowed')
    return
  }
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders())
    res.end()
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendText(res, 405, 'Method Not Allowed')
    return
  }
  const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
  if (requestUrl.pathname !== '/proxy') {
    sendText(res, 404, 'Use /proxy?url=<encoded live stream URL>')
    return
  }
  const targetText = requestUrl.searchParams.get('url')
  if (!targetText) {
    sendText(res, 400, 'Missing url parameter')
    return
  }
  let target
  try {
    target = new URL(targetText)
  } catch {
    sendText(res, 400, 'Invalid target URL')
    return
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    sendText(res, 400, 'Only http and https targets are supported')
    return
  }
  const range = req.headers.range
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/i.test(range)) {
    sendText(res, 400, 'Expected a single byte range')
    return
  }
  const controller = new AbortController()
  const abort = () => controller.abort()
  res.once('close', abort)
  try {
    const response = await openUpstream(target, options, controller.signal, req.method, range)
    if (!response) {
      sendText(res, 403, 'Only local/private network targets are allowed')
      return
    }
    const status = response.statusCode
    for (const name of ['content-range', 'accept-ranges']) {
      if (response.headers[name]) res.setHeader(name, response.headers[name])
    }
    if (status < 200 || status >= 300) {
      response.destroy()
      sendText(res, status, `Upstream returned HTTP ${status}`)
      return
    }
    if (response.headers['content-length']) res.setHeader('Content-Length', response.headers['content-length'])
    res.writeHead(status, { ...corsHeaders(), 'Content-Type': 'video/mp2t' })
    if (req.method === 'HEAD') {
      response.destroy()
      res.end()
      return
    }
    if (!range || range.startsWith('bytes=0-')) console.log(`[live-proxy] ${redact(target.href)} -> streaming`)
    await pipeline(response, res, { signal: controller.signal })
  } catch {
    if (controller.signal.aborted) return
    console.error(`[live-proxy] ${redact(target.href)} -> upstream error`)
    sendText(res, 502, 'Upstream connection failed')
  } finally {
    res.off('close', abort)
  }
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  if (options.help) {
    console.log(`Usage: node scripts/live-proxy.mjs [--port 8080] [--host 127.0.0.1] [--origin https://your-player.example] [--allow-any]

Then open the live stream URL in the player as:
  http://${options.host}:${options.port}/proxy?url=${encodeURIComponent('http://192.168.1.100:4022/rtp/239.1.1.1:1234')}`)
    return
  }
  const server = http.createServer((req, res) => {
    void handleStream(req, res, options).catch((error) => {
      console.error('[live-proxy] request failed:', error instanceof Error ? error.message : error)
      sendText(res, 500, 'Proxy error')
    })
  })
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${options.port} is already in use. Try: node scripts/live-proxy.mjs --port ${options.port + 1}`)
      process.exit(1)
    }
    throw error
  })
  server.listen(options.port, options.host, () => {
    console.log(`decoder_wasm live proxy on http://${options.host}:${server.address().port}`)
    console.log(`Example: http://${options.host}:${server.address().port}/proxy?url=${encodeURIComponent('http://192.168.1.100:4022/rtp/239.1.1.1:1234')}`)
    console.log(options.allowAny ? 'Allowing all targets' : 'Allowing local/private network targets only')
  })
}

main()
