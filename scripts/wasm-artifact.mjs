import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function wasmArtifact(prefix) {
  const jsPath = path.join(ROOT, 'dist', `${prefix}_decoder.js`)
  const gzPath = path.join(ROOT, 'dist', `${prefix}_decoder.wasm.gz`)
  const gzip = fs.readFileSync(gzPath)
  if (gzip.length < 4) {
    throw new Error(`Invalid gzip artifact: ${gzPath}`)
  }
  return {
    jsBytes: fs.statSync(jsPath).size,
    gzipBytes: gzip.length,
    rawBytes: gzip.readUInt32LE(gzip.length - 4),
  }
}
