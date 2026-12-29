import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const input = process.argv[2]
if (!input) {
  console.error('Usage: node scripts/compress-wasm.mjs <file.wasm>')
  process.exit(1)
}
const raw = fs.readFileSync(input)
const compressed = zlib.gzipSync(raw, { level: 9 })
const output = `${input}.gz`
fs.writeFileSync(output, compressed)
fs.unlinkSync(input)
console.log(`${path.basename(input)}: ${raw.length} -> ${compressed.length} bytes (${path.basename(output)})`)
