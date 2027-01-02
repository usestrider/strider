import { assert, describe, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type * as FilePath from "../src/FilePath.ts"
import * as HarLog from "../src/internal/harLog.ts"
import * as Recordings from "../src/internal/recordings.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const entry = (url: string, text: string): HarLog.Entry => ({
  startedDateTime: "2026-01-01T00:00:00.000Z",
  time: 1,
  request: {
    method: "GET",
    url,
    httpVersion: "HTTP/1.1",
    cookies: [],
    headers: [{ name: "Accept", value: "*/*" }],
    queryString: [],
    headersSize: -1,
    bodySize: 0
  },
  response: {
    status: 200,
    statusText: "OK",
    httpVersion: "HTTP/1.1",
    cookies: [],
    headers: [{ name: "Content-Type", value: "text/plain" }],
    content: { size: text.length, mimeType: "text/plain", text },
    redirectURL: "",
    headersSize: -1,
    bodySize: text.length
  },
  cache: {},
  timings: { send: 0, wait: 1, receive: 0 }
})

const log = (entries: ReadonlyArray<HarLog.Entry>): HarLog.Log => ({
  log: {
    version: "1.2",
    creator: { name: "Strider", version: "0.1.0" },
    browser: { name: "Chromium", version: "155" },
    pages: [{ startedDateTime: "2026-01-01T00:00:00.000Z", id: "page@1", title: "", pageTimings: {} }],
    entries
  }
})

describe("HarLog.text", () => {
  it.effect("reports an entry over the string limit as an encoding failure", () =>
    Effect.gen(function*() {
      const body = "a".repeat(20 * 1024 * 1024)
      const item = entry("https://a.test/", "")
      const value = log([{
        ...item,
        request: {
          ...item.request,
          postData: {
            mimeType: "application/x-www-form-urlencoded",
            params: Array.from({ length: 30 }, (_, index) => ({ name: `field${index}`, value: body }))
          }
        }
      }])
      const result = yield* Effect.exit(Stream.runDrain(Stream.unwrap(HarLog.text(value))))
      assert.isTrue(Exit.isFailure(result))
      if (Exit.isFailure(result)) {
        assert.isTrue(Cause.hasFails(result.cause), Cause.pretty(result.cause))
        assert.isFalse(Cause.hasDies(result.cause))
      }
    }), { timeout: 60_000 })

  it.effect("serializes each piece as it is pulled, one at a time", () =>
    Effect.gen(function*() {
      const value = log(Array.from({ length: 30 }, (_, index) => entry(`https://a.test/${index}`, "body")))
      const sizes = yield* Stream.runCollect(
        Stream.map(Stream.chunks(Stream.unwrap(HarLog.text(value))), (chunk) => chunk.length)
      )
      assert.isAbove(sizes.length, 30)
      assert.isTrue(sizes.every((size) => size === 1))
    }))

  it.effect("writes the encoded HAR before pulling another text piece", () =>
    Effect.gen(function*() {
      let produced = 0
      let written = 0
      let pending = 0
      const fs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        open: () =>
          Effect.succeed({
            writeAll: () =>
              Effect.sync(() => {
                written++
              })
          } as unknown as FileSystem.File)
      })
      const value = log(Array.from({ length: 30 }, (_, index) => entry(`https://a.test/${index}`, "é😀")))
      const text = Stream.unwrap(HarLog.text(value)).pipe(
        Stream.map((piece) => {
          produced++
          pending = Math.max(pending, produced - written)
          return piece
        }),
        Stream.encodeText,
        Stream.mapError((error): Recordings.WriteFailure => ({ path: "", hint: error.message }))
      )
      yield* Recordings.writeStream(
        { fileSystem: Option.some(fs), path: Option.none() } as Runtime.Runtime,
        "/recording.har" as FilePath.Local,
        text
      )
      assert.isAbove(written, 30)
      assert.strictEqual(produced, written)
      assert.strictEqual(pending, 1)
    }))

  it.effect("preserves optional log fields and empty arrays", () =>
    Effect.gen(function*() {
      const complete = log([]).log
      for (const browser of [undefined, complete.browser]) {
        for (const pages of [undefined, [], complete.pages]) {
          for (const entries of [[], [entry("https://a.test/", "é😀\n")]]) {
            const value: HarLog.Log = {
              log: {
                version: complete.version,
                creator: complete.creator,
                ...(browser === undefined ? {} : { browser }),
                ...(pages === undefined ? {} : { pages }),
                entries
              }
            }
            const encoded = yield* Schema.encodeEffect(HarLog.Log)(value)
            const pieces = yield* Stream.runCollect(Stream.unwrap(HarLog.text(value)))
            assert.deepStrictEqual(
              new TextEncoder().encode([...pieces].join("")),
              new TextEncoder().encode(JSON.stringify(encoded, null, 2))
            )
          }
        }
      }
    }))

  it.effect("writes a log as JSON.stringify indents it", () =>
    Effect.gen(function*() {
      for (
        const entries of [
          [],
          [entry("https://a.test/", "one")],
          [entry("https://a.test/", "one"), entry("https://b.test/ ", "\"two\"\n")]
        ]
      ) {
        const value = log(entries)
        const pieces = yield* Stream.runCollect(Stream.unwrap(HarLog.text(value)))
        const encoded = yield* Schema.encodeEffect(HarLog.Log)(value)
        assert.strictEqual([...pieces].join(""), JSON.stringify(encoded, null, 2))
      }
    }))

  it.effect("writes a log longer than the longest string the engine allows", () =>
    Effect.gen(function*() {
      // 30 bodies of 20 MB share one string, so only the file is over the limit, not the memory the test holds
      const body = "a".repeat(20 * 1024 * 1024)
      const value = log(Array.from({ length: 30 }, (_, index) => entry(`https://a.test/${index}`, body)))
      let length = 0
      let head = ""
      let tail = ""
      yield* Stream.runForEach(Stream.unwrap(HarLog.text(value)), (piece) =>
        Effect.sync(() => {
          length += piece.length
          if (head.length < 64) head += piece.slice(0, 64 - head.length)
          tail = (tail + piece.slice(-64)).slice(-64)
        }))
      assert.isAbove(length, 2 ** 29)
      assert.isTrue(head.startsWith("{\n  \"log\": {\n    \"version\": \"1.2\","))
      assert.isTrue(tail.endsWith("}\n    ]\n  }\n}"))
    }), { timeout: 60_000 })
})
