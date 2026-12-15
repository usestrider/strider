import { assert, describe, it } from "@effect/vitest"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Firefox from "../src/internal/bidiAdapter/evaluation.ts"
import * as WebKit from "../src/internal/webkitAdapter/evaluation.ts"

const lines = (frames: ReadonlyArray<Kit.V8Frame>) => Kit.v8Stack("Error: boom", frames).split("\n").slice(1)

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
    assert.deepStrictEqual(lines(Firefox.ownFrames(stack, "() => {}")), [
      "    at load*file (https://x.test/:1:1)",
      "    at c*d (https://x.test/:2:1)",
      "    at a (https://x.test/:3:1)",
      "    at b (https://x.test/:4:1)",
      "    at c (https://x.test/:5:1)",
      "    at https://x.test/:6:1"
    ])
  })

  it("keeps a method's name whole where stock WebKit gives no URL", () => {
    assert.deepStrictEqual(lines(WebKit.ownFrames("load@file@\nload*file@\nrun@\n@")), [
      "    at load@file",
      "    at load*file"
    ])
  })
})
