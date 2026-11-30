import { assert, describe, it } from "@effect/vitest"
import * as vm from "node:vm"
import { accept, install, offer } from "../src/internal/webSocketShim.ts"

class Closed extends Event {
  readonly code: number
  readonly reason: string
  readonly wasClean: boolean
  constructor(type: string, options: CloseEventInit) {
    super(type)
    this.code = options.code ?? 0
    this.reason = options.reason ?? ""
    this.wasClean = options.wasClean ?? false
  }
}

const setup = (BlobConstructor = Blob) => {
  const messages: Array<{ type: string; message?: { _tag: string; data: string }; reason?: string }> = []
  let delivered: (() => void) | undefined
  const context = vm.createContext({
    URL,
    EventTarget,
    Event,
    MessageEvent,
    CloseEvent: Closed,
    Uint8Array,
    ArrayBuffer,
    Blob: BlobConstructor,
    TextEncoder,
    DOMException,
    btoa,
    atob,
    queueMicrotask,
    WebSocket: class Native {},
    location: { href: "http://example.com/" },
    console: {
      debug: (object: { payload: string }) => {
        messages.push(JSON.parse(object.payload))
        delivered?.()
      }
    }
  })
  const holder = vm.runInContext(`(${install.toString()})()`, context)
  holder.add("bridge", "token", "ws://example.com/socket", "console", 0)
  vm.runInContext(`globalThis.ws = new WebSocket("ws://example.com/socket")`, context)
  const dispatch = (command: object): Promise<void> => holder.dispatch("token", { id: "1", ...command })
  const waitFor = (count: number) =>
    new Promise<void>((resolve) => {
      const check = () => {
        if (messages.filter((message) => message.type === "message").length === count) resolve()
      }
      delivered = check
      check()
    })
  return { context, dispatch, messages, waitFor }
}

describe("WebSocket shim admission and conversion", () => {
  it("keeps host commands and envelopes out of the page's reach after install", async () => {
    const { context, dispatch, messages, waitFor } = setup()
    // A page that replaces the dispatch global, JSON.stringify and console.debug after install.
    vm.runInContext(
      `JSON.stringify = () => "bogus"; console.debug = () => {}; globalThis[Symbol.for("@usestrider/browser/webSocketRouting")] = { dispatch() {} }`,
      context
    )
    await dispatch({ type: "grant", direction: "page", bytes: 64 })
    await dispatch({ type: "open" })
    vm.runInContext(`ws.send("hi")`, context)
    await waitFor(1)
    assert.deepStrictEqual(messages.filter((message) => message.type === "message").map((m) => m.message?.data), ["hi"])
    assert.strictEqual(
      vm.runInContext(`typeof ws.native + typeof ws.route + typeof ws.queues`, context),
      "undefinedundefinedundefined"
    )
  })

  it("routes a socket to the newest matching route of the highest rank", () => {
    const created: Array<string> = []
    const context = vm.createContext({
      URL,
      EventTarget,
      Event,
      WebSocket: class Native {},
      Blob,
      location: { href: "http://example.com/" },
      console: {
        debug: (object: { payload: string }) => {
          const envelope = JSON.parse(object.payload)
          if (envelope.type === "create") created.push(envelope.token)
        }
      },
      queueMicrotask
    })
    const holder = vm.runInContext(`(${install.toString()})()`, context)
    holder.add("bridge", "page", "ws://example.com/**", "console", 1)
    holder.add("bridge", "context", "ws://example.com/**", "console", 0)
    holder.add("bridge", "other", "ws://other.com/**", "console", 0)
    vm.runInContext(`new WebSocket("ws://example.com/socket"); new WebSocket("ws://other.com/socket")`, context)
    holder.add("bridge", "newer page", "ws://example.com/**", "console", 1)
    vm.runInContext(`new WebSocket("ws://example.com/socket")`, context)
    assert.deepStrictEqual(created, ["page", "other", "newer page"])
  })

  it("hands a shim's holder to one later script with its secret, and leaves nothing on the global", () => {
    const context = vm.createContext({
      URL,
      EventTarget,
      Event,
      DOMException,
      WebSocket: class Native {
        constructor() {
          throw new DOMException("Invalid WebSocket URL", "SyntaxError")
        }
      },
      Blob,
      location: { href: "http://example.com/" },
      console: { debug() {} },
      queueMicrotask
    })
    const before = vm.runInContext("Object.getOwnPropertyNames(globalThis)", context) as Array<string>
    const shared = vm.runInContext(
      `(() => {
        const first = (() => { ${offer("strider-handoff:secret")} return __strider_webSocketRouting__ })();
        const wrong = (() => { ${accept("strider-handoff:guess")} return __strider_webSocketRouting__ })();
        const second = (() => { ${accept("strider-handoff:secret")} return __strider_webSocketRouting__ })();
        const again = (() => { ${accept("strider-handoff:secret")} return __strider_webSocketRouting__ })();
        return { wrong: wrong === undefined, same: first === second, once: again === undefined }
      })()`,
      context
    )
    const after = vm.runInContext("Object.getOwnPropertyNames(globalThis)", context) as Array<string>
    assert.deepStrictEqual(
      { ...shared, added: after.filter((name) => !before.includes(name)) },
      { wrong: true, same: true, once: true, added: [] }
    )
  })

  it("keeps the captured holder usable when routing preload revisions overlap", async () => {
    const context = vm.createContext({
      URL,
      EventTarget,
      Event,
      DOMException,
      WebSocket: class Native {},
      Blob,
      location: { href: "http://example.com/" },
      console: { debug() {} },
      queueMicrotask
    })
    const run = (prologue: string, token: string, rank: number) =>
      vm.runInContext(
        `(() => {
        ${prologue}
        __strider_webSocketRouting__.add("bridge", ${
          JSON.stringify(token)
        }, "ws://example.com/socket", "console", ${rank});
        return __strider_webSocketRouting__;
      })()`,
        context
      )
    // Reconciliation adds the replacement preloads before removing the previous ones. A document created
    // in that interval executes both revisions in registration order. The host retains its first capture.
    const captured = run(offer("strider-handoff:old"), "page", 1)
    run(accept("strider-handoff:old"), "context", 0)
    run(offer("strider-handoff:new"), "page", 1)
    run(accept("strider-handoff:new"), "context", 0)
    vm.runInContext("globalThis.ws = new WebSocket(\"ws://example.com/socket\")", context)
    await captured.dispatch("page", { id: "1", type: "open" })
    assert.strictEqual(vm.runInContext("ws.readyState", context), 1)
  })

  it("does not publish the captured holder on the page global", async () => {
    const { context, dispatch } = setup()
    vm.runInContext(
      `globalThis[Symbol.for("@usestrider/browser/webSocketRouting")] = { dispatch() {} }`,
      context
    )
    await dispatch({ type: "open" })
    assert.strictEqual(vm.runInContext("ws.readyState", context), 1)
  })

  it("removes the page-visible binding once the shim has captured it", () => {
    const calls: Array<string> = []
    const context = vm.createContext({
      URL,
      EventTarget,
      Event,
      WebSocket: class Native {},
      Blob,
      location: { href: "http://example.com/" },
      console: { debug() {} },
      queueMicrotask,
      __binding: (payload: string) => calls.push(payload)
    })
    vm.runInContext(`globalThis.sealed = globalThis.__binding`, context)
    vm.runInContext(
      `(${install.toString()})().add("__binding", "token", "ws://example.com/socket", "binding", 0)`,
      context
    )
    assert.strictEqual(vm.runInContext(`typeof globalThis.__binding`, context), "undefined")
    assert.strictEqual(calls.length, 1, "the ready envelope used the captured binding")
  })

  it("gives the page code 1005 when a close names no code, as a native close does", async () => {
    const { context, dispatch } = setup()
    await dispatch({ type: "grant", direction: "page", bytes: 64 })
    await dispatch({ type: "open" })
    vm.runInContext(`globalThis.codes = []; ws.addEventListener("close", (event) => codes.push(event.code))`, context)
    await dispatch({ type: "close", direction: "page" })
    assert.deepStrictEqual(vm.runInContext(`codes`, context), [1005])
  })

  it("keeps unrouted sockets and the constructor native-looking", () => {
    const { context } = setup()
    const result = vm.runInContext(
      `({ name: WebSocket.name, native: new WebSocket("ws://elsewhere.test/") instanceof WebSocket, constructed: new WebSocket("ws://elsewhere.test/").constructor === WebSocket })`,
      context
    )
    assert.deepStrictEqual({ ...result }, { name: "WebSocket", native: true, constructed: true })
  })

  it("sends text as the browser's USVString, replacing lone surrogates", async () => {
    // WebSocket.send(string) takes a USVString: a native socket transmits U+FFFD for a lone surrogate.
    const { context, dispatch, messages, waitFor } = setup()
    await dispatch({ type: "grant", direction: "page", bytes: 64 })
    await dispatch({ type: "open" })
    vm.runInContext(`ws.send("a\\uD800b")`, context)
    await waitFor(1)
    assert.deepStrictEqual(messages.find((message) => message.type === "message")?.message, {
      _tag: "Text",
      data: "a\uFFFDb"
    })
    vm.runInContext(`ws.send("a\\uDC00b");ws.send("a\\uD83D\\uDE00b");ws.send("\\uD800\\uD800\\uDC00\\uDC00")`, context)
    await waitFor(4)
    assert.deepStrictEqual(messages.filter((message) => message.type === "message").map((message) => message.message), [
      { _tag: "Text", data: "a\uFFFDb" },
      { _tag: "Text", data: "a\uFFFDb" },
      { _tag: "Text", data: "a\uD83D\uDE00b" },
      { _tag: "Text", data: "\uFFFD\uD800\uDC00\uFFFD" }
    ])
  })

  it("snapshots views synchronously and orders them after a pending Blob", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    class SlowBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> {
        await gate
        return super.arrayBuffer()
      }
    }
    const { context, dispatch, messages, waitFor } = setup(SlowBlob)
    await dispatch({ type: "grant", direction: "page", bytes: 8 })
    await dispatch({ type: "open" })
    vm.runInContext(
      `ws.send(new Blob([new Uint8Array([0,255,1])])); const bytes=new Uint8Array([99,2,3,88]);ws.send(bytes.subarray(1,3));bytes.fill(9);ws.send('x')`,
      context
    )
    assert.lengthOf(messages.filter((message) => message.type === "message"), 0)
    release()
    await waitFor(3)
    assert.deepStrictEqual(messages.filter((message) => message.type === "message").map((message) => message.message), [
      { _tag: "Binary", data: "AP8B" },
      { _tag: "Binary", data: "AgM=" },
      { _tag: "Text", data: "x" }
    ])
  })

  it("spends credit before Blob conversion and waits for its cancellation drain", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    class SlowBlob extends Blob {
      override async arrayBuffer(): Promise<ArrayBuffer> {
        await gate
        return super.arrayBuffer()
      }
    }
    const { context, dispatch, messages } = setup(SlowBlob)
    await dispatch({ type: "grant", direction: "page", bytes: 4 })
    await dispatch({ type: "open" })
    vm.runInContext(`ws.send(new Blob([new Uint8Array(4)]));ws.send('x')`, context)
    assert.strictEqual(vm.runInContext("ws.readyState", context), 3)
    assert.isTrue(messages.some((message) => message.type === "fault" && message.reason === "routing overflow"))
    let drained = false
    const drain = dispatch({ type: "drain" }).then(() => {
      drained = true
    })
    await Promise.resolve()
    assert.isFalse(drained)
    assert.strictEqual(vm.runInContext("ws.readyState", context), 3)
    release()
    await drain
    assert.strictEqual(vm.runInContext("ws.readyState", context), 3)
    assert.lengthOf(messages.filter((message) => message.type === "message"), 0)
  })

  it("bounds pending constructor lookup entries before host admission", () => {
    const { context, messages } = setup()
    vm.runInContext(
      `globalThis.instances = Array.from({length:32},()=>new WebSocket('ws://example.com/socket'))`,
      context
    )
    assert.lengthOf(messages.filter((message) => message.type === "create"), 16)
    assert.strictEqual(vm.runInContext("instances.filter(ws=>ws.readyState===3).length", context), 17)
  })
})
