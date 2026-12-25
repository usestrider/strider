/**
 * The BiDi input translation: what a pointer gesture sends to Firefox.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Adapter from "../src/internal/adapter.ts"
import { contentFrame, dispatchInput, setFilesError } from "../src/internal/bidiAdapter/input.ts"
import type { NavigableEntry, State } from "../src/internal/bidiAdapter/state.ts"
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
