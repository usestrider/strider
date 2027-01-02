import { assert, describe, it } from "@effect/vitest"
import * as vm from "node:vm"
import * as UrlPattern from "../src/internal/urlPattern.ts"
import { find, install, join, retain } from "../src/internal/webSocketShim.ts"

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
    // oxlint-disable-next-line typescript/no-extraneous-class -- dummy native WebSocket constructor for shim test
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
  holder.add("bridge", "token", UrlPattern.matcherOf("", "ws://example.com/socket"), "console", 0)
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
      // oxlint-disable-next-line typescript/no-extraneous-class -- dummy native WebSocket constructor for shim test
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
    holder.add("bridge", "page", UrlPattern.matcherOf("", "ws://example.com/**"), "console", 1)
    holder.add("bridge", "context", UrlPattern.matcherOf("", "ws://example.com/**"), "console", 0)
    holder.add("bridge", "other", UrlPattern.matcherOf("", "ws://other.com/**"), "console", 0)
    vm.runInContext(`new WebSocket("ws://example.com/socket"); new WebSocket("ws://other.com/socket")`, context)
    holder.add("bridge", "newer page", UrlPattern.matcherOf("", "ws://example.com/**"), "console", 1)
    vm.runInContext(`new WebSocket("ws://example.com/socket")`, context)
    assert.deepStrictEqual(created, ["page", "other", "newer page"])
  })

  it("shares one holder among the scripts with its secret, and leaves nothing on the global", () => {
    const context = vm.createContext({
      URL,
      CustomEvent,
      EventTarget,
      performance: new EventTarget(),
      Event,
      DOMException,
      // oxlint-disable-next-line typescript/no-extraneous-class -- dummy native WebSocket constructor for shim test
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
        const first = (() => { const __strider_webSocketRouting__ = ${
          join("strider-routing:secret")
        }; return __strider_webSocketRouting__ })();
        const second = (() => { const __strider_webSocketRouting__ = ${
          join("strider-routing:secret")
        }; return __strider_webSocketRouting__ })();
        const third = (() => { const __strider_webSocketRouting__ = ${
          join("strider-routing:secret")
        }; return __strider_webSocketRouting__ })();
        const wrong = ${find("strider-routing:guess")};
        return { wrong, same: first === second && second === third }
      })()`,
      context
    )
    const after = vm.runInContext("Object.getOwnPropertyNames(globalThis)", context) as Array<string>
    assert.deepStrictEqual(
      { ...shared, added: after.filter((name) => !before.includes(name)) },
      { wrong: undefined, same: true, added: [] }
    )
  })

  it("keeps the captured holder usable when routing preload revisions overlap", async () => {
    const context = vm.createContext({
      URL,
      CustomEvent,
      EventTarget,
      performance: new EventTarget(),
      Event,
      DOMException,
      // oxlint-disable-next-line typescript/no-extraneous-class -- dummy native WebSocket constructor for shim test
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
        __strider_webSocketRouting__.add("bridge", ${JSON.stringify(token)}, ${
          JSON.stringify(UrlPattern.matcherOf("", "ws://example.com/socket"))
        }, "console", ${rank});
        return __strider_webSocketRouting__;
      })()`,
        context
      )
    // Reconciliation adds the replacement preloads before removing the previous ones. A document created
    // in that interval executes both revisions in registration order. The host retains its first capture.
    const captured = run(`const __strider_webSocketRouting__ = ${join("strider-routing:session")};`, "page", 1)
    run(`const __strider_webSocketRouting__ = ${join("strider-routing:session")};`, "context", 0)
    run(`const __strider_webSocketRouting__ = ${join("strider-routing:session")};`, "page", 1)
    run(`const __strider_webSocketRouting__ = ${join("strider-routing:session")};`, "context", 0)
    vm.runInContext("globalThis.ws = new WebSocket(\"ws://example.com/socket\")", context)
    await captured.dispatch("page", { id: "1", type: "open" })
    assert.strictEqual(vm.runInContext("ws.readyState", context), 1)
  })

  it("drops the routes an older revision's script added once a newer revision's script has run", () => {
    const created: Array<string> = []
    const context = vm.createContext({
      URL,
      CustomEvent,
      EventTarget,
      performance: new EventTarget(),
      Event,
      DOMException,
      // oxlint-disable-next-line typescript/no-extraneous-class -- dummy native WebSocket constructor for shim test
      WebSocket: class Native {
        constructor(url: string) {
          if (!/^wss?:/.test(url)) throw new DOMException("Invalid WebSocket URL", "SyntaxError")
          created.push("native")
        }
      },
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
    const run = (tokens: Array<[string, string]>, live: Array<string>) =>
      vm.runInContext(
        `(() => {
        const __strider_webSocketRouting__ = ${join("strider-routing:session")};
        ${
          tokens.map(([token, pattern]) =>
            `__strider_webSocketRouting__.add("bridge", ${JSON.stringify(token)}, ${
              JSON.stringify(UrlPattern.matcherOf("", pattern))
            }, "console", 0);`
          ).join("\n")
        }
        ${retain(live)}
      })()`,
        context
      )
    // The older revision still has "removed", newer than "kept" and the only route of /only; the newer has "kept"
    run([["kept", "ws://example.com/**"], ["removed", "ws://**"]], ["kept", "removed"])
    run([["kept", "ws://example.com/**"]], ["kept"])
    vm.runInContext(`new WebSocket("ws://example.com/socket"); new WebSocket("ws://other.com/only")`, context)
    assert.deepStrictEqual(created, ["kept", "native"])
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
      CustomEvent,
      EventTarget,
      performance: new EventTarget(),
      Event,
      // oxlint-disable-next-line typescript/no-extraneous-class -- dummy native WebSocket constructor for shim test
      WebSocket: class Native {},
      Blob,
      location: { href: "http://example.com/" },
      console: { debug() {} },
      queueMicrotask,
      __binding: (payload: string) => calls.push(payload)
    })
    vm.runInContext(`globalThis.sealed = globalThis.__binding`, context)
    vm.runInContext(
      `(${install.toString()})().add("__binding", "token", ${
        JSON.stringify(UrlPattern.matcherOf("", "ws://example.com/socket"))
      }, "binding", 0)`,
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

  it("removes a route even with all its credit spent and no acknowledgement coming", async () => {
    const { context, dispatch, waitFor } = setup()
    await dispatch({ type: "grant", direction: "page", bytes: 1 })
    await dispatch({ type: "open" })
    vm.runInContext(`ws.send("x")`, context)
    await waitFor(1)
    await dispatch({ type: "remove" })
    assert.strictEqual(vm.runInContext("ws.readyState", context), 3)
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

  class Document {
    constructor(readonly base: string) {}
    get baseURI() {
      return this.base
    }
  }
  // A window or worker before any socket, its shim given one route that matches every URL, unless `routes` is false.
  // Records the URL of each socket routed, and of each one left to the browser's constructor, which refuses it.
  const resolving = (globals: object = {}, routes = true) => {
    const routed: Array<string> = []
    const native: Array<string> = []
    const context = vm.createContext({
      URL,
      EventTarget,
      Event,
      DOMException,
      Blob,
      ArrayBuffer,
      queueMicrotask,
      // oxlint-disable-next-line typescript/no-extraneous-class -- the stand-in refuses every URL
      WebSocket: class Native {
        constructor(url: string) {
          native.push(String(url))
          throw new DOMException("refused by the browser", "SyntaxError")
        }
      },
      location: { href: "http://example.com/location/page" },
      console: {
        debug: (object: { payload: string }) => {
          const message = JSON.parse(object.payload)
          if (message.type === "create") routed.push(message.url)
        }
      },
      ...globals
    }) as vm.Context & { document?: object | undefined }
    const holder = vm.runInContext(`(${install.toString()})()`, context)
    if (routes) holder.add("bridge", "token", UrlPattern.matcherOf("", "**"), "console", 0)
    const connect = (url: string): void => vm.runInContext(`new WebSocket(${JSON.stringify(url)})`, context)
    return { context, holder, routed, native, connect }
  }

  it("resolves a URL against the base URL of the document it has then, and without one its location", () => {
    const { connect, context, routed } = resolving({ document: new Document("http://example.com/first/") })
    connect("socket")
    context.document = new Document("http://example.com/second/")
    connect("socket")
    context.document = undefined
    connect("socket")
    assert.deepStrictEqual(routed, [
      "ws://example.com/first/socket",
      "ws://example.com/second/socket",
      "ws://example.com/location/socket"
    ])
  })

  it("installs in a page that declares its own Node, and resolves against its document's base URL", () => {
    const { connect, routed } = resolving({
      document: new Document("http://example.com/base/"),
      Node: function Node() {}
    })
    connect("socket")
    assert.deepStrictEqual(routed, ["ws://example.com/base/socket"])
  })

  it("installs where `document` is a plain object, as a worker's script may define, and uses the location", () => {
    const { connect, routed } = resolving({ document: {}, Node: function Node() {} })
    connect("socket")
    assert.deepStrictEqual(routed, ["ws://example.com/location/socket"])
  })

  it("checks and refuses an input it converts only once", () => {
    const { context, native, routed } = resolving()
    assert.throws(
      () =>
        vm.runInContext(
          `
          let calls = 0
          new WebSocket({ toString() { return ++calls === 1 ? "http://[" : "ws://example.com/socket" } })
        `,
          context
        ),
      "Invalid WebSocket URL"
    )
    assert.deepStrictEqual(native, [])
    assert.deepStrictEqual(routed, [])
    assert.strictEqual(vm.runInContext("calls", context), 1)
  })

  it("does not send a matching socket to the network when the page replaces URL", () => {
    // Replaced before the shim installs, which leaves it nothing to resolve a URL with.
    const late = resolving({ URL: {} })
    assert.throws(() => late.connect("ws://example.com/socket"), "Invalid WebSocket URL")
    assert.deepStrictEqual(late.native, [])
    // Replaced after, when the shim already holds the browser's.
    const early = resolving()
    early.context.URL = {}
    early.connect("ws://example.com/socket")
    assert.deepStrictEqual(early.routed, ["ws://example.com/socket"])
    assert.deepStrictEqual(early.native, [])
  })

  const unusable = ["http://[", "ftp://example.com/", "ws://example.com/#fragment"]

  it("refuses a URL no socket can have while it has a route", () => {
    const { connect, native, routed } = resolving()
    for (const url of unusable) assert.throws(() => connect(url), "Invalid WebSocket URL")
    assert.deepStrictEqual(native, [])
    assert.deepStrictEqual(routed, [])
  })

  it("gives the browser the URL it checked against the routes when none matches", () => {
    const { connect, holder, native, routed } = resolving({}, false)
    holder.add("bridge", "token", UrlPattern.matcherOf("", "ws://elsewhere.invalid/**"), "console", 0)
    assert.throws(() => connect("socket"), "refused by the browser")
    assert.deepStrictEqual(native, ["ws://example.com/location/socket"])
    assert.deepStrictEqual(routed, [])
  })

  it("gives a URL no socket can have to the browser's constructor when it has no route", () => {
    const { connect, native } = resolving({}, false)
    for (const url of unusable) assert.throws(() => connect(url), "refused by the browser")
    assert.deepStrictEqual(native, unusable)
  })
})
