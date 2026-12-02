import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as HarLog from "../src/internal/harLog.ts"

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
  it.effect("writes a log as JSON.stringify indents it", () =>
    Effect.gen(function*() {
      for (
        const entries of [[], [entry("https://a.test/", "one")], [
          entry("https://a.test/", "one"),
          entry("https://b.test/ ", "\"two\"\n")
        ]]
      ) {
        const value = log(entries)
        const pieces = yield* HarLog.text(value)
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
      for (const piece of yield* HarLog.text(value)) {
        length += piece.length
        if (head.length < 64) head += piece.slice(0, 64 - head.length)
        tail = (tail + piece.slice(-64)).slice(-64)
      }
      assert.isAbove(length, 2 ** 29)
      assert.isTrue(head.startsWith("{\n  \"log\": {\n    \"version\": \"1.2\","))
      assert.isTrue(tail.endsWith("}\n    ]\n  }\n}"))
    }), { timeout: 60_000 })
})
