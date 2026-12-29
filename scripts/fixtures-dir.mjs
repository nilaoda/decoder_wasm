import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
const workDir = process.env.DECODER_WASM_WORK || path.join(cacheRoot, 'decoder-wasm')
export const FIXTURES_DIR = process.env.FIXTURES_DIR || path.join(workDir, 'fixtures')

export function avsFixture(variable, filename) {
  const supplied = process.env[variable]
  if (!supplied) return path.join(FIXTURES_DIR, filename)
  if (!fs.statSync(supplied, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`${variable} must point to an elementary stream file`)
  }
  return supplied
}
