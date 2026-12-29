#!/usr/bin/env node
// Local static server for demo/index.html.
// Sends COOP/COEP headers so SharedArrayBuffer works for AVS2 pthreads.

import http from 'node:http'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number(process.env.PORT || 4173)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.gz': 'application/gzip',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.ts': 'video/mp2t',
}

function sendText(res, statusCode, text) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...securityHeaders(),
  })
  res.end(text)
}

function securityHeaders() {
  return {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  }
}

// Pages uses the deployment commit. Locally, refresh the worker when any
// player asset changes, including rebuilt WASM files.
async function localWorker(filePath) {
  const source = await fs.promises.readFile(filePath, 'utf8')
  const hash = createHash('sha256').update(source)
  for (const dir of ['demo', 'demo/vendor', 'player', 'src', 'dist']) {
    const folder = path.join(ROOT, dir)
    const files = await fs.promises.readdir(folder, { withFileTypes: true })
    for (const file of files) {
      if (file.isFile() && /\.(js|css|html|webmanifest|svg|png|wasm\.gz)$/.test(file.name)) {
        hash.update(file.name).update(await fs.promises.readFile(path.join(folder, file.name)))
      }
    }
  }
  return source.replace(/^const revision = .*/m, `const revision = '${hash.digest('hex')}'`)
}

async function statFile(filePath) {
  try {
    return await fs.promises.stat(filePath)
  } catch {
    return null
  }
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(res, 405, 'Method Not Allowed')
      return
    }

    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    let pathname
    try {
      pathname = decodeURIComponent(requestUrl.pathname)
    } catch {
      sendText(res, 400, 'Bad Request')
      return
    }
    if (pathname === '/') {
      res.writeHead(302, { Location: '/demo/', ...securityHeaders() })
      res.end()
      return
    }

    let filePath = path.resolve(ROOT, `.${pathname}`)
    if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
      sendText(res, 403, 'Forbidden')
      return
    }

    let stats = await statFile(filePath)
    if (stats?.isDirectory()) {
      if (!pathname.endsWith('/')) {
        res.writeHead(302, { Location: `${pathname}/`, ...securityHeaders() })
        res.end()
        return
      }
      filePath = path.join(filePath, 'index.html')
      stats = await statFile(filePath)
    }
    if (!stats?.isFile()) {
      sendText(res, 404, `Not Found: ${pathname}`)
      return
    }

    if (filePath === path.join(ROOT, 'coi-sw.js')) {
      const worker = await localWorker(filePath)
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.js'], ...securityHeaders() })
      res.end(worker)
      return
    }

    const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stats.size,
      ...securityHeaders(),
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = fs.createReadStream(filePath)
    stream.on('error', () => {
      if (!res.headersSent) {
        sendText(res, 500, 'Internal Server Error')
      } else {
        res.destroy()
      }
    })
    stream.pipe(res)
  } catch (error) {
    if (!res.headersSent) {
      sendText(res, 500, `Internal Server Error: ${error instanceof Error ? error.message : String(error)}`)
    } else {
      res.destroy()
    }
  }
})

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try: PORT=4174 npm run demo`)
    process.exit(1)
  }
  throw error
})

server.listen(PORT, HOST, () => {
  console.log(`decoder_wasm demo server (COOP/COEP enabled)`)
  console.log(`  http://localhost:${server.address().port}/demo/`)
  console.log(`Serving ${ROOT} on ${HOST}:${PORT}`)
})
