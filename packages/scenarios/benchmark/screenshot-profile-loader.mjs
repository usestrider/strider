// Opt-in in-memory loader hooks for screenshot pipeline attribution.
// No browser source files are modified on disk; never load during uninstrumented control runs.
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { registerHooks } from "node:module"

export const LOADER_KEY = Symbol.for("strider.screenshotProfile.loader")
export const HOOKS_KEY = Symbol.for("strider.screenshotProfile.hooks")

const installed = new Set()
const sources = {}
const loaderHash = createHash("sha256").update(fs.readFileSync(import.meta.filename)).digest("hex")

const state = {
  installed,
  sources,
  loaderHash,
  requiredSuffixes: [
    "/protocol/Transport.ts",
    "/internal/protocolClient.ts",
    "/internal/adapterKit.ts"
  ]
}

Object.assign(globalThis, { [LOADER_KEY]: state })

const patches = [
  [
    "/protocol/Transport.ts",
    [
      [
        "let size = 0",
        "let size = 0\n  let __spFirstChunkAt = undefined\n  let __spChunkCount = 0\n  let __spLastByteLength = 0\n  let __spDecodeStart = 0\n  let __spDecodeEnd = 0"
      ],
      [
        "const total = size + last.length",
        "const total = size + last.length\n    __spLastByteLength = total\n    __spDecodeStart = performance.now()"
      ],
      [
        "return decoder.decode(bytes)",
        "const __spDecoded = decoder.decode(bytes)\n      __spDecodeEnd = performance.now()\n      return __spDecoded"
      ],
      [
        "let start = 0",
        "const __spChunkAt = performance.now()\n    let start = 0"
      ],
      [
        "emit(decode(chunk.subarray(start, end)))",
        "const __spMsg = decode(chunk.subarray(start, end))\n      const __spHooks = globalThis[Symbol.for(\"strider.screenshotProfile.hooks\")]\n      if (__spHooks?.active) {\n        __spHooks.onPipeFrame(__spMsg, __spFirstChunkAt ?? __spChunkAt, __spChunkAt, __spChunkCount + 1, __spLastByteLength, __spDecodeStart, __spDecodeEnd)\n      }\n      __spFirstChunkAt = undefined\n      __spChunkCount = 0\n      emit(__spMsg)"
      ],
      [
        "pieces.push(chunk.slice(start))",
        "if (__spFirstChunkAt === undefined) __spFirstChunkAt = __spChunkAt\n      __spChunkCount++\n      pieces.push(chunk.slice(start))"
      ]
    ]
  ],
  [
    "/internal/protocolClient.ts",
    [
      [
        "envelope = JSON.parse(message)",
        "const __spHooks = globalThis[Symbol.for(\"strider.screenshotProfile.hooks\")]\n    const __spParseStart = __spHooks?.active ? performance.now() : 0\n    envelope = JSON.parse(message)\n    if (__spHooks?.active) {\n      __spHooks.onJsonParse(envelope, __spParseStart, performance.now(), message.length)\n    }"
      ]
    ]
  ],
  [
    "/internal/adapterKit.ts",
    [
      [
        "export const decodeBase64 = (text: string, method: string): Effect.Effect<Uint8Array, Adapter.AdapterError> => {\n  const decoded = Encoding.decode(text)",
        "export const decodeBase64 = (text: string, method: string): Effect.Effect<Uint8Array, Adapter.AdapterError> => {\n  const __spHooks = globalThis[Symbol.for(\"strider.screenshotProfile.hooks\")]\n  const __spB64Start = __spHooks?.active ? performance.now() : 0\n  const decoded = Encoding.decode(text)\n  if (__spHooks?.active) {\n    __spHooks.onBase64Decode(method, __spB64Start, performance.now(), text.length, decoded._tag === \"Success\" ? decoded.success.byteLength : 0)\n  }"
      ]
    ]
  ]
]

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context)
    const patch = patches.find(([suffix]) => url.endsWith(suffix))
    if (!patch) return result
    let source = String(result.source)
    sources[url] = createHash("sha256").update(source).digest("hex")
    for (const [before, after] of patch[1]) {
      if (source.split(before).length !== 2) {
        throw new Error(`Screenshot profiler needs exactly one anchor in ${url}: ${before}`)
      }
      source = source.replace(before, after)
    }
    installed.add(patch[0])
    return { ...result, source }
  }
})
