import { assert, describe, it } from "@effect/vitest"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Firefox from "../src/internal/bidiAdapter/evaluation.ts"
import * as WebKit from "../src/internal/webkitAdapter/evaluation.ts"

const lines = (frames: ReadonlyArray<Kit.V8Frame>) => Kit.v8Stack("Error: boom", frames).split("\n").slice(1)

/** A frame of the exception's own, whose positions count from 0. */
const frame = (functionName: string, columnNumber: number) => ({
  functionName,
  url: "about:blank",
  lineNumber: 0,
  columnNumber
})

describe("evaluation stacks", () => {
  it("divides a frame at the @ before its URL, whichever of the name and the URL holds another", () => {
    const parts = (line: string) => {
      const { functionName, place } = Kit.frameParts(line)
      return [functionName, place]
    }
    assert.deepStrictEqual(parts("load@file@about:blank:3:119"), ["load@file", "about:blank:3:119"])
    assert.deepStrictEqual(parts("f@https://cdn.test/pkg@1.0/@scope/x.js:1:2"), [
      "f",
      "https://cdn.test/pkg@1.0/@scope/x.js:1:2"
    ])
    assert.deepStrictEqual(parts("load@file@https://cdn.test/pkg@1.0/x.js:1:2"), [
      "load@file",
      "https://cdn.test/pkg@1.0/x.js:1:2"
    ])
    assert.deepStrictEqual(parts("f@lib/pkg@1.0/app.js:1:2"), ["f", "lib/pkg@1.0/app.js:1:2"])
    assert.deepStrictEqual(parts("load@file@:1:2"), ["load@file", ":1:2"])
    assert.deepStrictEqual(parts("load@file@"), ["load@file", ""])
    assert.deepStrictEqual(parts("dispatchEvent@[native code]"), ["dispatchEvent", "[native code]"])
  })

  it("takes off what Firefox puts before an asynchronous caller's name, and no part of a method's own", () => {
    const stack = [
      "load*file@https://x.test/:1:1",
      "async*c*d@https://x.test/:2:1",
      "promise callback*a@https://x.test/:3:1",
      "setTimeout handler*b@https://x.test/:4:1",
      "FrameRequestCallback*c@https://x.test/:5:1",
      "EventHandlerNonNull*@https://x.test/:6:1",
      ""
    ].join("\n")
    assert.deepStrictEqual(lines(Firefox.ownFrames(stack, "() => {}", [])), [
      "    at load*file (https://x.test/:1:1)",
      "    at c*d (https://x.test/:2:1)",
      "    at a (https://x.test/:3:1)",
      "    at b (https://x.test/:4:1)",
      "    at c (https://x.test/:5:1)",
      "    at https://x.test/:6:1"
    ])
  })

  it("keeps the name of a method called async*file, where it throws and where it calls what does", () => {
    // Thrown in the method, with the frames the exception comes with, and without them, as when it's thrown elsewhere
    const thrown = "async*file@about:blank:1:34\n@about:blank:1:54\n"
    for (const frames of [[frame("async*file", 33), frame("", 53)], [frame("", 99)]]) {
      assert.deepStrictEqual(lines(Firefox.ownFrames(thrown, "() => {}", frames)), [
        "    at async*file (about:blank:1:34)",
        "    at about:blank:1:54"
      ])
    }
    const called = "inner@about:blank:1:56\nasync*file@about:blank:1:74\n"
    assert.deepStrictEqual(
      lines(Firefox.ownFrames(called, "() => {}", [frame("inner", 55), frame("async*file", 73)])),
      ["    at inner (about:blank:1:56)", "    at async*file (about:blank:1:74)"]
    )
  })

  it("takes off an asynchronous caller's cause where the exception's frames name the caller without it", () => {
    const resumed = "inner@about:blank:1:45\nasync*file@about:blank:1:63\nasync*async*file@about:blank:1:90\n"
    assert.deepStrictEqual(
      lines(Firefox.ownFrames(resumed, "() => {}", [frame("inner", 44), frame("file", 62), frame("async*file", 89)])),
      [
        "    at inner (about:blank:1:45)",
        "    at file (about:blank:1:63)",
        "    at async*file (about:blank:1:90)"
      ]
    )
    // Native code a promise calls has no frame, so the first one is the caller's
    assert.deepStrictEqual(
      lines(Firefox.ownFrames("promise callback*outer@about:blank:1:71\n", "() => {}", [frame("outer", 70)])),
      ["    at outer (about:blank:1:71)"]
    )
  })

  it("keeps a method's name whole where stock WebKit gives no URL", () => {
    assert.deepStrictEqual(lines(WebKit.ownFrames("load@file@\nload*file@\nrun@\n@")), [
      "    at load@file",
      "    at load*file"
    ])
  })
})
