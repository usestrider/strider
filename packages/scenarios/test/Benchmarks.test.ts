import * as assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as http from "node:http"
import * as path from "node:path"
import { deflateSync, gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { chromiumArgs } from "../../browser/src/internal/profiles.ts"
import { captureCases, cases, transferMeasurementNames } from "../src/benchmarks/cases.ts"
import { compare, measure, options, summarize } from "../src/benchmarks/measure.ts"
import { responseBody, start } from "../src/site.ts"

describe("benchmark measurements", () => {
  it("discards warmups and alternates paired samples without overlapping work", async () => {
    const order: Array<string> = []
    let active = false
    let sequence = 0
    const run = (name: string) => async () => {
      expect(active).toBe(false)
      active = true
      order.push(name)
      await Promise.resolve()
      active = false
      return ++sequence
    }
    const samples = await measure({ strider: run("S"), playwright: run("P") }, 3, 2)
    expect(order).toEqual(["S", "P", "P", "S", "S", "P", "P", "S", "S", "P"])
    expect(samples.strider).toEqual([5, 8, 9])
    expect(samples.playwright).toEqual([6, 7, 10])
    expect(samples.observations).toEqual([
      {
        pairIndex: 0,
        sequenceIndex: 4,
        library: "strider",
        position: 0,
        pairOrder: ["strider", "playwright"],
        previousLibrary: "strider",
        previousPosition: 1,
        previousPairIndex: -1,
        ms: 5
      },
      {
        pairIndex: 0,
        sequenceIndex: 5,
        library: "playwright",
        position: 1,
        pairOrder: ["strider", "playwright"],
        previousLibrary: "strider",
        previousPosition: 0,
        previousPairIndex: 0,
        ms: 6
      },
      {
        pairIndex: 1,
        sequenceIndex: 6,
        library: "playwright",
        position: 0,
        pairOrder: ["playwright", "strider"],
        previousLibrary: "playwright",
        previousPosition: 1,
        previousPairIndex: 0,
        ms: 7
      },
      {
        pairIndex: 1,
        sequenceIndex: 7,
        library: "strider",
        position: 1,
        pairOrder: ["playwright", "strider"],
        previousLibrary: "playwright",
        previousPosition: 0,
        previousPairIndex: 1,
        ms: 8
      },
      {
        pairIndex: 2,
        sequenceIndex: 8,
        library: "strider",
        position: 0,
        pairOrder: ["strider", "playwright"],
        previousLibrary: "strider",
        previousPosition: 1,
        previousPairIndex: 1,
        ms: 9
      },
      {
        pairIndex: 2,
        sequenceIndex: 9,
        library: "playwright",
        position: 1,
        pairOrder: ["strider", "playwright"],
        previousLibrary: "strider",
        previousPosition: 0,
        previousPairIndex: 2,
        ms: 10
      }
    ])
  })

  it("stops on failed work, including during warmup", async () => {
    let calls = 0
    await expect(measure(
      {
        strider: async () => {
          calls++
          throw new Error("wrong result")
        },
        playwright: async () => {
          calls++
          return 1
        }
      },
      3,
      2
    )).rejects.toThrow("wrong result")
    expect(calls).toBe(1)
  })

  it("uses the middle pair for an even median and nearest rank for p95", () => {
    expect(summarize([9, 1, 3, 7])).toMatchObject({ median: 5, mean: 5, p95: 9, min: 1 })
    expect(summarize([7, 1, 3])).toMatchObject({ median: 3, mean: 11 / 3, p95: 7, min: 1 })
    expect(summarize(Array.from({ length: 20 }, (_, i) => i + 1)).p95).toBe(19)
  })

  it("retains signed pair differences and sample standard deviation", () => {
    const result = compare([1, 3, 5], [2, 2, 2], 1.1)
    expect(result.strider.sd).toBe(2)
    expect(result.paired).toEqual({ differences: [-1, 1, 3], median: 1, mean: 1, sd: 2, min: -1, p95: 3, max: 3 })
    expect(compare([1], [2], 1).paired.sd).toBe(0)
  })

  it("gates on the per-case median ratio, including the exact boundary", () => {
    expect(compare([11, 11, 100], [10, 10, 10], 1.1).passed).toBe(true)
    expect(compare([12, 12, 12], [10, 10, 10], 1.1).passed).toBe(false)
    expect(compare([9, 9, 9], [10, 10, 10], 1).ratio).toBe(0.9)
  })

  it("rejects empty, incomplete and invalid samples instead of passing NaN ratios", () => {
    for (const values of [[], [0], [-1], [Number.NaN], [Infinity]]) {
      expect(() => summarize(values)).toThrow()
    }
    expect(() => compare([1], [1, 2], 1.1)).toThrow("same number")
  })

  it("rejects invalid arguments and prevents a smoke run being used as a performance gate", () => {
    for (
      const args of [
        ["--runs", "0"],
        ["--runs", "1.5"],
        ["--warmup", "-1"],
        ["--max-ratio", "NaN"],
        ["--max-ratio", "0"],
        ["--runs"],
        ["--typo"],
        ["--screenshot-surface", "typo"],
        ["--check", "--runs", "3"],
        ["--check", "--warmup", "0"]
      ]
    ) expect(() => options(args)).toThrow()
    expect(options(["--runs", "1", "--warmup", "0"]).runs).toBe(1)
    expect(options(["--check"]).maxRatio).toBe(1.1)
    const off = options(["--screenshot-surface", "off"]).striderArgs[0]!
    for (const argument of chromiumArgs.automation.filter((arg) => arg.startsWith("--disable-features="))) {
      expect(off).toContain(argument.slice("--disable-features=".length))
    }
    expect(off).toContain(",CDPScreenshotNewSurface")
    expect(options(["--screenshot-surface", "on", "--strider-arg=--enable-features=Other"]).striderArgs).toEqual([
      "--enable-features=CDPScreenshotNewSurface",
      "--enable-features=Other"
    ])
  })
})

describe("response-body fixtures", () => {
  const largeSize = 4 * 1024 * 1024

  it("keeps seed 0 deterministic and distinguishes seeds 0..3", () => {
    const legacy = Buffer.from(Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + (i >>> 8)) & 255))
    expect(responseBody(4096).equals(legacy)).toBe(true)
    expect(responseBody(4096, 0).equals(legacy)).toBe(true)
    const seeded = [0, 1, 2, 3].map((seed) => responseBody(4096, seed))
    for (let i = 0; i < seeded.length; i++) {
      for (let j = i + 1; j < seeded.length; j++) {
        expect(seeded[i]!.equals(seeded[j]!)).toBe(false)
      }
    }
  })

  for (const [name, size] of [["response-body-small", 4096], ["response-body-large", largeSize]] as const) {
    it(`serves and verifies every byte of ${name} without caching`, async () => {
      const site = await start()
      try {
        const response = await fetch(`${site.origin}/benchmark/body?size=${size}`)
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(response.headers.get("content-type")).toBe("application/octet-stream")
        const bytes = new Uint8Array(await response.arrayBuffer())
        const entry = cases.find((entry) => entry.name === name)!
        entry.verify(bytes)
        bytes[size - 1] = bytes[size - 1]! ^ 1
        expect(() => entry.verify(bytes)).toThrow()
        expect(() => entry.verify(bytes.subarray(1))).toThrow()
      } finally {
        await site.close()
      }
    })
  }

  it("serves seeded, gzip-compressed and 302-redirected 4 MiB transfer fixtures without caching", async () => {
    const site = await start()
    try {
      const concurrentBodies: Array<Uint8Array> = []
      for (const seed of [0, 1, 2, 3]) {
        const response = await fetch(`${site.origin}/benchmark/body?size=${largeSize}&seed=${seed}`)
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("no-store")
        expect(response.headers.get("content-type")).toBe("application/octet-stream")
        const bytes = new Uint8Array(await response.arrayBuffer())
        expect(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).equals(responseBody(largeSize, seed)))
          .toBe(true)
        concurrentBodies.push(bytes)
      }
      cases.find((entry) => entry.name === "response-body-concurrent")!.verify(concurrentBodies)

      const rawGzip = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
        (resolve, reject) => {
          http.get(`${site.origin}/benchmark/body-gzip?size=${largeSize}`, (res) => {
            const chunks: Array<Buffer> = []
            res.on("data", (chunk: Buffer) => chunks.push(chunk))
            res.on(
              "end",
              () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
            )
            res.on("error", reject)
          }).on("error", reject)
        }
      )
      expect(rawGzip.status).toBe(200)
      expect(rawGzip.headers["content-encoding"]).toBe("gzip")
      expect(rawGzip.headers["cache-control"]).toBe("no-store")
      expect(rawGzip.body.length).toBeLessThan(largeSize)
      const decompressed = gunzipSync(rawGzip.body)
      cases.find((entry) => entry.name === "response-body-gzip")!.verify(decompressed)

      const manualRedirect = await fetch(`${site.origin}/benchmark/body-redirect?size=${largeSize}`, {
        redirect: "manual"
      })
      expect(manualRedirect.status).toBe(302)
      expect(manualRedirect.headers.get("cache-control")).toBe("no-store")
      expect(manualRedirect.headers.get("location")).toBe(`/benchmark/body?size=${largeSize}`)

      const followed = await fetch(`${site.origin}/benchmark/body-redirect?size=${largeSize}`)
      expect(followed.status).toBe(200)
      expect(followed.url).toBe(`${site.origin}/benchmark/body?size=${largeSize}`)
      cases.find((entry) => entry.name === "response-body-redirect")!.verify(
        new Uint8Array(await followed.arrayBuffer())
      )
    } finally {
      await site.close()
    }
  })

  it("registers the complete transfer group", () => {
    expect(transferMeasurementNames).toEqual([
      "response-body-small",
      "response-body-large",
      "response-body-gzip",
      "response-body-redirect",
      "response-body-concurrent"
    ])
    for (const name of transferMeasurementNames) {
      expect(cases.some((entry) => entry.name === name)).toBe(true)
    }
  })
})

describe("response-body rejection diagnostics", () => {
  for (const name of ["response-body-large", "response-body-gzip", "response-body-redirect"] as const) {
    for (const kind of ["corrupt", "truncated"] as const) {
      it(`rejects a ${kind} 4 MiB body in ${name} with bounded scalar diagnostics`, () => {
        const entry = cases.find((entry) => entry.name === name)!
        const bytes = responseBody(4 * 1024 * 1024)
        if (kind === "corrupt") bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1
        const malformed = kind === "corrupt" ? bytes : bytes.subarray(0, -1)
        let failure: unknown
        try {
          entry.verify(malformed)
        } catch (error) {
          failure = error
        }
        assert.ok(failure instanceof assert.AssertionError)
        // Node inspects object-valued assertion operands before shortening its message.
        assert.equal(typeof failure.actual, "boolean")
        assert.equal(typeof failure.expected, "boolean")
        assert.ok(failure.message.length < 256)
      })
    }
  }

  for (const kind of ["corrupt", "truncated", "swapped"] as const) {
    it(`rejects a ${kind} concurrent batch with bounded scalar diagnostics`, () => {
      const entry = cases.find((entry) => entry.name === "response-body-concurrent")!
      const bodies = [0, 1, 2, 3].map((seed) => responseBody(4 * 1024 * 1024, seed))
      if (kind === "corrupt") bodies[2]![bodies[2]!.length - 1] = bodies[2]![bodies[2]!.length - 1]! ^ 1
      else if (kind === "truncated") bodies[3] = bodies[3]!.subarray(0, -1)
      else [bodies[1], bodies[2]] = [bodies[2]!, bodies[1]!]
      let failure: unknown
      try {
        entry.verify(bodies)
      } catch (error) {
        failure = error
      }
      assert.ok(failure instanceof assert.AssertionError)
      assert.equal(typeof failure.actual, "boolean")
      assert.equal(typeof failure.expected, "boolean")
      assert.ok(failure.message.length < 256)
    })
  }
})

describe("body profiler hook site matching", () => {
  it("transforms every pinned body-profile source site exactly once and rejects stale sources", () => {
    const root = path.resolve(import.meta.dirname, "../../..")
    execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { transform } from './packages/scenarios/benchmark/body-profile-hooks.mjs';
      import fs from 'node:fs';
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      const require = createRequire(new URL('./packages/scenarios/package.json', import.meta.url));
      const files = [
        'packages/scenarios/src/benchmarks/bin.ts',
        'packages/browser/src/internal/networkResponse.ts',
        'packages/browser/src/internal/cdpAdapter/network.ts',
        require.resolve('playwright-core/package.json').replace('package.json', 'lib/coreBundle.js')
      ];
      for (const file of files) {
        const source = fs.readFileSync(file, 'utf8');
        const transformed = transform(file, source);
        assert.notEqual(transformed, source);
        assert.throws(() => transform(file, 'stale'), /Body profiler needs exactly one site/);
        assert.throws(() => transform(file, source + '\\n' + source), /Body profiler needs exactly one site/);
      }
    `
    ], { cwd: root, stdio: "pipe" })
  })
})

describe("capture benchmark verification", () => {
  it("checks repeated captures independently", () => {
    const entry = captureCases.find((entry) => entry.name === "screenshot-repeated")!
    expect(() => entry.verify([])).toThrow()
    expect(() => entry.verify(Array.from({ length: 5 }, () => new Uint8Array(24)))).toThrow()
  })

  it("rejects wrong element pixels even with matching dimensions", () => {
    const entry = captureCases.find((entry) => entry.name === "screenshot-element")!
    const header = Buffer.alloc(33)
    Buffer.from("89504e470d0a1a0a", "hex").copy(header)
    header.writeUInt32BE(13, 8)
    header.write("IHDR", 12)
    header.writeUInt32BE(320, 16)
    header.writeUInt32BE(180, 20)
    header[24] = 8
    header[25] = 2
    const png = (rgb: Array<number>) => {
      const compressed = deflateSync(Buffer.from([0, ...rgb]))
      const chunk = Buffer.alloc(12 + compressed.length)
      chunk.writeUInt32BE(compressed.length)
      chunk.write("IDAT", 4)
      compressed.copy(chunk, 8)
      return Buffer.concat([header, chunk])
    }
    entry.verify(png([200, 100, 50]))
    expect(() => entry.verify(png([12, 34, 56]))).toThrow()
  })
})

describe("dense capture verification of valid PNG encodings", () => {
  const entry = captureCases.find((entry) => entry.name === "screenshot-dense")!
  const width = 1280
  const height = 2880

  // The fixture's seeded pixels, as `prepareDenseCapture` draws them.
  const pixels = (channels: number) => {
    const image = new Uint8Array(width * height * channels)
    let seed = 42
    for (let at = 0; at < image.length; at += channels) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      image[at] = seed & 255
      image[at + 1] = (seed >>> 8) & 255
      image[at + 2] = (seed >>> 16) & 255
      if (channels === 4) image[at + 3] = 255
    }
    image.set([12, 34, 56], 0)
    return image
  }

  // Encodes with the five PNG row filters in turn, so every predictor is exercised on seeded data.
  const encode = (image: Uint8Array, channels: number, idatChunks = 1) => {
    const header = Buffer.alloc(33)
    Buffer.from("89504e470d0a1a0a", "hex").copy(header)
    header.writeUInt32BE(13, 8)
    header.write("IHDR", 12)
    header.writeUInt32BE(width, 16)
    header.writeUInt32BE(height, 20)
    header[24] = 8
    header[25] = channels === 4 ? 6 : 2
    const stride = width * channels
    const raw = Buffer.alloc((stride + 1) * height)
    for (let y = 0; y < height; y++) {
      const filter = y % 5
      const start = y * (stride + 1)
      raw[start] = filter
      for (let x = 0; x < stride; x++) {
        const value = image[y * stride + x]!
        const left = x < channels ? 0 : image[y * stride + x - channels]!
        const up = y === 0 ? 0 : image[(y - 1) * stride + x]!
        const upperLeft = y === 0 || x < channels ? 0 : image[(y - 1) * stride + x - channels]!
        let predictor = 0
        if (filter === 1) predictor = left
        else if (filter === 2) predictor = up
        else if (filter === 3) predictor = (left + up) >> 1
        else if (filter === 4) {
          const p = left + up - upperLeft
          const a = Math.abs(p - left)
          const b = Math.abs(p - up)
          const c = Math.abs(p - upperLeft)
          predictor = a <= b && a <= c ? left : b <= c ? up : upperLeft
        }
        raw[start + 1 + x] = (value - predictor) & 255
      }
    }
    const compressed = deflateSync(raw, { level: 1 })
    const size = Math.ceil(compressed.length / idatChunks)
    const parts = [header]
    for (let at = 0; at < compressed.length; at += size) {
      const data = compressed.subarray(at, at + size)
      const chunk = Buffer.alloc(12 + data.length)
      chunk.writeUInt32BE(data.length)
      chunk.write("IDAT", 4)
      data.copy(chunk, 8)
      parts.push(chunk)
    }
    return Buffer.concat(parts)
  }

  for (const [label, channels] of [["RGB", 3], ["RGBA", 4]] as const) {
    it(`accepts ${label} with every row filter and split IDAT chunks`, () => {
      const image = pixels(channels)
      entry.verify(encode(image, channels))
      entry.verify(encode(image, channels, 7))
    })

    // One row per filter, from the bottom of the image, where earlier rows' reconstruction has to be right.
    it(`rejects a one-channel difference in ${label} under every row filter`, () => {
      for (const y of [2875, 2876, 2877, 2878, 2879]) {
        const image = pixels(channels)
        image[(y * width + 640) * channels]! ^= 1
        expect(() => entry.verify(encode(image, channels))).toThrow(`Dense PNG differs at 640,${y}`)
      }
    }, 60_000)
  }

  it("rejects RGBA whose alpha is not opaque", () => {
    const image = pixels(4)
    image[(100 * width + 640) * 4 + 3] = 254
    expect(() => entry.verify(encode(image, 4))).toThrow("Dense PNG differs at 640,100")
  })
})

it("rejects dense-image corruption away from the first pixel", () => {
  const entry = captureCases.find((entry) => entry.name === "screenshot-dense")!
  const header = Buffer.alloc(33)
  Buffer.from("89504e470d0a1a0a", "hex").copy(header)
  header.writeUInt32BE(13, 8)
  header.write("IHDR", 12)
  header.writeUInt32BE(1280, 16)
  header.writeUInt32BE(2880, 20)
  header[24] = 8
  header[25] = 2
  const raw = Buffer.alloc((1280 * 3 + 1) * 2880)
  raw.set([12, 34, 56], 1)
  const compressed = deflateSync(raw)
  const chunk = Buffer.alloc(12 + compressed.length)
  chunk.writeUInt32BE(compressed.length)
  chunk.write("IDAT", 4)
  compressed.copy(chunk, 8)
  expect(() => entry.verify(Buffer.concat([header, chunk]))).toThrow()
})

describe("viewport capture pixels", () => {
  const image = (corrupt: boolean) => {
    const header = Buffer.alloc(33)
    Buffer.from("89504e470d0a1a0a", "hex").copy(header)
    header.writeUInt32BE(13, 8)
    header.write("IHDR", 12)
    header.writeUInt32BE(1280, 16)
    header.writeUInt32BE(720, 20)
    header[24] = 8
    header[25] = 2
    const stride = 1280 * 3 + 1
    const raw = Buffer.alloc(stride * 720, 255)
    for (let y = 0; y < 720; y++) raw[y * stride] = 0
    for (let y = 650; y < 714; y++) {
      for (const [left, rgb] of [[0, [200, 40, 60]], [600, [30, 170, 90]], [1216, [50, 80, 220]]] as const) {
        for (let x = left; x < left + 64; x++) raw.set(rgb, y * stride + 1 + x * 3)
      }
    }
    if (corrupt) raw[700 * stride + 1 + 620 * 3]! ^= 1
    const data = deflateSync(raw)
    const chunk = Buffer.alloc(12 + data.length)
    chunk.writeUInt32BE(data.length)
    chunk.write("IDAT", 4)
    data.copy(chunk, 8)
    return Buffer.concat([header, chunk])
  }
  it("accepts viewport marker pixels and rejects one changed channel", () => {
    const entry = cases.find((entry) => entry.name === "screenshot")!
    entry.verify(image(false))
    expect(() => entry.verify(image(true))).toThrow()
  })
  it("checks marker pixels in every repeated capture", () => {
    const entry = captureCases.find((entry) => entry.name === "screenshot-repeated")!
    const images = Array.from({ length: 5 }, () => image(false))
    entry.verify(images)
    images[3] = image(true)
    expect(() => entry.verify(images)).toThrow()
  })
})

it("selects a named benchmark profile without changing the default or raw argument precedence", () => {
  expect(options([]).striderProfile).toBe("automation")
  const concurrent = options([
    "--strider-profile",
    "concurrent",
    "--screenshot-surface",
    "off",
    "--strider-arg=--enable-features=Other"
  ])
  expect(concurrent.striderProfile).toBe("concurrent")
  expect(concurrent.striderArgs[0]).toContain(
    "Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,AvoidCorsURLLoaderRestartOnRedirect,HttpsUpgrades,HttpsFirstBalancedMode,EventTimingIgnorePresentationTimeFromUnexpectedFrameSource,CDPScreenshotNewSurface"
  )
  expect(concurrent.striderArgs[1]).toBe("--enable-features=Other")
  expect(() => options(["--strider-profile", "stock"])).toThrow("--strider-profile")
})
