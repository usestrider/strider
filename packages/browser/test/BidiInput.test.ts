/**
 * The BiDi input translation: what a pointer gesture sends to Firefox.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Evaluation from "../src/internal/bidiAdapter/evaluation.ts"
import { contentFrame, dispatchInput, setFilesError } from "../src/internal/bidiAdapter/input.ts"
import * as Navigation from "../src/internal/bidiAdapter/navigation.ts"
import * as BidiState from "../src/internal/bidiAdapter/state.ts"
import type { NavigableEntry, State } from "../src/internal/bidiAdapter/state.ts"
import * as Tree from "../src/internal/bidiAdapter/tree.ts"
import * as Matrix from "../src/internal/matrix.ts"
import type * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import type * as L1Target from "../src/Target.ts"

/** Just enough state to resolve one page and record each command sent. */
const recording = () => {
  const sent: Array<unknown> = []
  const id = "page-1" as L1Target.NavigableId
  const state = {
    ids: {},
    endedPages: new Set(),
    navigablesById: new Map([[id, { removed: false, page: { id, bidi: "context-1", children: new Set() } }]]),
    mouseCapture: new Map(),
    touchCapture: new Map(),
    pointerIn: new Map(),
    send: (command: { readonly params: unknown }) => Effect.sync(() => void sent.push(command.params))
  } as unknown as State
  return { id, sent, state }
}

describe("BiDi input", () => {
  it.effect("sends a pointer move at the exact point chosen, fractions included", () =>
    Effect.gen(function*() {
      const { id, sent, state } = recording()
      const events = [
        { _tag: "Mouse", type: "move", x: 27, y: 119.5, button: "left" },
        { _tag: "Mouse", type: "down", x: 27, y: 119.5, button: "left" }
      ] as unknown as ReadonlyArray<Adapter.InputEvent>
      yield* dispatchInput(state, id, events)
      const moves = JSON.stringify(sent).match(/"type":"pointerMove","x":[^,]+,"y":[^}]+/g)
      assert.deepStrictEqual(moves, [
        "\"type\":\"pointerMove\",\"x\":27,\"y\":119.5",
        "\"type\":\"pointerMove\",\"x\":27,\"y\":119.5"
      ])
    }))

  it.effect("sends touch pointer moves at the exact point chosen, fractions included", () =>
    Effect.gen(function*() {
      const { id, sent, state } = recording()
      const events: ReadonlyArray<Adapter.InputEvent> = [{
        _tag: "Touch",
        type: "start",
        points: [{ id: 0, x: 27, y: 119.5 }],
        modifiers: { alt: false, control: false, meta: false, shift: false }
      }]
      yield* dispatchInput(state, id, events)
      assert.deepStrictEqual(sent, [{
        context: "context-1",
        actions: [{
          type: "pointer",
          id: "strider-touch",
          parameters: { pointerType: "touch" },
          actions: [
            { type: "pointerMove", x: 27, y: 119.5 },
            { type: "pointerDown", button: 0 }
          ]
        }]
      }])
    }))
})

/**
 * A page holding a frame of another site, in the adapter's own state. Each command is answered by `answer`, given the
 * function that folds one of the browser's events into that state.
 */
const crossSiteFrame = Effect.fnUntraced(function*(
  answer: (
    command: { readonly method: string; readonly params: any },
    event: (method: string, params: unknown) => Effect.Effect<void>
  ) => Effect.Effect<unknown, Protocol.ProtocolError>
) {
  const control: ProtocolClient.FoldControl = {
    sync: () => {},
    settled: () => Effect.void,
    session: () => undefined,
    received: () => undefined,
    end: () => {},
    failPending: () => {},
    run: (effect) => effect
  }
  const buffer = yield* Kit.makeFactBuffer(() => Effect.void)
  buffer.connect(control)
  const handlers = Kit.handlers<BidiState.Event>()
  Navigation.register(handlers)
  Evaluation.register(handlers)
  let received = 0
  const event = (method: string, params: unknown) =>
    Effect.suspend(() => {
      handlers.apply(method, params, { state, received: ++received })
      return buffer.flush
    })
  const root = {
    key: undefined,
    send: (command: { readonly method: string; readonly params: any }) => answer(command, event),
    drainObserved: Effect.void
  } as unknown as ProtocolClient.Session
  const state: BidiState.State = BidiState.make({
    cleanupScope: yield* Effect.scope,
    connect: { sink: () => Effect.void, ownership: "launched" },
    ids: Kit.makeIds(),
    buffer,
    control,
    root: () => root
  })
  const add = (context: string, parent: string | null, url: string) =>
    Tree.addNavigable(state, {
      context: context as never,
      parent: parent as never,
      userContext: "default",
      originalOpener: null,
      url
    }, false)!
  const page = add("page", null, "http://127.0.0.1/")
  const frame = add("frame", "page", "http://localhost/")
  yield* buffer.flush
  yield* event("script.realmCreated", {
    realm: "old",
    origin: "http://localhost",
    context: "frame",
    type: "window",
    userContext: "default"
  })
  return { state, page, frame }
})

describe("BiDi input into a frame of another site", () => {
  // As recorded from Firefox 158.0 for a click whose `mousedown` navigates the frame to the page's site: the frame
  // gets the press, its navigation starts, its realm is replaced, and then the whole command is refused. The frame
  // itself stays, and its new document commits only after the refusal
  it.effect("completes a click whose press navigated the frame before its release", () =>
    Effect.gen(function*() {
      const presses: Array<unknown> = []
      const refused = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "input.performActions",
          reason: "Unrecognized",
          code: "unknown error",
          description: "[Exception... \"(null)\"  nsresult: \"0x80004005 (NS_ERROR_FAILURE)\"  location: " +
            "\"JS frame :: chrome://remote/content/external/EventUtils.js :: synthesizeMouseAtPoint :: line 788\"  " +
            "data: no]"
        })
      })
      const { frame, page, state } = yield* crossSiteFrame((command, event) =>
        Effect.gen(function*() {
          const down = command.method === "input.performActions" &&
            command.params.actions[0].actions.some((action: { type: string }) => action.type === "pointerDown")
          if (!down) return {}
          presses.push(command.params)
          yield* event("browsingContext.navigationStarted", {
            context: "frame",
            navigation: "next",
            timestamp: 0,
            url: "http://127.0.0.1/next"
          })
          yield* event("script.realmCreated", {
            realm: "new",
            origin: "http://127.0.0.1",
            context: "frame",
            type: "window",
            userContext: "default"
          })
          yield* event("script.realmDestroyed", { realm: "old" })
          return yield* Effect.fail(refused)
        })
      )
      const matrix = Matrix.translation(10, 10)
      const point = { x: 160, y: 85, button: "left" }
      const events = [
        { _tag: "Mouse", type: "move", ...point },
        { _tag: "Mouse", type: "down", ...point },
        { _tag: "Mouse", type: "up", ...point }
      ] as unknown as ReadonlyArray<Adapter.InputEvent>
      yield* dispatchInput(state, page.id, events, { frame: frame.id, matrix, path: [{ frame: frame.id, matrix }] })
      // Sent once: the press landed, so it isn't sent again
      assert.strictEqual(presses.length, 1)
    }))
})

const noSuchFrame = new Protocol.ProtocolError({
  reason: new Protocol.Rejected({
    method: "browsingContext.locateNodes",
    reason: "NoSuchFrame",
    code: "no such frame",
    description: ""
  })
})

/**
 * A focused `object` that gives no window, in a page with two child frames: `locate` answers the lookup of each
 * child's container.
 */
const holding = (
  locate: (child: string, page: NavigableEntry) => Effect.Effect<unknown, Protocol.ProtocolError>
) => {
  const page = { id: "page-1", bidi: "context-1", removed: false } as unknown as {
    -readonly [K in keyof NavigableEntry]: NavigableEntry[K]
  }
  const child = (name: string) => ({ id: name, bidi: name }) as unknown as NavigableEntry
  page.page = page
  page.children = new Set([child("first"), child("second")])
  const document = "document-1" as L1Target.DocumentId
  page.document = { id: document, navigable: page } as unknown as NavigableEntry["document"]
  const state = {
    ids: {},
    worlds: { suffix: "" },
    endedPages: new Map(),
    navigables: new Map(),
    documents: new Map([[document, page.document]]),
    send: (command: {
      readonly method: string
      readonly params: { readonly functionDeclaration?: string; readonly locator?: any }
    }) =>
      command.method === "browsingContext.locateNodes"
        ? locate(command.params.locator.value.context, page)
        : Effect.succeed({
          type: "success",
          result: command.params.functionDeclaration === "(element) => element.localName"
            ? { type: "string", value: "object" }
            : { type: "null" }
        })
  } as unknown as State
  return contentFrame(state, { document, binding: "node-1" } as unknown as Adapter.NodeBinding)
}

const holds = { nodes: [{ sharedId: "node-1" }] }

describe("BiDi contentFrame of an object", () => {
  it.effect("skips a child that has gone", () =>
    Effect.gen(function*() {
      const frame = yield* holding((child) => child === "first" ? Effect.fail(noSuchFrame) : Effect.succeed(holds))
      assert.deepStrictEqual(frame, Option.some("second" as L1Target.NavigableId))
    }))

  it.effect("fails when the connection is lost during the lookup", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(holding(() =>
        Effect.fail(
          new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
        )
      ))
      assert(failure.reason._tag === "Gone")
      assert.strictEqual(failure.reason.target._tag, "Page")
    }))

  it.effect("fails when the parent document is replaced during the lookup", () =>
    Effect.gen(function*() {
      const failure = yield* Effect.flip(holding((_, page) =>
        Effect.suspend(() => {
          page.document = undefined
          return Effect.fail(noSuchFrame)
        })
      ))
      assert(failure.reason._tag === "Gone")
      assert.strictEqual(failure.reason.target._tag, "Document")
    }))
})

const unsupportedSetFiles = (description: string) =>
  new Protocol.ProtocolError({
    reason: new Protocol.Unsupported({
      method: "input.setFiles",
      description
    })
  })

describe("BiDi setFilesError", () => {
  it("reports a missing path that extends an existing prefix filename", () => {
    const error = setFilesError(["/tmp/conformance.ts", "/tmp/conformance.ts.missing.txt"])(
      unsupportedSetFiles(
        `Failed to add file /tmp/conformance.ts.missing.txt ([Exception... "Component returned failure code: 0x80520012 (NS_ERROR_FILE_NOT_FOUND)" nsresult: "0x80520012 (NS_ERROR_FILE_NOT_FOUND)"])`
      )
    )
    assert.strictEqual(error.reason._tag, "FileUnreadable")
    if (error.reason._tag === "FileUnreadable") {
      assert.strictEqual(error.reason.path, "/tmp/conformance.ts.missing.txt")
    }
  })

  it("reports a missing path when an existing path is a space-paren prefix of it", () => {
    const error = setFilesError(["/tmp/doc", "/tmp/doc (1).txt"])(
      unsupportedSetFiles(
        `Failed to add file /tmp/doc (1).txt ([Exception... "Component returned failure code: 0x80520012 (NS_ERROR_FILE_NOT_FOUND)" nsresult: "0x80520012 (NS_ERROR_FILE_NOT_FOUND)"])`
      )
    )
    assert.strictEqual(error.reason._tag, "FileUnreadable")
    if (error.reason._tag === "FileUnreadable") {
      assert.strictEqual(error.reason.path, "/tmp/doc (1).txt")
    }
  })

  it("falls back to the longest matching given path when the exception marker is absent", () => {
    const error = setFilesError(["/tmp/doc", "/tmp/doc (1).txt"])(
      unsupportedSetFiles("Failed to add file /tmp/doc (1).txt (NS_ERROR_FILE_NOT_FOUND)")
    )
    assert.strictEqual(error.reason._tag, "FileUnreadable")
    if (error.reason._tag === "FileUnreadable") {
      assert.strictEqual(error.reason.path, "/tmp/doc (1).txt")
    }
  })

  it("reads the Firefox error code from the exception when the filename contains a directory error code", () => {
    const path = "/tmp/conformance.ts.NS_ERROR_FILE_IS_DIRECTORY.missing.txt"
    const error = setFilesError([path])(
      unsupportedSetFiles(
        `Failed to add file ${path} ([Exception... "File error: Not found"  nsresult: "0x80520012 (NS_ERROR_FILE_NOT_FOUND)"  location: "<unknown>"  data: no])`
      )
    )
    assert.deepInclude(error.reason, { _tag: "FileUnreadable", path })
  })

  it("reads the Firefox error code from the fallback detail when the filename contains a directory error code", () => {
    const path = "/tmp/doc.NS_ERROR_FILE_IS_DIRECTORY.missing.txt"
    const error = setFilesError(["/tmp/doc", path])(
      unsupportedSetFiles(`Failed to add file ${path} (NS_ERROR_FILE_NOT_FOUND)`)
    )
    assert.deepInclude(error.reason, { _tag: "FileUnreadable", path })
  })

  it("reports a folder refusal as Unsupported naming upload.folders", () => {
    const error = setFilesError(["/tmp/folder"])(
      unsupportedSetFiles(
        `Failed to add file /tmp/folder ([Exception... "Component returned failure code: 0x8052000b (NS_ERROR_FILE_IS_DIRECTORY)" nsresult: "0x8052000b (NS_ERROR_FILE_IS_DIRECTORY)"])`
      )
    )
    assert.strictEqual(error.reason._tag, "Unsupported")
    if (error.reason._tag === "Unsupported") {
      assert.strictEqual(error.reason.capability, "upload.folders")
    }
  })

  it("reports a folder refusal as Unsupported when the folder path contains a not-found error code", () => {
    const path = "/tmp/NS_ERROR_FILE_NOT_FOUND"
    const error = setFilesError([path])(
      unsupportedSetFiles(
        `Failed to add file ${path} ([Exception... "Component returned failure code: 0x8052000b (NS_ERROR_FILE_IS_DIRECTORY)" nsresult: "0x8052000b (NS_ERROR_FILE_IS_DIRECTORY)"])`
      )
    )
    assert.strictEqual(error.reason._tag, "Unsupported")
    if (error.reason._tag === "Unsupported") {
      assert.strictEqual(error.reason.capability, "upload.folders")
    }
  })

  it("keeps an unrelated Firefox exception as a Protocol error even when the filename names known error codes", () => {
    const path = "/tmp/NS_ERROR_FILE_IS_DIRECTORY.NS_ERROR_FILE_NOT_FOUND.txt"
    const protocol = unsupportedSetFiles(
      `Failed to add file ${path} ([Exception... "Component returned failure code: 0x80004005 (NS_ERROR_FAILURE)" nsresult: "0x80004005 (NS_ERROR_FAILURE)"])`
    )
    const error = setFilesError([path])(protocol)
    assert.deepStrictEqual(error, Adapter.protocolError(protocol))
  })

  it("delegates an Unsupported refusal naming no path to Adapter.protocolError", () => {
    const protocol = unsupportedSetFiles("NS_ERROR_FILE_NOT_FOUND")
    const error = setFilesError(["/tmp/doc"])(protocol)
    assert.deepStrictEqual(error, Adapter.protocolError(protocol))
  })

  it("keeps a non-Unsupported refusal as a Protocol error", () => {
    const protocol = new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "input.setFiles",
        reason: "InvalidArgument",
        code: "invalid argument",
        description: "NS_ERROR_FILE_NOT_FOUND"
      })
    })
    const error = setFilesError(["/tmp/doc"])(protocol)
    assert.strictEqual(error.reason._tag, "Protocol")
    if (error.reason._tag === "Protocol") {
      assert.strictEqual(error.reason.error, protocol)
    }
  })
})
