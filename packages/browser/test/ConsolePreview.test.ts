/**
 * A console argument's text, previewed from what the browser sends with the message.
 */
import { assert, describe, it } from "@effect/vitest"
import * as ConsolePreview from "../src/internal/consolePreview.ts"

const number = (value: string): ConsolePreview.PreviewProperty => ({ name: "", type: "number", value })

describe("ConsolePreview.remote", () => {
  it("renders primitives as the console prints them", () => {
    assert.strictEqual(ConsolePreview.remote({ type: "string", value: "str" }, "v8"), "str")
    assert.strictEqual(ConsolePreview.remote({ type: "undefined" }, "v8"), "undefined")
    assert.strictEqual(ConsolePreview.remote({ type: "object", subtype: "null", value: null }, "v8"), "null")
    // CDP sends -0 as unserializable, WebKit as 0 described as -0
    assert.strictEqual(ConsolePreview.remote({ type: "number", unserializableValue: "-0" }, "v8"), "-0")
    assert.strictEqual(ConsolePreview.remote({ type: "number", value: 0, description: "-0" }, "v8"), "-0")
    assert.strictEqual(ConsolePreview.remote({ type: "bigint", description: "1n" }, "v8"), "1n")
  })

  it("renders a sparse array's holes, trailing ones included, and an overflow", () => {
    const properties = [{ ...number("2"), name: "10" }, { ...number("1"), name: "1" }]
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        subtype: "array",
        className: "Array",
        description: "Array(13)",
        preview: { type: "object", subtype: "array", overflow: false, properties }
      }, "v8"),
      "[empty, 1, empty x 8, 2, empty x 2]"
    )
    // WebKit says the length in `size`
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        subtype: "array",
        description: "Array",
        size: 3,
        preview: { type: "object", overflow: true, properties: [{ ...number("1"), name: "0" }] }
      }, "v8"),
      "[1, …]"
    )
  })

  it("renders a plain object's properties, nested values by their class, and others by their description", () => {
    const preview: ConsolePreview.Preview = {
      type: "object",
      overflow: true,
      properties: [
        { name: "s", type: "string", value: "x" },
        { name: "f", type: "function", value: "" },
        {
          name: "a",
          type: "object",
          subtype: "array",
          valuePreview: { type: "object", description: "Array", size: 2 }
        },
        { name: "n", type: "object", subtype: "node", value: "<div id=\"d\" class=\"c e\">" }
      ]
    }
    assert.strictEqual(
      ConsolePreview.remote({ type: "object", className: "Object", description: "Object", preview }, "v8"),
      "{s: 'x', f: Function, a: Array(2), n: div#d.c.e, …}"
    )
    assert.strictEqual(
      ConsolePreview.remote({ type: "object", className: "Foo", description: "Foo", preview }, "v8"),
      "Foo"
    )
    assert.strictEqual(
      ConsolePreview.remote({ type: "object", subtype: "node", description: "#text \"t\"" }, "v8"),
      "#text"
    )
  })
  it("preserves a nested Error description abbreviated inside its message", () => {
    // Chromium's preview for [new Error("x".repeat(89) + "\n  " + "y".repeat(200))].
    // The abbreviation precedes the stack, so the entire preview is message content.
    const description = `Error: ${"x".repeat(89)}\n  …`
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        subtype: "array",
        description: "Array(1)",
        preview: {
          type: "object",
          subtype: "array",
          properties: [{ name: "0", type: "object", subtype: "error", value: description }]
        }
      }, "v8"),
      `[${description}]`
    )
  })

  it("removes only lines in V8's frame syntax, the frame kinds V8 writes included", () => {
    const error = (description: string) =>
      ConsolePreview.remote({ type: "object", subtype: "error", className: "Error", description }, "v8")
    assert.strictEqual(
      error(
        "Error: boom\n    at new F (http://x/a.js:1:2)\n    at async g (file:///a.js:3:4)\n    at Array.map (<anonymous>)" +
          "\n    at h (native)\n    at async Promise.all (index 0)\n    at eval (eval at f (http://x/a.js:1:2), <anonymous>:1:1)" +
          "\n    at eval (eval at f (http://x/a.js:1:2), <anonymous>)\n    at eval at f (http://x/a.js:1:2), <anonymous>" +
          "\n    at eval (https://example.test/a(b).js:3:8)\n    at https://example.test/a(b).js:3:8" +
          "\n    at run (wasm://wasm/3f3ee306:wasm-function[1]:0x27)\n    at wasm-function[0]:0x1a" +
          "\n    at <anonymous>:1:5\n    at <anonymous>\n    at native"
      ),
      "Error: boom"
    )
    // A message line that starts as a frame does but names no location stays. V8 writes the message's lines from
    // the first such line twice: once ending the message, once starting the stack (Chromium 155's description of
    // `new Error("boom\n    at message text")`)
    assert.strictEqual(
      error("Error: boom\n    at message text\n    at message text\n    at <anonymous>:1:20"),
      "Error: boom\n    at message text"
    )
    for (
      const line of [
        "    at see native",
        "    at item index 0",
        "    at user <anonymous>",
        "    at note :1:2",
        "    at https://example.test/a.js:1:2)",
        "    at see wasm-function[1]:0x27",
        "    at fn (detail, <anonymous>)"
      ]
    ) {
      assert.strictEqual(
        error(`Error: boom\n${line}\n${line}\n    at <anonymous>:1:20`),
        `Error: boom\n${line}`
      )
    }
    assert.strictEqual(
      error("Error: boom\n    at a\nb\n    at a\nb\n    at f (http://x/a.js:1:2)"),
      "Error: boom\n    at a\nb"
    )
    // A frame-shaped message line after a non-frame `    at ` line stays via V8's repeat
    assert.strictEqual(
      error(
        "Error: boom\n    at message text\n    at load (app.js:1:2)\n    at message text\n    at load (app.js:1:2)\n    at f (http://x/a.js:1:2)"
      ),
      "Error: boom\n    at message text\n    at load (app.js:1:2)"
    )
    // A stack that repeats a frame, as recursion does, is still frames alone
    assert.strictEqual(error("Error: boom\n    at f (x.js:1:2)\n    at f (x.js:1:2)"), "Error: boom")
    // A message whose own last lines are frames, as when it embeds another error's stack, loses them
    assert.strictEqual(
      error("Error: boom\n    at g (x.js:5:6)\n    at g (x.js:5:6)\n    at f (x.js:1:2)"),
      "Error: boom"
    )
  })

  it("removes a WebAssembly frame between JavaScript frames", () => {
    // Chromium 155, when a Wasm export calls a JavaScript import that logs an Error.
    const description =
      "Error: boom\n    at f (a.js:1:210)\n    at wasm://wasm/3f3ee306:wasm-function[1]:0x27\n    at a.js:1:241"
    assert.strictEqual(ConsolePreview.remote({ type: "object", subtype: "error", description }, "v8"), "Error: boom")
  })

  it("removes a frame whose method name contains a newline", () => {
    // Chromium 155's console argument when the computed method ["first\nsecond"] logs new Error("boom").
    const description = "Error: boom\n    at first\nsecond (a.js:1:54)\n    at a.js:1:103"
    assert.strictEqual(ConsolePreview.remote({ type: "object", subtype: "error", description }, "v8"), "Error: boom")
  })

  it("handles multiline method names, eval origins, and names containing at lines", () => {
    const error = (description: string) =>
      ConsolePreview.remote({ type: "object", subtype: "error", className: "Error", description }, "v8")
    // Trailing, leading, and only-newline method names, multiline class names, [as ...] aliases, and recursion
    assert.strictEqual(error("Error: boom\n    at first\n (a.js:1:54)\n    at a.js:1:103"), "Error: boom")
    assert.strictEqual(error("Error: boom\n    at \nsecond (a.js:1:54)\n    at a.js:1:103"), "Error: boom")
    assert.strictEqual(error("Error: boom\n    at \n (a.js:1:54)\n    at a.js:1:103"), "Error: boom")
    assert.strictEqual(error("Error: boom\n    at A\nB.m (a.js:1:54)\n    at a.js:1:103"), "Error: boom")
    assert.strictEqual(error("Error: boom\n    at f [as alias\nname] (a.js:1:54)\n    at a.js:1:103"), "Error: boom")
    assert.strictEqual(
      error("Error: boom\n    at first\nsecond (a.js:1:54)\n    at first\nsecond (a.js:1:54)\n    at a.js:1:103"),
      "Error: boom"
    )
    // eval inside a multiline method (with line/column, anonymous, and bare)
    assert.strictEqual(
      error("Error: boom\n    at eval (eval at first\nsecond (a.js:1:54), <anonymous>:1:1)\n    at a.js:1:103"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at eval (eval at first\nsecond (a.js:1:54), <anonymous>)\n    at a.js:1:103"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at eval at first\nsecond (a.js:1:54), <anonymous>\n    at a.js:1:103"),
      "Error: boom"
    )
    // Method names containing `\n    at ` and eval inside them, standalone and with `\n    at ` in the message
    assert.strictEqual(
      error("Error: boom\n    at first\n    at second (a.js:1:54)\n    at a.js:1:103"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at eval (eval at first\n    at second (a.js:1:54), <anonymous>:1:1)\n    at a.js:1:103"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at eval (eval at first\n    at second (a.js:1:54), <anonymous>)\n    at a.js:1:103"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at eval at first\n    at second (a.js:1:54), <anonymous>\n    at a.js:1:103"),
      "Error: boom"
    )
    assert.strictEqual(
      error(
        "Error: boom\n    at inner1\n    at inner2 (eval at outer1\n    at outer2 (a.js:1:54), <anonymous>:1:1)\n    at a.js:1:103"
      ),
      "Error: boom"
    )
    assert.strictEqual(
      error(
        "Error: boom\n    at message text\n    at message text\n    at first\n    at second (a.js:1:54)\n    at a.js:1:103"
      ),
      "Error: boom\n    at message text"
    )
    assert.strictEqual(
      error(
        "Error: boom\n    at a\n    at a\n    at b\n    at a\n    at a\n    at b\n    at first\n    at second (a.js:1:54)\n    at a.js:1:103"
      ),
      "Error: boom\n    at a\n    at a\n    at b"
    )
    // Abbreviated nested previews with multiline frames (both Pass 1 and Pass 2)
    assert.strictEqual(arrayWithError("Error: boom\n    at first\nsecond (a.js:1:54)…"), "[Error: boom]")
    assert.strictEqual(arrayWithError("Error: boom\n    at first\nsecond (a.js:1:54)\n  …"), "[Error: boom]")
    assert.strictEqual(arrayWithError("Error: boom\n    at first\n    at second (a.js:1:54)…"), "[Error: boom]")
    assert.strictEqual(arrayWithError("Error: boom\n    at first\n    at second (a.js:1:54)\n  …"), "[Error: boom]")
    assert.strictEqual(
      arrayWithError("Error: boom\n    at first\n    at second (a.js:1:54)\n    at …"),
      "[Error: boom]"
    )
    assert.strictEqual(
      arrayWithError("Error: boom\n    at first\n    at second (a.js:1:54)\n    at b…"),
      "[Error: boom]"
    )
    // Cut multiline caller after a Pass 2 complete frame, and cut multiline callers containing `\n    at `
    assert.strictEqual(
      arrayWithError(`Error: boom\n    at first\n    at second (a.js:1:29)\n    at third\n${"b".repeat(40)}…`),
      "[Error: boom]"
    )
    assert.strictEqual(
      arrayWithError(`Error: boom\n    at log (a.js:1:29)\n    at first\n    at second\n${"b".repeat(30)}…`),
      "[Error: boom]"
    )
    assert.strictEqual(
      arrayWithError(
        `Error: boom\n    at first\n    at second (a.js:1:29)\n    at third\n    at fourth\n${"b".repeat(20)}…`
      ),
      "[Error: boom]"
    )
    assert.strictEqual(
      arrayWithError(
        "Error: boom\n    at message text\n    at message text\n    at first\n    at second (a.js:1:54)\n  …"
      ),
      "[Error: boom\n    at message text]"
    )
    assert.strictEqual(
      arrayWithError(
        "Error: boom\n    at message text\n    at message text\n    at first\n    at second (a.js:1:54)\n    at …"
      ),
      "[Error: boom\n    at message text]"
    )
    assert.strictEqual(
      arrayWithError(
        "Error: boom\n    at message text\n    at message text\n    at first\n    at second (a.js:1:54)\n    at b…"
      ),
      "[Error: boom\n    at message text]"
    )
    // Cut multiline caller after a repeated message (first caller, with `\n    at `, and after a Pass 2 frame)
    assert.strictEqual(
      arrayWithError(`Error: boom\n    at msg\n    at msg\n    at first\n${"b".repeat(52)}…`),
      "[Error: boom\n    at msg]"
    )
    assert.strictEqual(
      arrayWithError(`Error: boom\n    at msg\n    at msg\n    at first\n    at second\n${"b".repeat(30)}…`),
      "[Error: boom\n    at msg]"
    )
    assert.strictEqual(
      arrayWithError(
        `Error: boom\n    at msg\n    at msg\n    at first\n    at second (a.js:1:29)\n    at third\n${"b".repeat(20)}…`
      ),
      "[Error: boom\n    at msg]"
    )
    // Repeated message whose own prefix repeats, with cut multiline callers or a cut inside the second copy
    assert.strictEqual(
      arrayWithError(
        `Error: boom\n    at a\n    at a\n    at b\n    at a\n    at a\n    at b\n    at log (a.js:1:1)\n    at first\n${
          "b".repeat(10)
        }…`
      ),
      "[Error: boom\n    at a\n    at a\n    at b]"
    )
    assert.strictEqual(
      arrayWithError(
        `Error: boom\n    at a\n    at a\n    at b\n    at a\n    at a\n    at b\n    at first\n    at second (a.js:1:1)\n    at third\n${
          "b".repeat(10)
        }…`
      ),
      "[Error: boom\n    at a\n    at a\n    at b]"
    )
    assert.strictEqual(
      arrayWithError("Error: boom\n    at a\n    at a\n    at b\n    at a\n    at …"),
      "[Error: boom\n    at a\n    at a\n    at b]"
    )
    // Preserved abbreviated messages that must not be mistaken for multiline frames
    const multilineMessage = `Error: boom\n    at x\n${"y".repeat(68)}`
    assert.strictEqual(arrayWithError(`${multilineMessage}\n    at …`), `[${multilineMessage}]`)
    const cutMultilineMessage = `Error: boom\n    at message text\n${"y".repeat(66)}…`
    assert.strictEqual(arrayWithError(cutMultilineMessage), `[${cutMultilineMessage}]`)
    assert.strictEqual(
      arrayWithError(`Error: boom\n    at message text\n    at ${"x".repeat(80)}…`),
      "[Error: boom\n    at message text]"
    )
  })

  it("removes a multiline method frame whose name begins with eval at", () => {
    // Chromium 155's console argument when the method ["eval at first\n    at second"] logs new Error("boom").
    const description = "Error: boom\n    at eval at first\n    at second (a.js:1:51)\n    at a.js:1:105"
    assert.strictEqual(ConsolePreview.remote({ type: "object", subtype: "error", description }, "v8"), "Error: boom")
  })

  it("handles ambiguous eval-prefixed names, commas before eval, and boundary frame syntax", () => {
    const error = (description: string) =>
      ConsolePreview.remote({ type: "object", subtype: "error", className: "Error", description }, "v8")
    // Multiline method names starting with `(eval at ` or containing ` (eval at `
    assert.strictEqual(
      error("Error: boom\n    at (eval at first\n    at second (a.js:1:51)\n    at a.js:1:105"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at foo (eval at first\n    at second (a.js:1:51)\n    at a.js:1:105"),
      "Error: boom"
    )
    // Real eval whose outer caller name itself contains a parenthesized location chunk
    assert.strictEqual(
      error(
        "Error: boom\n    at eval (eval at first\n    at second (a.js:1:54)\n    at third (b.js:1:2), <anonymous>:1:1)\n    at a.js:1:103"
      ),
      "Error: boom"
    )
    // Comma before `(eval at ` on the same line
    assert.strictEqual(
      error("Error: boom\n    at foo, bar (eval at x, a.js:1:2)\n    at a.js:1:105"),
      "Error: boom"
    )
    assert.strictEqual(
      error("Error: boom\n    at foo, bar (eval at x, <anonymous>)\n    at a.js:1:105"),
      "Error: boom"
    )
    // Valid parenthesized WebAssembly frames with a non-empty URL prefix or no prefix
    assert.strictEqual(
      error("Error: boom\n    at (a:wasm-function[0]:0x1a)\n    at run (wasm-function[0]:0x1a)\n    at a.js:1:105"),
      "Error: boom"
    )
    // Rejected non-frames: empty Wasm prefix before `:`, empty eval origin, and missing space before `(` after newline
    for (
      const line of [
        "    at fn (:wasm-function[0]:0x1a)",
        "    at (:wasm-function[0]:0x1a)",
        "    at eval (eval at , <anonymous>)",
        "    at first\n(a.js:1:2)"
      ]
    ) {
      assert.strictEqual(
        error(`Error: boom\n${line}\n${line}\n    at <anonymous>:1:20`),
        `Error: boom\n${line}`
      )
    }
  })

  it("keeps a message line ending in a comma and an anonymous marker", () => {
    // Chromium 155's console argument for new Error("boom\n    at detail, <anonymous>").
    const message = "Error: boom\n    at detail, <anonymous>"
    const description = `${message}\n    at detail, <anonymous>\n    at <anonymous>:1:13`
    assert.strictEqual(ConsolePreview.remote({ type: "object", subtype: "error", description }, "v8"), message)
  })

  it("loses a nested message line that starts with at when Chromium cuts the preview inside it", () => {
    // Chromium's property preview for [new Error("boom\n    at " + "x".repeat(200))]. A line cut short with `…` reads
    // the same whether it began a frame or the message, and V8 sends nothing else, so it is removed as a frame.
    const description = `Error: boom\n    at ${"x".repeat(80)}…`
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        subtype: "array",
        description: "Array(1)",
        preview: {
          type: "object",
          subtype: "array",
          properties: [{ name: "0", type: "object", subtype: "error", value: description }]
        }
      }, "v8"),
      "[Error: boom]"
    )
  })

  // Read the first property's value as sent by Chromium 155 for a logged array containing an Error.
  const arrayWithError = (value: string) =>
    ConsolePreview.remote({
      type: "object",
      subtype: "array",
      description: "Array(1)",
      preview: { type: "object", properties: [{ name: "0", type: "object", subtype: "error", value }] }
    }, "v8")

  it("removes a complete frame before the shortened indentation of the next frame", () => {
    const message = `Error: ${"x".repeat(68)}`
    assert.strictEqual(arrayWithError(`${message}\n    at f (a.js:1:28)\n  …`), `[${message}]`)
  })

  it("keeps a frame-shaped line inside a message shortened on a later line", () => {
    // Chromium 155's property preview for an Error whose message continues with 110 y's after "detail".
    const preview = `Error: boom\n    at intro\n    at a.js:1:2\n    at detail\n${"y".repeat(44)}…`
    assert.strictEqual(arrayWithError(preview), `[${preview}]`)
  })

  it("stops removing abbreviated trailing frames at the first non-frame chunk", () => {
    const message = "Error: boom\n    at intro\n    at a.js:1:2\n    at detail"
    assert.strictEqual(arrayWithError(`${message}\n    at b.js:1:2\n  …`), `[${message}]`)
    assert.strictEqual(arrayWithError(`${message}\n    at b.js:1:2\n    at x…`), `[${message}]`)
    const continued = "Error: boom\n    at intro\n    at a.js:1:2\n    at b.js:1:2\nnot a prefix…"
    assert.strictEqual(arrayWithError(continued), `[${continued}]`)
  })

  it("removes frames when Chromium shortens a nested preview inside a multiline caller name", () => {
    // Chromium 155's preview when ["first\n" + "b".repeat(90)] calls log(), which logs [new Error("boom")].
    const description = `Error: boom\n    at log (a.js:1:29)\n    at first\n${"b".repeat(51)}…`
    assert.strictEqual(arrayWithError(description), "[Error: boom]")
  })

  it("keeps one copy of the message when Chromium shortens its repeated lines", () => {
    const message = `Error: boom\n    at message text\n${"y".repeat(25)}`
    assert.strictEqual(arrayWithError(`${message}\n    at message text\n${"y".repeat(21)}…`), `[${message}]`)
  })

  it("handles shortened nested frame prefixes, recursive stacks, and repeated message cuts", () => {
    const message = `Error: ${"x".repeat(68)}`
    assert.strictEqual(arrayWithError(`${message}\n    at f (a.js:1:28)\n…`), `[${message}]`)
    assert.strictEqual(arrayWithError(`${message}\n    at f (a.js:1:28)\n    at …`), `[${message}]`)
    assert.strictEqual(arrayWithError(`${message}\n    at f (a.js:1:28)…`), `[${message}]`)
    assert.strictEqual(
      arrayWithError(`${message}\n    at f (a.js:1:28)\n    at f (a.js:1:…`),
      `[${message}]`
    )
    assert.strictEqual(
      arrayWithError(`${message}\n    at f (a.js:1:28)\n    at f (a.js:1:28)\n  …`),
      `[${message}]`
    )
    // Repeated message cut right at the end of the second copy, or in the first frame's indentation after it
    const repeat23 = `Error: boom\n    at message text\n${"y".repeat(23)}`
    assert.strictEqual(
      arrayWithError(`${repeat23}\n    at message text\n${"y".repeat(23)}…`),
      `[${repeat23}]`
    )
    const repeat22 = `Error: boom\n    at message text\n${"y".repeat(22)}`
    assert.strictEqual(
      arrayWithError(`${repeat22}\n    at message text\n${"y".repeat(22)}\n …`),
      `[${repeat22}]`
    )
    // Multi-`    at ` message cut inside its second copy's later `    at ` line
    const multiAt = `Error: boom\n    at aaa\n    at ${"b".repeat(30)}`
    assert.strictEqual(
      arrayWithError(`${multiAt}\n    at aaa\n    at ${"b".repeat(20)}…`),
      `[${multiAt}]`
    )
  })

  it("removes a frame V8 cut short in a nested description only when it has begun one", () => {
    const nested = (value: string) =>
      ConsolePreview.remote({
        type: "object",
        subtype: "array",
        description: "Array(1)",
        preview: {
          type: "object",
          subtype: "array",
          properties: [{ name: "0", type: "object", subtype: "error", value }]
        }
      }, "v8")
    assert.strictEqual(nested("Error: boom\n    at f (http://x/a.js:1:2)\n    at http://x/a…"), "[Error: boom]")
    assert.strictEqual(nested("Error: boom\n    at …"), "[Error: boom\n    at …]")
    assert.strictEqual(nested("Error: boom\n   …"), "[Error: boom\n   …]")
    // A top-level description is never abbreviated, so its last line is the message's
    assert.strictEqual(
      ConsolePreview.remote({ type: "object", subtype: "error", description: "Error: boom\n    at http://x/a…" }, "v8"),
      "Error: boom\n    at http://x/a…"
    )
  })

  it("leaves WebKit's error descriptions, which have no stack, as they are", () => {
    assert.strictEqual(
      ConsolePreview.remote(
        { type: "object", subtype: "error", description: "Error: boom\n    at http://x/a.js:1:2" },
        "webkit"
      ),
      "Error: boom\n    at http://x/a.js:1:2"
    )
  })

  it("renders an Error as its name and whole message, without V8's stack, nested ones included", () => {
    const stack = "Error: boom\nsecond line\n    at f (http://x/a.js:1:2)\n    at http://x/a.js:3:4"
    assert.strictEqual(
      ConsolePreview.remote({ type: "object", subtype: "error", className: "Error", description: stack }, "v8"),
      "Error: boom\nsecond line"
    )
    // WebKit's description has no stack
    assert.strictEqual(
      ConsolePreview.remote(
        { type: "object", subtype: "error", className: "Error", description: "Error: boom" },
        "webkit"
      ),
      "Error: boom"
    )
    // V8 abbreviates a nested description with `…`, which can cut a frame's line short
    const error = (value: string): ConsolePreview.PreviewProperty => ({
      name: "0",
      type: "object",
      subtype: "error",
      value
    })
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        subtype: "array",
        className: "Array",
        description: "Array(1)",
        preview: { type: "object", subtype: "array", overflow: false, properties: [error(stack)] }
      }, "v8"),
      "[Error: boom\nsecond line]"
    )
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        className: "Object",
        description: "Object",
        preview: {
          type: "object",
          overflow: false,
          properties: [
            { ...error("TypeError: a\n  …"), name: "a" },
            { ...error("Error: b\n    at http://x…"), name: "b" }
          ]
        }
      }, "v8"),
      "{a: TypeError: a\n  …, b: Error: b}"
    )
    assert.strictEqual(
      ConsolePreview.remote({
        type: "object",
        subtype: "set",
        className: "Set",
        description: "Set(1)",
        preview: {
          type: "object",
          subtype: "set",
          overflow: false,
          entries: [{ value: { type: "object", subtype: "error", description: "RangeError: c\n    at g (x:1:1)" } }]
        }
      }, "v8"),
      "Set(1) {RangeError: c}"
    )
  })
})

describe("ConsolePreview.serialized", () => {
  it("renders BiDi's values as CDP's previews read", () => {
    assert.strictEqual(
      ConsolePreview.serialized({
        type: "object",
        value: [["a", { type: "array", value: [] }], ["b", { type: "string", value: "x" }]]
      }),
      "{a: Array(0), b: 'x'}"
    )
    assert.strictEqual(
      ConsolePreview.serialized({ type: "map", value: [["k", { type: "number", value: 1 }]] }),
      "Map(1) {'k' => 1}"
    )
    assert.strictEqual(ConsolePreview.serialized({ type: "bigint", value: "1" }), "1n")
    assert.strictEqual(ConsolePreview.serialized({ type: "window", value: { context: "1" } }), "Window")
    assert.strictEqual(
      ConsolePreview.serialized({
        type: "node",
        value: { nodeType: 1, localName: "div", attributes: { id: "d", class: "c" } }
      }),
      "div#d.c"
    )
    assert.strictEqual(
      ConsolePreview.serialized({
        type: "array",
        value: Array.from({ length: 101 }, () => ({ type: "number", value: 1 }))
      })?.endsWith("1, 1, …]"),
      true
    )
  })

  it("has no text for an Error, which BiDi serializes without its message", () => {
    assert.strictEqual(ConsolePreview.serialized({ type: "error", value: {} }), undefined)
  })
})
