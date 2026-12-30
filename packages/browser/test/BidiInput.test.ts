/**
 * The BiDi input translation: what a pointer gesture sends to Firefox.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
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
  Contexts.register(handlers)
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

const unclassified = (code: string) =>
  new Protocol.ProtocolError({
    reason: new Protocol.Rejected({
      method: "input.performActions",
      reason: "Unrecognized",
      code: "unknown error",
      description: `[Exception... "(null)"  nsresult: "${code}"]`
    })
  })

const outOfBounds = new Protocol.ProtocolError({
  reason: new Protocol.Rejected({
    method: "input.performActions",
    reason: "InvalidArgument",
    code: "move target out of bounds",
    description: ""
  })
})

const failure = unclassified("0x80004005 (NS_ERROR_FAILURE)")
const veto = unclassified("0x80570027 (NS_ERROR_XPC_SECURITY_MANAGER_VETO)")

const navigationStarted = (context: string, navigation = "next") => ({
  context,
  navigation,
  timestamp: 0,
  url: "http://127.0.0.1/next"
})

/** One performActions command, as the adapter sent it. */
interface Performed {
  readonly context: string
  readonly type: string
  readonly actions: ReadonlyArray<string>
}

/**
 * Dispatches `events` into the frame, or the page, where `answer` is each command's fate: the events the browser
 * sends before its reply, and the rejection it replies with, if any.
 */
const dispatching = Effect.fnUntraced(function*(
  into: "frame" | "page",
  events: ReadonlyArray<object>,
  answer: (
    performed: Performed,
    event: (method: string, params: unknown) => Effect.Effect<void>,
    index: number
  ) => Effect.Effect<Protocol.ProtocolError | void>,
  before?: (event: (method: string, params: unknown) => Effect.Effect<void>) => Effect.Effect<void>
) {
  const sent: Array<Performed> = []
  let emit: (method: string, params: unknown) => Effect.Effect<void>
  const { frame, page, state } = yield* crossSiteFrame((command, event) =>
    Effect.gen(function*() {
      emit = event
      if (command.method !== "input.performActions") return {}
      const source = command.params.actions[0]
      const performed = {
        context: command.params.context,
        type: source.type,
        actions: source.actions.map((action: { type: string }) => action.type)
      }
      sent.push(performed)
      const rejection = yield* answer(performed, emit, sent.length - 1)
      return rejection === undefined ? {} : yield* Effect.fail(rejection)
    })
  )
  if (before !== undefined) {
    yield* before((method, params) =>
      Effect.suspend(() => {
        const handlers = Kit.handlers<BidiState.Event>()
        Navigation.register(handlers)
        handlers.apply(method, params, { state, received: 0 })
        return state.buffer.flush
      })
    )
  }
  const matrix = Matrix.translation(10, 10)
  const exit = yield* dispatchInput(
    state,
    page.id,
    events as ReadonlyArray<Adapter.InputEvent>,
    into === "frame" ? { frame: frame.id, matrix, path: [{ frame: frame.id, matrix }] } : undefined,
    into === "frame" ? undefined : [page.id]
  ).pipe(Effect.exit)
  return { exit, sent }
})

const at = { x: 160, y: 85, button: "left" }
const move = { _tag: "Mouse", type: "move", ...at }
const down = { _tag: "Mouse", type: "down", ...at }
const up = { _tag: "Mouse", type: "up", ...at }
const click = [move, down, up]
const shift = (type: "down" | "up") => ({ _tag: "Key", type, key: "Shift", code: "ShiftLeft" })

const pressing = (performed: Performed) => performed.actions.includes("pointerDown")

describe("BiDi input that navigates the document it goes to", () => {
  it.effect("is cut short on a whole page, releasing on the page", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching("page", click, (performed, event) =>
        pressing(performed)
          ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), failure)
          : Effect.void)
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      assert.deepStrictEqual(sent.at(-1), { context: "page", type: "pointer", actions: ["pointerUp"] })
    }))

  it.effect("is cut short in a frame whose press navigates the top page, which takes the frame", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching("frame", click, (performed, event) =>
        pressing(performed)
          ? Effect.gen(function*() {
            yield* event("browsingContext.navigationStarted", navigationStarted("page"))
            yield* event("browsingContext.contextDestroyed", {
              context: "frame",
              url: "http://localhost/",
              userContext: "default",
              originalOpener: null,
              parent: "page",
              children: []
            })
            return veto
          })
          : Effect.void)
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      // The frame is gone, and what it held with it
      assert.isTrue(pressing(sent.at(-1)!))
    }))

  it.effect("releases on the frame that navigated, not the page", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching("frame", click, (performed, event) =>
        pressing(performed)
          ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("frame")), failure)
          : Effect.void)
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      assert.deepStrictEqual(sent.at(-1), { context: "frame", type: "pointer", actions: ["pointerUp"] })
    }))

  it.effect("is cut short at a second press, whose button it releases once", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching("page", [move, down, up, down, up], (performed, event) =>
        pressing(performed)
          ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), failure)
          : Effect.void)
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 2 }))
      assert.deepStrictEqual(
        sent.filter((each) =>
          !pressing(each)
        ),
        [
          { context: "page", type: "pointer", actions: ["pointerUp"] }
        ]
      )
    }))

  it.effect("releases the modifier it held for the gesture", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching(
        "frame",
        [shift("down"), ...click, shift("up")],
        (performed, event) =>
          pressing(performed)
            ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("frame")), failure)
            : Effect.void
      )
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      assert.deepStrictEqual(sent.slice(-2), [
        { context: "frame", type: "pointer", actions: ["pointerUp"] },
        { context: "frame", type: "key", actions: ["keyUp"] }
      ])
    }))

  it.effect("drops a release the navigation rejects too, and sends the rest", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching(
        "page",
        [shift("down"), ...click, shift("up")],
        (_, event, index) =>
          index === 0
            ? Effect.void
            : Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), failure)
      )
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      assert.deepStrictEqual(sent.slice(-2).map((each) => each.actions), [["pointerUp"], ["keyUp"]])
    }))

  it.effect("keeps the rejection if the only navigation already became a download", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", click, (performed, event) =>
        Effect.gen(function*() {
          if (!pressing(performed)) return
          const navigation = navigationStarted("page")
          yield* event("browsingContext.navigationStarted", navigation)
          yield* event("browsingContext.downloadWillBegin", {
            ...navigation,
            download: "file",
            suggestedFilename: "file.pdf"
          })
          return failure
        }))
      assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason._tag, "Protocol")
    }))

  it.effect("is cut short by a navigation that follows one that became a download", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", click, (performed, event) =>
        Effect.gen(function*() {
          if (!pressing(performed)) return
          const download = navigationStarted("page")
          yield* event("browsingContext.navigationStarted", download)
          yield* event("browsingContext.downloadWillBegin", {
            ...download,
            download: "file",
            suggestedFilename: "file.pdf"
          })
          yield* event("browsingContext.navigationStarted", navigationStarted("page", "second"))
          return failure
        }))
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
    }))

  it.effect("reports the page gone if it closes during a rejected release after navigation", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", click, (performed, event) =>
        Effect.gen(function*() {
          if (pressing(performed)) {
            yield* event("browsingContext.navigationStarted", navigationStarted("page"))
          } else {
            yield* event("browsingContext.contextDestroyed", {
              context: "page",
              url: "http://127.0.0.1/next",
              userContext: "default",
              originalOpener: null,
              parent: null,
              children: []
            })
          }
          return failure
        }))
      assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason._tag, "Gone")
    }))

  it.effect("reports the page gone if the page closes and the connection drops during release", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", click, (performed, event) =>
        Effect.gen(function*() {
          if (pressing(performed)) {
            yield* event("browsingContext.navigationStarted", navigationStarted("page"))
            return failure
          }
          yield* event("browsingContext.contextDestroyed", {
            context: "page",
            url: "http://127.0.0.1/next",
            userContext: "default",
            originalOpener: null,
            parent: null,
            children: []
          })
          return new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
        }))
      assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason._tag, "Gone")
    }))

  it.effect("fails where a release is refused for another reason", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", click, (performed, event) =>
        pressing(performed)
          ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), failure)
          : Effect.succeed(outOfBounds))
      assert.isTrue(Exit.isFailure(exit))
    }))

  it.effect("fails on the same rejection with no navigation", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching("page", click, () => Effect.succeed(failure))
      assert.isTrue(Exit.isFailure(exit))
      assert.strictEqual(sent.length, 1)
    }))

  it.effect("fails on the same rejection where the navigation started before the input", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching(
        "page",
        click,
        () => Effect.succeed(failure),
        (event) => event("browsingContext.navigationStarted", navigationStarted("page", "earlier"))
      )
      assert.isTrue(Exit.isFailure(exit))
    }))

  it.effect("fails on a rejection it knows, though a navigation started", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", click, (_, event) =>
        Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), outOfBounds))
      assert.isTrue(Exit.isFailure(exit))
    }))
})
