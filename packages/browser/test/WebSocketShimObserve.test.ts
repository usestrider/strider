import { assert, describe, it } from "@effect/vitest"
import * as vm from "node:vm"
import * as UrlPattern from "../src/internal/urlPattern.ts"
import { install } from "../src/internal/webSocketShim.ts"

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

interface Envelope {
  readonly type: string
  readonly token: string
  readonly id: string
  readonly [key: string]: unknown
}

// A stand-in for the browser's socket: the test drives its events, and it records what the page sends.
const setup = () => {
  const envelopes: Array<Envelope> = []
  const sent: Array<unknown> = []
  class Native extends EventTarget {
    readyState = 0
    protocol = ""
    constructor(readonly url: string, readonly protocols?: string | Array<string>) {
      super()
    }
    send(value: unknown) {
      if (this.readyState === 0) throw new DOMException("WebSocket is connecting", "InvalidStateError")
      sent.push(value)
    }
  }
  const context = vm.createContext({
    URL,
    EventTarget,
    Event,
    MessageEvent,
    CloseEvent: Closed,
    Uint8Array,
    ArrayBuffer,
    Blob,
    DOMException,
    btoa,
    atob,
    queueMicrotask,
    WebSocket: Native,
    location: { href: "http://example.com/" },
    console: { debug: (object: { payload: string }) => envelopes.push(JSON.parse(object.payload)) }
  })
  const holder = vm.runInContext(`(${install.toString()})()`, context)
  const settled = () => new Promise((resolve) => setTimeout(resolve, 0))
  const reports = () => envelopes.filter((envelope) => envelope.type !== "ready")
  return { context, holder, Native, sent, settled, reports }
}

describe("WebSocket shim observation", () => {
  it("reports the URL the browser's socket has", async () => {
    const { context, holder, settled, reports } = setup()
    holder.observe("bridge", "watch", "console")
    // The stand-in keeps the URL as given, which tells it apart from the one the shim resolves.
    vm.runInContext(`new WebSocket("socket")`, context)
    await settled()
    assert.deepStrictEqual(reports().map((report) => report.url), ["socket"])
  })

  it("reports a socket's open, frames both ways and close, and leaves its traffic unchanged", async () => {
    const { context, holder, sent, settled, reports } = setup()
    holder.observe("bridge", "watch", "console")
    const socket = vm.runInContext(
      `globalThis.received = []; const ws = new WebSocket("ws://example.com/socket", ["chat"]);
      ws.addEventListener("message", (event) => received.push(event.data)); ws`,
      context
    )
    socket.readyState = 1
    socket.protocol = "chat"
    socket.dispatchEvent(new Event("open"))
    vm.runInContext(`ws.send("hello"); ws.send(new Uint8Array([1, 2, 3]))`, context)
    socket.dispatchEvent(new MessageEvent("message", { data: "back" }))
    socket.dispatchEvent(new Closed("close", { code: 1000, reason: "done", wasClean: true }))
    await settled()
    assert.deepStrictEqual(sent.map((value) => typeof value === "string" ? value : [...(value as Uint8Array)]), [
      "hello",
      [1, 2, 3]
    ])
    assert.deepStrictEqual(vm.runInContext("received", context), ["back"])
    assert.deepStrictEqual(reports().map(({ sequence: _, token: __, ...rest }) => rest), [
      { type: "socketCreated", id: "observed-1", url: "ws://example.com/socket", protocols: ["chat"] },
      { type: "socketOpened", id: "observed-1", protocol: "chat" },
      { type: "socketMessage", id: "observed-1", direction: "page", message: { _tag: "Text", data: "hello" } },
      { type: "socketMessage", id: "observed-1", direction: "page", message: { _tag: "Binary", data: "AQID" } },
      { type: "socketMessage", id: "observed-1", direction: "server", message: { _tag: "Text", data: "back" } },
      { type: "socketClosed", id: "observed-1", code: 1000, reason: "done", wasClean: true }
    ])
  })

  it("does not report old sockets to an observer registered after their creation", async () => {
    const { context, holder, settled, reports } = setup()
    holder.observe("bridge", "first", "console")
    const socket = vm.runInContext(`globalThis.ws = new WebSocket("ws://example.com/socket"); ws`, context)
    socket.readyState = 1
    await settled()
    holder.observe("bridge", "second", "console")
    vm.runInContext(`ws.send("hello")`, context)
    await settled()
    assert.deepStrictEqual(reports().filter((report) => report.token === "second"), [])
  })

  it("reports a message over 1 MiB by its size alone, and still delivers it", async () => {
    const { context, holder, sent, settled, reports } = setup()
    holder.observe("bridge", "watch", "console")
    const socket = vm.runInContext(`globalThis.ws = new WebSocket("ws://example.com/socket"); ws`, context)
    socket.readyState = 1
    const large = "é".repeat(600_000)
    vm.runInContext(`ws.send(${JSON.stringify(large)})`, context)
    await settled()
    assert.strictEqual(sent[0], large)
    assert.deepStrictEqual(reports().at(-1)?.message, { _tag: "Omitted", size: 1_200_000 })
  })

  it("reports a failed handshake as an error, and a send while connecting as nothing", async () => {
    const { context, holder, settled, reports } = setup()
    holder.observe("bridge", "watch", "console")
    const socket = vm.runInContext(`globalThis.ws = new WebSocket("ws://example.com/refused"); ws`, context)
    assert.strictEqual(
      vm.runInContext(`try { ws.send("early") } catch (error) { error.name }`, context),
      "InvalidStateError"
    )
    socket.dispatchEvent(new Event("error"))
    socket.dispatchEvent(new Closed("close", { code: 1006, reason: "", wasClean: false }))
    await settled()
    assert.deepStrictEqual(reports().map((envelope) => envelope.type), ["socketCreated", "socketError", "socketClosed"])
  })

  it("stops reporting, and puts the browser's constructor and send back, once its last observer is removed", async () => {
    const { context, holder, Native, settled, reports } = setup()
    const send = Native.prototype.send
    holder.observe("bridge", "watch", "console")
    assert.notStrictEqual(Native.prototype.send, send)
    await holder.dispatch("watch", { type: "remove" })
    assert.strictEqual(Native.prototype.send, send)
    assert.strictEqual(vm.runInContext("WebSocket", context), Native)
    vm.runInContext(`new WebSocket("ws://example.com/socket")`, context)
    await settled()
    assert.deepStrictEqual(reports(), [])
  })

  it("leaves a routed socket to its route", () => {
    const { context, holder, reports } = setup()
    holder.observe("bridge", "watch", "console")
    holder.add("bridge", "route", UrlPattern.matcherOf("", "ws://example.com/routed"), "console", 0)
    vm.runInContext(`new WebSocket("ws://example.com/routed")`, context)
    assert.deepStrictEqual(reports().map((envelope) => [envelope.type, envelope.token]), [["create", "route"]])
  })

  it("reconnects a failed route and an observer past its lifecycle limit", async () => {
    const { context, holder, reports, settled } = setup()
    holder.add("bridge", "route", UrlPattern.matcherOf("", "ws://example.com/routed"), "console", 0)
    await holder.dispatch("route", { type: "faultRealm" })
    holder.observe("watcher", "watch", "console")
    vm.runInContext(`for (let i = 0; i < 1025; i++) new WebSocket("ws://example.com/socket")`, context)
    await settled()
    assert.strictEqual(reports().at(-1)?.type, "observerOverflow")
    holder.reconnect("route", "bridge")
    holder.reconnect("watch", "watcher")
    vm.runInContext(`new WebSocket("ws://example.com/routed"); new WebSocket("ws://example.com/socket")`, context)
    await settled()
    assert.deepStrictEqual(reports().slice(-2).map((report) => report.type), ["create", "socketCreated"])
  })

  it("forgets unacknowledged frames of a socket opened during restore on reconnect", async () => {
    const { context, holder, reports, settled } = setup()
    holder.observe("bridge", "watch", "console")
    const socket = vm.runInContext(`globalThis.ws = new WebSocket("ws://example.com/socket"); ws`, context)
    socket.readyState = 1
    vm.runInContext(`for (let i = 0; i < 256; i++) ws.send("m")`, context)
    await settled()
    assert.strictEqual(reports().length, 257)
    holder.reconnect("watch", "bridge")
    socket.send("after")
    await settled()
    assert.deepStrictEqual(reports().at(-1)?.message, { _tag: "Text", data: "after" })
  })

  it("bounds lifecycle reports at 1024 per observer and restores acknowledged credit", async () => {
    const { context, holder, settled, reports } = setup()
    holder.observe("bridge", "watch", "console")
    vm.runInContext(`for (let i = 0; i < 1024; i++) new WebSocket("ws://example.com/socket")`, context)
    await settled()
    assert.strictEqual(reports().length, 1024)
    await holder.dispatch("watch", { type: "observedLifecycle", count: 64 })
    vm.runInContext(`for (let i = 0; i < 65; i++) new WebSocket("ws://example.com/socket")`, context)
    await settled()
    assert.strictEqual(reports().filter((report) => report.type === "socketCreated").length, 1088)
    assert.strictEqual(reports().filter((report) => report.type === "observerOverflow").length, 1)
    holder.observe("bridge", "second", "console")
    vm.runInContext(`new WebSocket("ws://example.com/socket")`, context)
    await settled()
    assert.strictEqual(reports().filter((report) => report.token === "watch").length, 1089)
    assert.strictEqual(reports().filter((report) => report.token === "second").length, 1)
  })

  it("reports one overflow past 256 unacknowledged messages, then none of the socket's messages", async () => {
    const { context, holder, sent, settled, reports } = setup()
    holder.observe("bridge", "watch", "console")
    const socket = vm.runInContext(`globalThis.ws = new WebSocket("ws://example.com/socket"); ws`, context)
    socket.readyState = 1
    socket.dispatchEvent(new Event("open"))
    vm.runInContext(`for (let i = 0; i < 256; i++) ws.send("m" + i)`, context)
    await settled()
    const id = reports()[0]!.id
    // Acknowledged messages free their room again.
    await holder.dispatch("watch", { type: "observed", id, count: 10 })
    vm.runInContext(`for (let i = 256; i < 270; i++) ws.send("m" + i)`, context)
    socket.dispatchEvent(new MessageEvent("message", { data: "late" }))
    socket.dispatchEvent(new Closed("close", { code: 1000, reason: "", wasClean: true }))
    await settled()
    const types = reports().map((envelope) => envelope.type)
    assert.strictEqual(types.filter((type) => type === "socketMessage").length, 266)
    assert.deepStrictEqual(types.slice(-2), ["socketOverflow", "socketClosed"])
    assert.strictEqual(sent.length, 270)
  })
})
