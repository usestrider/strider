import { assert, describe, it } from "@effect/vitest"
import * as vm from "node:vm"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as UrlPattern from "../src/internal/urlPattern.ts"
import * as Shim from "../src/internal/webSocketShim.ts"

// A registry with a way to declare a page's init scripts, and the main world's shared bundle of those it holds
const setup = () => {
  const registry = Declarations.make()
  let next = 0
  const declare = (
    source: string,
    options?: { after?: Array<Adapter.RegistrationId>; hostBridge?: Adapter.HostBridge }
  ) => {
    const id = `script-${next++}` as Adapter.RegistrationId
    registry.add(
      { _tag: "Browser" },
      {
        _tag: "InitScript",
        source,
        world: { _tag: "Main" },
        phase: "user",
        workers: false,
        timing: "beforeAuthorScript",
        after: options?.after ?? [],
        ...(options?.hostBridge === undefined ? {} : { hostBridge: options.hostBridge })
      },
      id
    )
    return id
  }
  const bundle = () =>
    registry.bundles({ context: "context" as Parameters<typeof registry.downloads>[0] }, true).get("")!.source
  return { registry, declare, bundle }
}

// A document's global, with what a shared bundle and the routing shim use
const documentGlobal = () => {
  const reported: Array<unknown> = []
  const announced: Array<string> = []
  const opened: Array<string> = []
  // A function, so it can be constructed, which records what it opens
  function NativeWebSocket(url: string) {
    opened.push(url)
  }
  const context = vm.createContext({
    document: new EventTarget(),
    performance: new EventTarget(),
    CustomEvent,
    EventTarget,
    Event,
    MessageEvent,
    CloseEvent: Event,
    Uint8Array,
    ArrayBuffer,
    Blob,
    TextEncoder,
    DOMException,
    URL,
    btoa,
    atob,
    queueMicrotask,
    WebSocket: NativeWebSocket,
    location: { href: "http://example.com/" },
    reportError: (error: Error) => reported.push(error.message),
    console: { debug: (message: string) => announced.push(message) }
  })
  const run = (source: string) => vm.runInContext(source, context)
  return { run, reported, announced, opened }
}

describe("shared init script bundles", () => {
  it("run each script once in a document that runs both the old bundle and the new one", () => {
    const { bundle, declare } = setup()
    const first = declare("window.first = (window.first ?? 0) + 1")
    declare("window.after = (window.after ?? 0) + 1", { after: [first] })
    declare("window.throwing = (window.throwing ?? 0) + 1; throw new Error('init threw')")
    const old = bundle()
    declare("window.added = (window.added ?? 0) + 1", { after: [first] })
    const { reported, run } = documentGlobal()
    run("var window = globalThis")
    run(old)
    run(bundle())
    assert.deepStrictEqual(JSON.parse(run("JSON.stringify([first, after, throwing, added])")), [1, 1, 1, 1])
    assert.deepStrictEqual(reported, ["init threw"])
    assert.deepStrictEqual(
      JSON.parse(run("JSON.stringify(Object.keys(window).filter((key) => /strider/.test(key)))")),
      []
    )
  })

  it("run the scripts in each new document, though it keeps the window", () => {
    const { bundle, declare } = setup()
    declare("window.first = (window.first ?? 0) + 1")
    const { run } = documentGlobal()
    run("var window = globalThis")
    run(bundle())
    run("document = new EventTarget()")
    run(bundle())
    assert.strictEqual(run("first"), 2)
  })

  it("run the scripts where an earlier one replaced what finds the record", () => {
    const { bundle, declare } = setup()
    declare("window.first = (window.first ?? 0) + 1")
    const old = bundle()
    declare("window.added = 1")
    const { reported, run } = documentGlobal()
    run("var window = globalThis")
    run(old)
    run("CustomEvent = function() { throw new Error('replaced') }")
    run(bundle())
    // Without the record, the new bundle can't tell that the first script ran
    assert.deepStrictEqual(JSON.parse(run("JSON.stringify([first, added])")), [2, 1])
    assert.deepStrictEqual(reported, [])
  })

  it("join the routing shim the old bundle installed, and keep only the routes they hold", () => {
    const { bundle, declare, registry } = setup()
    const route = (path: string) => {
      const token = `token-${path}`
      const pattern = UrlPattern.matcherOf("", `ws://example.com/${path}`)
      return declare(Shim.source(`bridge-${path}`, token, pattern, "console", 1, "strider-routing:secret"), {
        hostBridge: { name: `bridge-${path}`, token } as Adapter.HostBridge
      })
    }
    route("kept")
    const removed = route("removed")
    const old = bundle()
    registry.remove(removed)
    route("added")
    const { announced, opened, run } = documentGlobal()
    run(old)
    run(bundle())
    // Each route announced the shim once, the added one too
    assert.strictEqual(announced.filter((each) => String(each).startsWith("__striderWebSocketCapture:")).length, 3)
    for (const path of ["removed", "kept", "added"]) run(`new WebSocket("ws://example.com/${path}")`)
    // A routed socket opens no native one
    assert.deepStrictEqual(opened, ["ws://example.com/removed"])
  })
})
