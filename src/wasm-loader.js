// Loads pre-compressed Emscripten WASM artifacts (*.wasm.gz).
//
// Browsers fetch the gzip file and decompress it with DecompressionStream;
// Node reads it from disk and uses node:zlib. The decompressed bytes are
// validated and injected into the Emscripten module through instantiateWasm,
// so no runtime HTTP/gzip configuration is required from the static host.

const bytesCache = new Map()

function toUint8Array(buffer) {
  return buffer instanceof Uint8Array
    ? buffer
    : new Uint8Array(buffer)
}

async function fetchWasmBytes(url) {
  if (url.protocol === 'file:') {
    const [{ readFile }, { gunzipSync }] = await Promise.all([
      import('node:fs/promises'),
      import('node:zlib'),
    ])
    const compressed = await readFile(url)
    return toUint8Array(gunzipSync(compressed))
  }

  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`Failed to fetch WASM artifact ${url.href} (HTTP ${response.status})`)
  }
  const buffer = await response.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  // If a proxy already decoded Content-Encoding: gzip, the bytes are raw wasm.
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    return bytes
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      `Browser cannot decompress ${url.href}: DecompressionStream is unavailable`,
    )
  }
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export async function loadWasmBytes(url) {
  const key = url.href
  if (!bytesCache.has(key)) {
    bytesCache.set(key, fetchWasmBytes(url))
  }
  try {
    return await bytesCache.get(key)
  } catch (error) {
    bytesCache.delete(key)
    throw error
  }
}

export async function loadGzippedModule(factory, wasmGzUrl, moduleOptions = {}) {
  if (moduleOptions.wasmBaseUrl) {
    const { wasmBaseUrl, ...rest } = moduleOptions
    moduleOptions = rest
    wasmGzUrl = new URL(wasmGzUrl.pathname.split('/').pop(), wasmBaseUrl)
  }
  if (typeof moduleOptions.instantiateWasm === 'function') {
    return factory(moduleOptions)
  }
  const bytes = await loadWasmBytes(wasmGzUrl)
  if (!WebAssembly.validate(bytes)) {
    throw new Error(`Invalid WASM binary in ${wasmGzUrl.href}`)
  }
  // Emscripten's instantiateWasm hook has no failure callback. Propagate
  // instantiation errors to the caller even if the factory is still waiting.
  return new Promise((resolve, reject) => {
    const result = factory({
      ...moduleOptions,
      instantiateWasm(imports, successCallback) {
        WebAssembly.instantiate(bytes, imports)
          .then(({ instance, module }) => successCallback(instance, module))
          .catch(reject)
        return {}
      },
    })
    Promise.resolve(result).then(resolve, reject)
  })
}
