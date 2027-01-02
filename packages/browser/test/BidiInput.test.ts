/**
 * The BiDi input translation: what a pointer gesture sends to Firefox.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Scope from "effect/Scope"
import * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Contexts from "../src/internal/bidiAdapter/contexts.ts"
import * as Evaluation from "../src/internal/bidiAdapter/evaluation.ts"
import { contentFrame, dispatchInput, setFilesError } from "../src/internal/bidiAdapter/input.ts"
import * as Navigation from "../src/internal/bidiAdapter/navigation.ts"
import type { NavigableEntry, State } from "../src/internal/bidiAdapter/state.ts"
import * as BidiState from "../src/internal/bidiAdapter/state.ts"
import * as Tree from "../src/internal/bidiAdapter/tree.ts"
import * as Input from "../src/internal/input.ts"
import * as Matrix from "../src/internal/matrix.ts"
import type * as ProtocolClient from "../src/internal/protocolClient.ts"
import * as Protocol from "../src/protocol/Protocol.ts"
import * as L1Target from "../src/Target.ts"

const noModifiers: Adapter.Modifiers = { alt: false, control: false, meta: false, shift: false }
const shiftHeld: Adapter.Modifiers = { ...noModifiers, shift: true }

/** Just enough state to resolve one page and record each command sent. */
const recording = () => {
  const sent: Array<unknown> = []
  const id = "page-1" as L1Target.NavigableId
  const page: Record<string, unknown> = { id, bidi: "context-1", children: new Set() }
  page.page = page
  const state = {
    ids: {},
    endedPages: new Set(),
    navigablesById: new Map([[id, { removed: false, page }]]),
    mouseCapture: new Map(),
    touchCapture: new Map(),
    pointerIn: new Map(),
    keysIn: new Map(),
    send: (command: { readonly params: unknown }) => Effect.sync(() => void sent.push(command.params))
  } as unknown as State
  return { id, sent, state }
}

describe("BiDi input", () => {
  it.effect("sends a pointer move at the exact point chosen, fractions included", () =>
    Effect.gen(function*() {
      const { id, sent, state } = recording()
      const events = [
        { _tag: "Mouse", type: "move", x: 27, y: 119.5, button: "left", modifiers: noModifiers },
        { _tag: "Mouse", type: "down", x: 27, y: 119.5, button: "left", modifiers: noModifiers }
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
    pendingClear: () => undefined,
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
    // A command written ahead of its turn is answered as far as it can be before the next is written
    start: (command: { readonly method: string; readonly params: any }, scope: Scope.Scope) =>
      Effect.map(
        Effect.forkIn(Effect.interruptible(answer(command, event)), scope, { startImmediately: true }),
        (answered) => Effect.map(Fiber.join(answered), (result) => ({ result, received: 0 }))
      ),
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

/** Answers a lookup of the focus in a context where nothing is focused. */
const unfocused = (
  command: { readonly method: string; readonly params: any },
  event: (method: string, params: unknown) => Effect.Effect<void>
): Effect.Effect<unknown> => {
  if (command.method !== "script.evaluate") return Effect.succeed({ type: "success", result: { type: "null" } })
  const { context, sandbox } = command.params.target
  const realm = `utility-${context}`
  return Effect.as(
    event("script.realmCreated", {
      realm,
      origin: "null",
      context,
      type: "window",
      userContext: "default",
      sandbox
    }),
    { type: "success", realm, result: { type: "undefined" } }
  )
}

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
      const point = { x: 160, y: 85, button: "left", modifiers: noModifiers }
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

describe("BiDi input's modifiers in each context", () => {
  const none = noModifiers
  const shift = shiftHeld

  const key = (type: "down" | "up", name: string, modifiers: Adapter.Modifiers) =>
    ({
      _tag: "Key",
      type,
      key: name,
      code: name === "Shift" ? "ShiftLeft" : "KeyA",
      modifiers
    }) as unknown as Adapter.InputEvent

  const click = (modifiers: Adapter.Modifiers) =>
    (["move", "down", "up"] as const).map((type) =>
      ({ _tag: "Mouse", type, x: 20, y: 20, button: "left", modifiers }) as unknown as Adapter.InputEvent
    )

  /** Each action sent, as its context and type, and a key's name. */
  const described = (params: any): Array<string> =>
    params.actions.flatMap((source: any) =>
      source.actions.map((action: any) => {
        const value = action.value === undefined ? undefined : Redacted.value(action.value as Redacted.Redacted<string>)
        const name = value === undefined ? "" : value === "" ? " Shift" : ` ${value}`
        return `${params.context} ${action.type}${name}`
      })
    )

  /**
   * A page holding a frame of another site. `reply` may answer a command in place of an empty success. `inFrame`
   * dispatches events a locator aimed into the frame, and `onPage` those of the page's own devices.
   */
  const scene = Effect.fnUntraced(function*(
    reply: (
      actions: Array<string>,
      event: (method: string, params: unknown) => Effect.Effect<void>
    ) => Effect.Effect<unknown, Protocol.ProtocolError> | undefined = () => undefined
  ) {
    const sent: Array<string> = []
    const { frame, page, state } = yield* crossSiteFrame((command, event) =>
      Effect.suspend(() => {
        if (command.method !== "input.performActions") return unfocused(command, event)
        const actions = described(command.params)
        sent.push(...actions)
        return reply(actions, event) ?? Effect.succeed({})
      })
    )
    const matrix = Matrix.translation(10, 10)
    const inFrame = (events: ReadonlyArray<Adapter.InputEvent>) => {
      // Looked up each time: a frame restored with its page is an entry of its own
      const id = state.navigables.get("frame")?.id ?? frame.id
      return dispatchInput(state, page.id, events, { frame: id, matrix, path: [{ frame: id, matrix }] })
    }
    const onPage = (events: ReadonlyArray<Adapter.InputEvent>) => dispatchInput(state, page.id, events)
    return { sent, inFrame, onPage, page, state }
  })

  const clicked = [
    "frame pointerMove",
    "frame pointerMove",
    "frame pointerDown",
    "frame pointerMove",
    "frame pointerUp"
  ]
  /** The first click moves the page's pointer onto the frame's element. */
  const entered = ["page pointerMove", ...clicked]

  it.effect("sends a gesture with no modifiers as its own actions alone", () =>
    Effect.gen(function*() {
      const { inFrame, sent } = yield* scene()
      yield* inFrame(click(none))
      assert.deepStrictEqual(sent, entered)
    }))

  it.effect("presses a held modifier in the frame once, and releases it there with the page's hold", () =>
    Effect.gen(function*() {
      const { inFrame, onPage, sent } = yield* scene()
      yield* onPage([key("down", "Shift", shift)])
      yield* inFrame(click(shift))
      yield* inFrame(click(shift))
      yield* onPage([key("up", "Shift", none)])
      assert.deepStrictEqual(sent, [
        "page keyDown Shift",
        "page pointerMove",
        "frame keyDown Shift",
        ...clicked,
        ...clicked,
        "page keyUp Shift",
        "frame keyUp Shift"
      ])
    }))

  const rejected = (reason: "Unrecognized" | "NoSuchFrame") =>
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({
        method: "input.performActions",
        reason,
        code: reason === "NoSuchFrame" ? "no such frame" : "unknown error",
        description: ""
      })
    })

  it.effect("releases, then presses, a modifier whose command a navigation rejected", () =>
    Effect.gen(function*() {
      let refuse = true
      const { inFrame, sent } = yield* scene((actions, event) => {
        if (!refuse || actions[0] !== "frame keyDown Shift") return undefined
        refuse = false
        return event("browsingContext.navigationStarted", {
          context: "frame",
          navigation: "next",
          timestamp: 0,
          url: "http://127.0.0.1/next"
        }).pipe(Effect.andThen(Effect.fail(rejected("Unrecognized"))))
      })
      // The press's flags still ask for Shift, so it stays in the frame afterwards
      yield* inFrame(click(shift))
      assert.deepStrictEqual(sent, ["page keyDown Shift", "page pointerMove", "frame keyDown Shift", ...clicked])
      sent.length = 0
      yield* inFrame(click(shift))
      assert.deepStrictEqual(sent, ["frame keyUp Shift", "frame keyDown Shift", ...clicked])
    }))

  it.effect("releases a modifier whose command was interrupted", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      let hang = true
      const { inFrame, sent } = yield* scene((actions) => {
        if (!hang || actions[0] !== "frame keyDown Shift") return undefined
        hang = false
        return Deferred.succeed(started, void 0).pipe(Effect.andThen(Effect.never))
      })
      const fiber = yield* Effect.forkChild(inFrame(click(shift)))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      sent.length = 0
      yield* inFrame(click(none))
      // The page's context still holds what it was given before the interruption, released as this input ends
      assert.deepStrictEqual(sent, ["frame keyUp Shift", ...clicked, "page keyUp Shift"])
    }))

  it.effect("sends nothing to a frame removed while it held a modifier", () =>
    Effect.gen(function*() {
      let remove = false
      const { inFrame, onPage, sent } = yield* scene((actions, event) =>
        remove && actions.includes("frame pointerUp")
          ? event("browsingContext.contextDestroyed", {
            context: "frame",
            parent: "page",
            userContext: "default",
            originalOpener: null,
            url: "http://localhost/",
            children: null
          }).pipe(Effect.andThen(Effect.fail(rejected("NoSuchFrame"))))
          : undefined
      )
      yield* onPage([key("down", "Shift", shift)])
      remove = true
      yield* inFrame(click(shift))
      sent.length = 0
      yield* onPage([key("up", "Shift", none)])
      assert.deepStrictEqual(sent, ["page keyUp Shift"])
    }))

  const type = (modifiers: Adapter.Modifiers) => [key("down", "a", modifiers), key("up", "a", modifiers)]
  const typed = ["page keyDown a", "page keyUp a"]

  /** Commits another document of the same origin to a context. */
  const commit = (state: State, context: "page" | "frame") =>
    Effect.sync(() => {
      const origin = context === "page" ? "http://127.0.0.1" : "http://localhost"
      Tree.commit(
        state,
        state.navigables.get(context)!,
        `${origin}/next`,
        origin,
        { _tag: "Navigation", navigation: "next" as never },
        undefined,
        "test"
      )
    })

  /** Restores the page from the back/forward cache, its tree listing the frame it had. */
  const restore = (state: State, page: NavigableEntry) => {
    const info = (context: string, parent: string | null, url: string) => ({
      context,
      parent,
      url,
      userContext: "default",
      originalOpener: null,
      clientWindow: "window",
      children: [] as Array<unknown>
    })
    const top = info("page", null, "http://127.0.0.1/")
    top.children.push(info("frame", "page", "http://localhost/"))
    Object.assign(state.root(), {
      sendSequenced: () => Effect.succeed({ received: 100, result: { contexts: [top] } })
    })
    return Tree.restoreWithFrames(state, page, (addFrames) => addFrames([], new Set()))
  }

  it.effect("sends a frame's keys to the outermost context of its site reached through its own parents", () =>
    Effect.gen(function*() {
      const { page, sent, state } = yield* scene()
      Tree.addNavigable(state, {
        context: "inner" as never,
        parent: "frame" as never,
        userContext: "default",
        originalOpener: null,
        url: "http://127.0.0.1/inner"
      }, false)
      // A key has no point, so its frame is named with no path to it
      const id = state.navigables.get("inner")!.id
      yield* dispatchInput(state, page.id, type(none), { frame: id, matrix: Matrix.translation(0, 0), path: [] })
      assert.deepStrictEqual(sent, ["inner keyDown a", "inner keyUp a"])
    }))

  it.effect("releases, then presses, a held modifier after the page commits a new document", () =>
    Effect.gen(function*() {
      const { onPage, sent, state } = yield* scene()
      yield* onPage([key("down", "Shift", shift)])
      yield* commit(state, "page")
      sent.length = 0
      yield* onPage(type(shift))
      yield* onPage(type(shift))
      assert.deepStrictEqual(sent, ["page keyUp Shift", "page keyDown Shift", ...typed, ...typed])
    }))

  it.effect("keeps a frame's record when the frame commits a new document", () =>
    Effect.gen(function*() {
      const { inFrame, onPage, sent, state } = yield* scene()
      yield* onPage([key("down", "Shift", shift)])
      yield* inFrame(click(shift))
      yield* commit(state, "frame")
      sent.length = 0
      yield* inFrame(click(shift))
      assert.deepStrictEqual(sent, clicked)
    }))

  it.effect("releases a modifier on a restored page, whatever its record says", () =>
    Effect.gen(function*() {
      const { onPage, page, sent, state } = yield* scene()
      yield* onPage([key("down", "Shift", shift)])
      yield* onPage([key("up", "Shift", none)])
      yield* restore(state, page)
      sent.length = 0
      yield* onPage(type(none))
      yield* onPage(type(none))
      assert.deepStrictEqual(sent, ["page keyUp Shift", ...typed, ...typed])
    }))

  it.effect("releases a modifier in a frame restored with its page", () =>
    Effect.gen(function*() {
      const { inFrame, onPage, page, sent, state } = yield* scene()
      yield* onPage([key("down", "Shift", shift)])
      yield* inFrame(click(shift))
      yield* Effect.sync(() => {
        Tree.removeNavigable(state, state.navigables.get("frame")!, new L1Target.PageClosed({ by: "script" }), "test")
      })
      yield* onPage([key("up", "Shift", none)])
      yield* restore(state, page)
      sent.length = 0
      yield* inFrame(click(none))
      assert.include(sent, "frame keyUp Shift")
      assert.isBelow(sent.indexOf("frame keyUp Shift"), sent.indexOf("frame pointerDown"))
    }))

  it.effect("sends nothing extra after a navigation for a page that never used a modifier", () =>
    Effect.gen(function*() {
      const { onPage, page, sent, state } = yield* scene()
      yield* onPage(type(none))
      yield* commit(state, "page")
      yield* restore(state, page)
      sent.length = 0
      yield* onPage(type(none))
      assert.deepStrictEqual(sent, typed)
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

/**
 * The page and frame of `crossSiteFrame`, their focus kept as `focus`: by context, the frame its focused element
 * holds, or nothing where that element is a field. `lookup` may answer a focus lookup in a context itself.
 */
const focusScene = Effect.fnUntraced(function*(
  lookup: (
    context: string,
    event: (method: string, params: unknown) => Effect.Effect<void>
  ) => Effect.Effect<unknown, Protocol.ProtocolError> | undefined = () => undefined,
  perform: (
    actions: Array<string>,
    event: (method: string, params: unknown) => Effect.Effect<void>
  ) => Effect.Effect<unknown, Protocol.ProtocolError> | undefined = () => undefined,
  content: (
    event: (method: string, params: unknown) => Effect.Effect<void>
  ) => Effect.Effect<unknown, Protocol.ProtocolError> | undefined = () => undefined
) {
  const sent: Array<string> = []
  const focus: Record<string, string | undefined> = { page: "frame" }
  let realms = 0
  const contexts = new Map<string, string>()
  const { frame, page, state } = yield* crossSiteFrame((command, event) =>
    Effect.suspend(() => {
      const { params } = command
      switch (command.method) {
        case "script.evaluate": {
          const context = params.target.context
          const realm = `utility-${++realms}`
          contexts.set(realm, context)
          return Effect.as(
            event("script.realmCreated", {
              realm,
              origin: context === "frame" ? "http://localhost" : "http://127.0.0.1",
              context,
              type: "window",
              userContext: "default",
              sandbox: params.target.sandbox
            }),
            { type: "success", realm, result: { type: "undefined" } }
          )
        }
        case "script.callFunction": {
          const context = params.target.context ?? contexts.get(params.target.realm)!
          const held = focus[context]
          if (params.target.context !== undefined) {
            return content(event) ??
              Effect.succeed({ type: "success", result: { type: "window", value: { context: held } } })
          }
          return lookup(context, event) ?? Effect.succeed({
            type: "success",
            result: {
              type: "node",
              sharedId: `focused-${context}`,
              value: { localName: held === undefined ? "input" : "iframe" }
            }
          })
        }
        default: {
          const actions: Array<string> = params.actions.flatMap((source: any) =>
            source.actions.map((action: any) =>
              action.value === undefined
                ? `${params.context} ${action.type}`
                : `${params.context} ${action.type} ${Redacted.value(action.value as Redacted.Redacted<string>)}`
            )
          )
          sent.push(...actions)
          return perform(actions, event) ?? Effect.succeed({})
        }
      }
    })
  )
  const onPage = (events: ReadonlyArray<Adapter.InputEvent>) => dispatchInput(state, page.id, events)
  const inFrame = (events: ReadonlyArray<Adapter.InputEvent>) => {
    const matrix = Matrix.translation(10, 10)
    return dispatchInput(state, page.id, events, { frame: frame.id, matrix, path: [{ frame: frame.id, matrix }] })
  }
  /** The keys other than modifiers that the record holds, in any context. */
  const recorded = () =>
    Array.from(state.keysIn.get(page.id)?.values() ?? []).flatMap((held) => Array.from(held.values()))
  return { sent, focus, onPage, inFrame, recorded, state, page }
})

const keyEvent = (type: "down" | "up", name: string) =>
  ({ _tag: "Key", type, key: name, code: "KeyA", modifiers: noModifiers }) as unknown as Adapter.InputEvent
const pressed = [keyEvent("down", "a"), keyEvent("up", "a")]

/** Adds a frame of the page's site inside the cross-site one, focused there. */
const nest = (state: State, focus: Record<string, string | undefined>) =>
  Effect.sync(() => {
    Tree.addNavigable(state, {
      context: "inner" as never,
      parent: "frame" as never,
      userContext: "default",
      originalOpener: null,
      url: "http://127.0.0.1/inner"
    }, false)
    focus.frame = "inner"
  })

const destroyed = (context: string, parent: string) => ({
  context,
  parent,
  userContext: "default",
  originalOpener: null,
  url: "http://localhost/",
  children: null
})

const refusedLookup = (reason: "NoSuchFrame" | "NoSuchObject" | "Unrecognized") =>
  Effect.fail(
    new Protocol.ProtocolError({
      reason: new Protocol.Rejected({ method: "script.callFunction", reason, code: "unknown error", description: "" })
    })
  )

const refusedKeys = Effect.fail(
  new Protocol.ProtocolError({
    reason: new Protocol.Rejected({
      method: "input.performActions",
      reason: "Unrecognized",
      code: "unknown error",
      description: ""
    })
  })
)

describe("BiDi keys that name no frame", () => {
  it.effect("do not send keys to the parent when only the lookup realm disappears", () =>
    Effect.gen(function*() {
      let first = true
      const { onPage, sent } = yield* focusScene((_, event) => {
        if (!first) return undefined
        first = false
        return Effect.andThen(event("script.realmDestroyed", { realm: "utility-1" }), refusedLookup("Unrecognized"))
      })
      // The same document still has the cross-site iframe focused. A fresh lookup can see it.
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["frame keyDown a", "frame keyUp a"])
    }))

  it.effect("are not sent after one lookup refused with nothing changed", () =>
    Effect.gen(function*() {
      let lookups = 0
      const { onPage, sent } = yield* focusScene(() => {
        lookups++
        return refusedLookup("NoSuchObject")
      })
      const error = yield* Effect.flip(onPage(pressed))
      assert.isTrue(error._tag === "AdapterError" && error.unsent === true)
      assert.strictEqual(lookups, 1)
      assert.deepStrictEqual(sent, [])
    }))

  it.effect("are not sent after a refused lookup when only a new sibling frame appeared", () =>
    Effect.gen(function*() {
      let lookups = 0
      const { onPage, sent } = yield* focusScene((_, event) => {
        if (++lookups > 1) return undefined
        return event("browsingContext.contextCreated", {
          context: "sibling",
          parent: "page",
          userContext: "default",
          originalOpener: null,
          url: "about:blank",
          children: null
        }).pipe(Effect.andThen(refusedLookup("Unrecognized")))
      })
      const result = yield* Effect.exit(onPage(pressed))
      assert.deepStrictEqual(sent, [])
      assert.strictEqual(lookups, 1)
      assert.isTrue(result._tag === "Failure")
    }))

  it.effect("search again for a document replaced after its realm ended", () =>
    Effect.gen(function*() {
      let first = true
      let replace: Effect.Effect<void> = Effect.void
      const { focus, onPage, sent, state } = yield* focusScene((context, event) => {
        if (context !== "frame" || !first) return undefined
        first = false
        return event("script.realmDestroyed", { realm: "utility-2" }).pipe(
          Effect.andThen(replace),
          Effect.andThen(refusedLookup("Unrecognized"))
        )
      })
      yield* nest(state, focus)
      replace = Effect.sync(() => {
        Tree.commit(
          state,
          state.navigables.get("frame")!,
          "http://localhost/next",
          "http://localhost",
          { _tag: "Navigation", navigation: "next" as never },
          undefined,
          "test"
        )
      })
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["inner keyDown a", "inner keyUp a"])
    }))

  // As recorded from Firefox 158.0 for a page that navigates between the two calls: the second runs in the new
  // document, which doesn't know the element, and is answered before the navigation's commit
  for (const fresh of [false, true]) {
    const title = fresh
      ? "go to the new page when the realm created by the focus lookup ends before the frame reply"
      : "go to the page where it navigates between the focused element and its frame"
    it.effect(title, () =>
      Effect.gen(function*() {
        let first = true
        const { focus, onPage, sent, state } = yield* focusScene(undefined, undefined, (event) => {
          if (!first) return undefined
          first = false
          focus.page = undefined
          return event("script.realmDestroyed", { realm: fresh ? "utility-3" : "utility-1" }).pipe(
            Effect.andThen(event("browsingContext.contextDestroyed", destroyed("frame", "page"))),
            Effect.andThen(Effect.fail(
              new Protocol.ProtocolError({
                reason: new Protocol.Rejected({
                  method: "script.callFunction",
                  reason: "NoSuchNode",
                  code: "no such node",
                  description: ""
                })
              })
            ))
          )
        })
        // The readyState checks made utility-1 and utility-2. Without the page's first realm the lookup creates its own.
        if (fresh) Tree.removeRealm(state, state.realms.get("utility-1")!, new L1Target.RealmDestroyed({}))
        yield* onPage(pressed)
        assert.deepStrictEqual(sent, ["page keyDown a", "page keyUp a"])
      }))
  }

  // The frame goes and the refusal comes before any event that ends a realm of the document asked
  it.effect("go to the page when only the focused frame has gone before the frame reply", () =>
    Effect.gen(function*() {
      let first = true
      const { focus, onPage, sent } = yield* focusScene(undefined, undefined, (event) => {
        if (!first) return undefined
        first = false
        focus.page = undefined
        return event("browsingContext.contextDestroyed", destroyed("frame", "page")).pipe(
          Effect.andThen(Effect.fail(
            new Protocol.ProtocolError({
              reason: new Protocol.Rejected({
                method: "script.callFunction",
                reason: "NoSuchNode",
                code: "no such node",
                description: ""
              })
            })
          ))
        )
      })
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["page keyDown a", "page keyUp a"])
    }))

  it.effect("report invalid key actions even if the iframe has since been removed", () =>
    Effect.gen(function*() {
      let remove: Effect.Effect<void> = Effect.void
      const invalid = new Protocol.ProtocolError({
        reason: new Protocol.Rejected({
          method: "input.performActions",
          reason: "InvalidArgument",
          code: "invalid argument",
          description: "Invalid key value"
        })
      })
      const { onPage, state } = yield* focusScene(
        undefined,
        (actions) => actions[0] === "frame keyDown a" ? Effect.andThen(remove, Effect.fail(invalid)) : undefined
      )
      remove = Effect.sync(() => {
        Tree.removeNavigable(state, state.navigables.get("frame")!, new L1Target.PageClosed({ by: "script" }), "test")
      })
      const exit = yield* Effect.exit(onPage(pressed))
      assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason._tag, "Protocol")
    }))

  it.effect("sends a page with no cross-site frame its keys and nothing else", () =>
    Effect.gen(function*() {
      const { id, sent, state } = recording()
      yield* dispatchInput(state, id, pressed)
      assert.deepStrictEqual(sent, [{
        context: "context-1",
        actions: [{
          type: "key",
          id: "strider-keyboard",
          actions: [{ type: "keyDown", value: Redacted.make("a") }, { type: "keyUp", value: Redacted.make("a") }]
        }]
      }])
    }))

  it.effect("go to the focused element's frame", () =>
    Effect.gen(function*() {
      const { onPage, recorded, sent } = yield* focusScene()
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["frame keyDown a", "frame keyUp a"])
      // A key that is up leaves the record, as its text may be a password's
      assert.deepStrictEqual(recorded(), [])
    }))

  it.effect("go to the page where the focus is on the page itself", () =>
    Effect.gen(function*() {
      const { focus, onPage, sent } = yield* focusScene()
      focus.page = undefined
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["page keyDown a", "page keyUp a"])
    }))

  it.effect("start again from the page when a frame on the way is removed", () =>
    Effect.gen(function*() {
      const { focus, onPage, sent, state } = yield* focusScene((context, event) => {
        if (context !== "frame") return undefined
        focus.page = undefined
        return event("browsingContext.contextDestroyed", destroyed("frame", "page")).pipe(
          Effect.andThen(refusedLookup("NoSuchFrame"))
        )
      })
      yield* nest(state, focus)
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["page keyDown a", "page keyUp a"])
    }))

  it.effect("start again from the page when a document on the way is replaced", () =>
    Effect.gen(function*() {
      let replace = true
      let replaced: Effect.Effect<void> = Effect.void
      const { focus, onPage, sent, state } = yield* focusScene((context) => {
        if (context !== "frame" || !replace) return undefined
        replace = false
        return Effect.andThen(replaced, refusedLookup("NoSuchObject"))
      })
      yield* nest(state, focus)
      replaced = Effect.sync(() => {
        Tree.commit(
          state,
          state.navigables.get("frame")!,
          "http://localhost/next",
          "http://localhost",
          { _tag: "Navigation", navigation: "next" as never },
          undefined,
          "test"
        )
      })
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["inner keyDown a", "inner keyUp a"])
    }))

  it.effect("are not sent when the lookup fails for another reason", () =>
    Effect.gen(function*() {
      const { onPage, sent } = yield* focusScene(() => refusedLookup("Unrecognized"))
      const error = yield* Effect.flip(onPage(pressed))
      assert.isTrue(error._tag === "AdapterError" && error.unsent === true)
      assert.deepStrictEqual(sent, [])
    }))

  it.effect("release a held key where it is down, the focus having moved", () =>
    Effect.gen(function*() {
      const { focus, onPage, recorded, sent } = yield* focusScene()
      yield* onPage([keyEvent("down", "x")])
      focus.page = undefined
      yield* onPage([keyEvent("up", "x")])
      assert.deepStrictEqual(sent, ["frame keyDown x", "page keyUp x", "frame keyUp x"])
      assert.deepStrictEqual(recorded(), [])
    }))

  it.effect("does not keep asking the same missing realm to locate focus during a release", () =>
    Effect.gen(function*() {
      let releasing = false
      let refused = 0
      const { onPage } = yield* focusScene(() => {
        if (!releasing) return undefined
        // Stop a runaway search even when the release has no deadline.
        if (++refused > 32) return refusedLookup("Unrecognized")
        return refusedLookup("NoSuchObject")
      })
      yield* onPage([keyEvent("down", "x")])
      releasing = true
      yield* Effect.exit(onPage([keyEvent("up", "x")]))
      assert.isAtMost(refused, 32)
    }))

  it.effect("does not repeat a key after its frame refused the release sent from the page", () =>
    Effect.gen(function*() {
      let refuse = true
      const { focus, onPage, sent } = yield* focusScene(undefined, (actions) => {
        if (!refuse || actions[0] !== "frame keyUp a") return undefined
        refuse = false
        sent.length = 0
        return Effect.fail(
          new Protocol.ProtocolError({
            reason: new Protocol.Rejected({
              method: "input.performActions",
              reason: "Unrecognized",
              code: "unknown error",
              description: ""
            })
          })
        )
      })
      yield* onPage([keyEvent("down", "a")])
      focus.page = undefined
      const released = yield* Effect.exit(onPage([keyEvent("up", "a")]))
      if (Exit.isFailure(released)) return
      focus.page = "frame"
      yield* onPage(pressed)
      assert.deepStrictEqual(sent.slice(-3), ["frame keyUp a", "frame keyDown a", "frame keyUp a"])
    }))

  it.effect("look again when the frame found is removed before the lookup returns", () =>
    Effect.gen(function*() {
      const { focus, onPage, sent, state } = yield* focusScene((context, event) => {
        if (context !== "frame") return undefined
        focus.page = undefined
        return Effect.as(event("browsingContext.contextDestroyed", destroyed("frame", "page")), {
          type: "success",
          result: { type: "node", sharedId: "focused-frame", value: { localName: "input" } }
        })
      })
      yield* nest(state, focus)
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["page keyDown a", "page keyUp a"])
    }))

  it.effect("went with a frame a pending navigation removed, whatever refuses them", () =>
    Effect.gen(function*() {
      let remove: Effect.Effect<void> = Effect.void
      const { onPage, sent, state } = yield* focusScene(undefined, (actions) =>
        actions[0] === "frame keyDown a"
          ? Effect.andThen(remove, refusedKeys)
          : undefined)
      remove = Effect.sync(() => {
        Tree.removeNavigable(state, state.navigables.get("frame")!, new L1Target.PageClosed({ by: "script" }), "test")
      })
      yield* onPage(pressed)
      // Not sent again: only the release goes to the page
      assert.deepStrictEqual(sent, ["frame keyDown a", "frame keyUp a", "page keyUp a"])
    }))

  it.effect("are cut short by a navigation that started during the lookup", () =>
    Effect.gen(function*() {
      let refuse = true
      const { onPage, sent } = yield* focusScene((_, event) =>
        Effect.as(
          event("browsingContext.navigationStarted", {
            context: "frame",
            navigation: "next",
            timestamp: 0,
            url: "http://localhost/next"
          }),
          { type: "success", result: { type: "node", sharedId: "focused-page", value: { localName: "iframe" } } }
        ), () => {
        if (!refuse) return undefined
        refuse = false
        return refusedKeys
      })
      yield* onPage(pressed)
      assert.deepStrictEqual(sent, ["frame keyDown a", "frame keyUp a", "frame keyUp a"])
    }))

  it.effect("release keys with no lookup", () =>
    Effect.gen(function*() {
      let lookups = 0
      const { onPage } = yield* focusScene(() => {
        lookups++
        return undefined
      })
      yield* onPage([keyEvent("down", "x")])
      lookups = 0
      yield* onPage([keyEvent("up", "x")])
      assert.strictEqual(lookups, 0)
    }))

  it.effect("repeat a held key pressed again", () =>
    Effect.gen(function*() {
      const { onPage, sent } = yield* focusScene()
      yield* onPage([keyEvent("down", "x")])
      yield* onPage([keyEvent("down", "x")])
      assert.deepStrictEqual(sent, ["frame keyDown x", "frame keyDown x"])
    }))

  it.effect("release a key an interrupted press in a frame left down", () =>
    Effect.gen(function*() {
      const started = yield* Deferred.make<void>()
      let hang = true
      const { focus, inFrame, onPage, recorded, sent } = yield* focusScene(undefined, () => {
        if (!hang) return undefined
        hang = false
        return Deferred.succeed(started, void 0).pipe(Effect.andThen(Effect.never))
      })
      const fiber = yield* Effect.forkChild(inFrame(pressed))
      yield* Deferred.await(started)
      yield* Fiber.interrupt(fiber)
      focus.page = undefined
      sent.length = 0
      yield* onPage([keyEvent("up", "a")])
      assert.deepStrictEqual(sent, ["page keyUp a", "frame keyUp a"])
      assert.deepStrictEqual(recorded(), [])
    }))
})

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
      if (command.method !== "input.performActions") return yield* unfocused(command, event)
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

const at = { x: 160, y: 85, button: "left", modifiers: noModifiers }
const move = { _tag: "Mouse", type: "move", ...at }
const down = { _tag: "Mouse", type: "down", ...at }
const up = { _tag: "Mouse", type: "up", ...at }
const click = [move, down, up]
const shift = (type: "down" | "up") => ({
  _tag: "Key",
  type,
  key: "Shift",
  code: "ShiftLeft",
  modifiers: type === "down" ? shiftHeld : noModifiers
})
const shiftClick = [shift("down"), ...click.map((each) => ({ ...each, modifiers: shiftHeld })), shift("up")]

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
      const { exit, sent } = yield* dispatching(
        "page",
        [move, down, up, down, up],
        (performed, event) =>
          pressing(performed)
            ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), failure)
            : Effect.void
      )
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 2 }))
      assert.deepStrictEqual(
        sent.filter((each) => !pressing(each)),
        [
          { context: "page", type: "pointer", actions: ["pointerUp"] }
        ]
      )
    }))

  it.effect("releases the modifier it held for the gesture", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching(
        "frame",
        shiftClick,
        (performed, event) =>
          pressing(performed)
            ? Effect.as(event("browsingContext.navigationStarted", navigationStarted("frame")), failure)
            : Effect.void
      )
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      assert.deepStrictEqual(sent.slice(-3), [
        { context: "frame", type: "pointer", actions: ["pointerUp"] },
        { context: "frame", type: "key", actions: ["keyUp"] },
        // The page's context, given Shift for the move onto the frame's element
        { context: "page", type: "key", actions: ["keyUp"] }
      ])
    }))

  it.effect("drops a release the navigation rejects too, and sends the rest", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* dispatching(
        "page",
        shiftClick,
        (_, event, index) =>
          index === 0
            ? Effect.void
            : Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), failure)
      )
      assert.deepStrictEqual(exit, Exit.succeed({ presses: 1 }))
      // The rejected release leaves Shift in doubt, so it is released once more as the input ends
      assert.deepStrictEqual(sent.slice(-3).map((each) => each.actions), [["pointerUp"], ["keyUp"], ["keyUp"]])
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
      const { exit } = yield* dispatching(
        "page",
        click,
        (_, event) => Effect.as(event("browsingContext.navigationStarted", navigationStarted("page")), outOfBounds)
      )
      assert.isTrue(Exit.isFailure(exit))
    }))
})

describe("BiDi input that closes its page", () => {
  const destroyed = {
    context: "page",
    url: "http://127.0.0.1/",
    userContext: "default",
    originalOpener: null,
    parent: null,
    children: null
  }

  const refused = new Protocol.ProtocolError({
    reason: new Protocol.Rejected({
      method: "input.performActions",
      reason: "NoSuchFrame",
      code: "no such frame",
      description: "DiscardedBrowsingContextError: BrowsingContext does no longer exist"
    })
  })

  /**
   * Answers as Firefox does for a page that closes once it has taken the action `closes` picks: a command is refused
   * at its first step after the page closed, and succeeds where it has none left.
   */
  const closingAfter = (closes: (action: string, performed: Performed) => boolean) => {
    let closed = false
    return (performed: Performed, event: (method: string, params: unknown) => Effect.Effect<void>) =>
      Effect.gen(function*() {
        for (const action of performed.actions) {
          if (closed) return refused
          if (!closes(action, performed)) continue
          closed = true
          yield* event("browsingContext.contextDestroyed", destroyed)
        }
      })
  }

  /** Answers as Firefox does for a page that closes by itself just before it takes the action `before` picks. */
  const closedBefore = (before: (action: string) => boolean) => {
    let closed = false
    return (performed: Performed, event: (method: string, params: unknown) => Effect.Effect<void>) =>
      Effect.gen(function*() {
        if (!closed && performed.actions.some(before)) {
          closed = true
          yield* event("browsingContext.contextDestroyed", destroyed)
        }
        return closed ? refused : undefined
      })
  }

  const touch = (type: "start" | "end", modifiers: Adapter.Modifiers) => ({
    _tag: "Touch",
    type,
    points: [{ id: 0, x: 160, y: 85 }],
    modifiers
  })
  const tap = [touch("start", noModifiers), touch("end", noModifiers)]
  const shiftTap = [shift("down"), touch("start", shiftHeld), touch("end", shiftHeld), shift("up")]

  const succeeded = (exit: Exit.Exit<unknown, unknown>) =>
    assert.strictEqual(Option.getOrUndefined(Exit.findErrorOption(exit)), undefined)

  const gone = (exit: Exit.Exit<unknown, Adapter.AdapterError | { readonly _tag: string }>) => {
    const error = Option.getOrUndefined(Exit.findErrorOption(exit))
    assert.strictEqual(error !== undefined && "reason" in error ? error.reason._tag : undefined, "Gone")
  }

  /**
   * Dispatches `events` where the connection drops under the first command `under` picks: the command fails with the
   * session's end, after the adapter has removed its pages or before it has.
   */
  const dropping = Effect.fnUntraced(function*(
    events: ReadonlyArray<object>,
    under: (actions: ReadonlyArray<string>) => boolean,
    removed: "before" | "after",
    why: "connectionLost" | "modelUnavailable" = "connectionLost",
    // What a launched browser's process is known to have ended as, when its connection drops
    processEnd?: L1Target.CloseReason
  ) {
    let adapter: BidiState.State
    const { page, state } = yield* crossSiteFrame((command, event) =>
      Effect.gen(function*() {
        if (command.method !== "input.performActions") return yield* unfocused(command, event)
        if (!under(command.params.actions[0].actions.map((each: { type: string }) => each.type))) return {}
        adapter.processEnd = processEnd
        if (removed === "before") {
          for (const navigable of Array.from(adapter.navigables.values())) {
            if (navigable.parent === undefined) {
              Tree.removeNavigable(adapter, navigable, processEnd ?? new L1Target.ConnectionLost({}), "test")
            }
          }
          yield* adapter.buffer.flush
        }
        return yield* Effect.fail(new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why }) }))
      })
    )
    adapter = state
    return yield* dispatchInput(state, page.id, events as ReadonlyArray<Adapter.InputEvent>, undefined, [page.id])
      .pipe(Effect.exit)
  })

  const lifting = (actions: ReadonlyArray<string>) => actions.join() === "pointerUp"
  const clicking = (actions: ReadonlyArray<string>) => actions.includes("pointerUp")
  const releasingKey = (actions: ReadonlyArray<string>) => actions.includes("keyUp")

  for (const removed of ["before", "after"] as const) {
    for (
      const [title, events, under] of [
        ["a tap's touch up", tap, lifting],
        ["a tap's touch up, with Shift", shiftTap, lifting],
        ["Shift's release, after its click was answered", shiftClick, releasingKey],
        ["a click", click, clicking]
      ] as const
    ) {
      it.effect(`fails ${title} when the connection drops under it, pages removed ${removed} it fails`, () =>
        Effect.gen(function*() {
          const exit = yield* dropping(events, under, removed)
          assert.isTrue(Exit.isFailure(exit), "the input succeeded")
          const error = Option.getOrThrow(Exit.findErrorOption(exit))
          assert.strictEqual(error.reason._tag === "Gone" && error.reason.reason._tag, "ConnectionLost", error.message)
        }))
    }
  }

  for (const removed of ["before", "after"] as const) {
    it.effect(`fails an unanswered click as the browser gone when it exits, pages removed ${removed} it fails`, () =>
      Effect.gen(function*() {
        const exited = new L1Target.BrowserClosed({})
        const exit = yield* dropping(click, clicking, removed, "connectionLost", exited)
        const error = Option.getOrThrow(Exit.findErrorOption(exit))
        assert.strictEqual(error.reason._tag === "Gone" && error.reason.reason._tag, "BrowserClosed", error.message)
      }))
  }

  it.effect("fails a click as the model lost when it is lost under it", () =>
    Effect.gen(function*() {
      const exit = yield* dropping(click, clicking, "after", "modelUnavailable")
      const error = Option.getOrThrow(Exit.findErrorOption(exit))
      assert.strictEqual(error.reason._tag === "Gone" && error.reason.reason._tag, "ModelUnavailable", error.message)
    }))

  it.effect("fails a click as the page gone when the connection drops under its lookup, with nothing sent", () =>
    Effect.gen(function*() {
      const sent: Array<string> = []
      const { page, state } = yield* crossSiteFrame((command) =>
        Effect.suspend(() => {
          sent.push(command.method)
          return Effect.fail(
            new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "connectionLost" }) })
          )
        })
      )
      // Input that names no frame looks up what is under its point before it writes anything
      const error = yield* Effect.flip(
        dispatchInput(state, page.id, click as unknown as ReadonlyArray<Adapter.InputEvent>)
      )
      assert.notInclude(sent, "input.performActions")
      assert.strictEqual(error.reason._tag === "Gone" && error.reason.reason._tag, "ConnectionLost", error.message)
      assert.isTrue(error.unsent)
    }))

  it.effect("completes a Shift-click whose page closes before Shift's release", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", shiftClick, closedBefore((action) => action === "keyUp"))
      succeeded(exit)
    }))

  for (const into of ["page", "frame"] as const) {
    it.effect(`completes a tap in the ${into} whose touch down closes the page`, () =>
      Effect.gen(function*() {
        const { exit } = yield* dispatching(into, tap, closingAfter((action) => action === "pointerDown"))
        succeeded(exit)
      }))

    it.effect(`completes a tap in the ${into} whose page closes before the touch up`, () =>
      Effect.gen(function*() {
        const { exit, sent } = yield* dispatching(into, tap, closedBefore((action) => action === "pointerUp"))
        succeeded(exit)
        assert.deepStrictEqual(sent.map((each) => each.actions), [["pointerMove", "pointerDown"], ["pointerUp"]])
      }))

    it.effect(`fails a tap in the ${into} of a page that closed before the touch down`, () =>
      Effect.gen(function*() {
        const { exit } = yield* dispatching(into, tap, closedBefore((action) => action === "pointerDown"))
        gone(exit)
      }))
  }

  it.effect("completes a tap with a modifier whose touch down closes the page", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", shiftTap, closingAfter((action) => action === "pointerDown"))
      succeeded(exit)
    }))

  it.effect("completes a click with a modifier whose release closes the page", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", shiftClick, closingAfter((action) => action === "pointerUp"))
      succeeded(exit)
    }))

  for (const [name, events] of [["tap", shiftTap], ["click", shiftClick]] as const) {
    it.effect(`completes a ${name} whose page refuses the modifier's release as gone`, () =>
      Effect.gen(function*() {
        const { exit, sent } = yield* dispatching("page", events, closedBefore((action) => action === "keyUp"))
        succeeded(exit)
        assert.deepStrictEqual(sent.at(-1)?.actions, ["keyUp"])
      }))
  }

  /**
   * Answers for an iframe removed as it takes the action `removes`, under a page that closes as the next release
   * reaches it.
   */
  const removedThenClosed = (removes: string) => {
    let removed = false
    return (performed: Performed, event: (method: string, params: unknown) => Effect.Effect<void>) =>
      Effect.gen(function*() {
        if (removed) {
          if (performed.context === "frame") return refused
          if (!performed.actions.some((action) => action === "pointerUp" || action === "keyUp")) return
          yield* event("browsingContext.contextDestroyed", destroyed)
          return refused
        }
        const at = performed.actions.indexOf(removes)
        if (performed.context !== "frame" || at < 0) return
        removed = true
        yield* event("browsingContext.contextDestroyed", {
          ...destroyed,
          context: "frame",
          parent: "page",
          url: "http://localhost/"
        })
        return at < performed.actions.length - 1 ? refused : undefined
      })
  }

  for (
    const [name, events, lands] of [
      ["tap", tap, "pointerDown"],
      ["tap with a modifier", shiftTap, "pointerDown"],
      ["click with a modifier", shiftClick, "pointerUp"]
    ] as const
  ) {
    it.effect(`completes a ${name} that removes its iframe before the page closes`, () =>
      Effect.gen(function*() {
        const { exit, sent } = yield* dispatching("frame", events, removedThenClosed(lands))
        succeeded(exit)
        assert.strictEqual(sent.at(-1)?.context, "page")
      }))
  }

  it.effect("fails as gone where the iframe was removed before the touch landed and the page closed", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("frame", tap, removedThenClosed("pointerMove"))
      gone(exit)
    }))

  it.effect("completes a tap whose page closes while its cut-short touch is released", () =>
    Effect.gen(function*() {
      let releases = 0
      const { exit, sent } = yield* dispatching("page", tap, (performed, event) =>
        Effect.gen(function*() {
          if (pressing(performed)) return
          if (releases++ === 0) {
            yield* event("browsingContext.navigationStarted", navigationStarted("page"))
            return failure
          }
          yield* event("browsingContext.contextDestroyed", destroyed)
          return refused
        }))
      succeeded(exit)
      assert.strictEqual(sent.length, 3)
    }))

  it.effect("keeps a modifier release failure while a beforeunload close can still be refused", () =>
    Effect.gen(function*() {
      const request = new L1Target.PageClosed({ by: "command" })
      const { page, state } = yield* crossSiteFrame((command, event) =>
        Effect.suspend(() => {
          if (command.method !== "input.performActions") return unfocused(command, event)
          if (command.params.actions[0].actions[0].type !== "keyUp") return Effect.succeed({})
          BidiState.addCloseRequest(page, request)
          return Effect.fail(failure)
        })
      )
      const events = Input.click(Input.make(), { x: 160, y: 85 }, "left", 1, ["Shift"])
      const exit = yield* dispatchInput(state, page.id, events, undefined, [page.id]).pipe(Effect.exit)
      assert.strictEqual(page.closeRequested, request)
      BidiState.clearCloseRequests(page)
      assert.isFalse(page.removed)
      const error = Option.getOrUndefined(Exit.findErrorOption(exit))
      assert.strictEqual(error?.reason._tag, "Protocol")
    }))

  /** A tap into an open page, not yet dispatched, and each command's actions as they are sent. */
  const tapping = Effect.fnUntraced(function*(
    events: ReadonlyArray<object>,
    answer: (actions: ReadonlyArray<string>) => Effect.Effect<unknown, Protocol.ProtocolError>
  ) {
    const sent: Array<ReadonlyArray<string>> = []
    const { page, state } = yield* crossSiteFrame((command) =>
      Effect.suspend(() => {
        const actions = command.params.actions[0].actions.map((action: { type: string }) => action.type)
        sent.push(actions)
        return answer(actions)
      })
    )
    const dispatch = dispatchInput(state, page.id, events as ReadonlyArray<Adapter.InputEvent>, undefined, [page.id])
    return { dispatch, sent }
  })

  const lifted = [["pointerMove", "pointerDown"], ["pointerUp"]]

  it.effect("sends one touch up for a tap", () =>
    Effect.gen(function*() {
      const { dispatch, sent } = yield* tapping(tap, () => Effect.succeed({}))
      yield* dispatch
      assert.deepStrictEqual(sent, lifted)
    }))

  it.effect("writes the touch up when a tap is interrupted with its touch down unanswered", () =>
    Effect.gen(function*() {
      const written = yield* Deferred.make<void>()
      const { dispatch, sent } = yield* tapping(tap, (actions) =>
        actions.includes("pointerDown")
          ? Deferred.succeed(written, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.succeed({}))
      const fiber = yield* Effect.forkChild(dispatch)
      yield* Deferred.await(written)
      yield* Fiber.interrupt(fiber)
      assert.deepStrictEqual(sent, lifted)
    }))

  // The touch's end holds a modifier the touch down didn't, so the key goes between the two, once the touch down is
  // answered
  it.effect("writes the touch up when a tap is interrupted as its touch down's answer arrives", () =>
    Effect.gen(function*() {
      const { dispatch, sent } = yield* tapping(
        [touch("start", noModifiers), touch("end", shiftHeld)],
        (actions) => actions.includes("keyDown") ? Effect.interrupt : Effect.succeed({})
      )
      const exit = yield* Effect.exit(dispatch)
      assert.isTrue(Exit.hasInterrupts(exit))
      assert.deepStrictEqual(sent, [["pointerMove", "pointerDown"], ["keyDown"], ["pointerUp"]])
    }))

  it.effect("writes the touch up when a touch down is refused and the page stays", () =>
    Effect.gen(function*() {
      const { dispatch, sent } = yield* tapping(
        tap,
        (actions) => actions.includes("pointerDown") ? Effect.fail(failure) : Effect.succeed({})
      )
      const error = Option.getOrUndefined(Exit.findErrorOption(yield* Effect.exit(dispatch)))
      assert.strictEqual(error?.reason._tag, "Protocol")
      assert.deepStrictEqual(sent, lifted)
    }))

  /** Dispatches into a page asked to close, which its `beforeunload` prompt can still refuse. */
  const whileAsked = Effect.fnUntraced(function*(
    events: ReadonlyArray<object>,
    answer: (
      actions: ReadonlyArray<string>,
      event: (method: string, params: unknown) => Effect.Effect<void>
    ) => Effect.Effect<Protocol.ProtocolError | void>,
    into: "frame" | "page" = "page"
  ) {
    const sent: Array<string> = []
    const { frame, page, state } = yield* crossSiteFrame((command, event) =>
      Effect.gen(function*() {
        const actions = command.params.actions[0].actions.map((action: { type: string }) => action.type)
        sent.push(command.params.context)
        const rejection = yield* answer(actions, event)
        return rejection === undefined ? {} : yield* Effect.fail(rejection)
      })
    )
    BidiState.addCloseRequest(page, new L1Target.PageClosed({ by: "command" }))
    const exit = yield* dispatchInput(
      state,
      page.id,
      events as ReadonlyArray<Adapter.InputEvent>,
      into === "frame" ? { frame: frame.id, matrix: Matrix.translation(10, 10), path: [] } : undefined,
      into === "frame" ? undefined : [page.id]
    ).pipe(Effect.exit)
    return { exit, sent }
  })

  it.effect("cuts a click short at its navigation while the page's close can still be refused", () =>
    Effect.gen(function*() {
      const { exit } = yield* whileAsked(click, (actions, event) =>
        Effect.gen(function*() {
          if (!actions.includes("pointerDown")) return
          yield* event("browsingContext.navigationStarted", navigationStarted("page"))
          return failure
        }))
      succeeded(exit)
    }))

  it.effect("releases on the page for a removed iframe while the page's close can still be refused", () =>
    Effect.gen(function*() {
      const { exit, sent } = yield* whileAsked(tap, (actions, event) =>
        Effect.gen(function*() {
          if (!actions.includes("pointerDown")) return
          yield* event("browsingContext.contextDestroyed", {
            ...destroyed,
            context: "frame",
            parent: "page",
            url: "http://localhost/"
          })
          return refused
        }), "frame")
      succeeded(exit)
      assert.strictEqual(sent.at(-1), "page")
    }))

  // A tap with Shift on a page whose cross-site iframe has the focus: Shift goes to the iframe, the touch to the page,
  // which is given Shift for it
  const shiftDown = "\uE008"
  const pressedInFrame = [`frame keyDown ${shiftDown}`, `page keyDown ${shiftDown}`, "page pointerMove"]
  const tapWithFocusInFrame = (scene: { readonly state: State; readonly page: NavigableEntry }) =>
    dispatchInput(
      scene.state,
      scene.page.id,
      shiftTap as ReadonlyArray<Adapter.InputEvent>,
      undefined,
      [scene.page.id]
    )

  it.effect("completes a tap whose touch down closes the page, its modifier down in the focused iframe", () =>
    Effect.gen(function*() {
      let closed = false
      const scene = yield* focusScene(undefined, (actions, event) => {
        if (closed) return Effect.fail(refused)
        if (!actions.includes("page pointerDown")) return undefined
        closed = true
        return Effect.as(event("browsingContext.contextDestroyed", destroyed), {})
      })
      succeeded(yield* Effect.exit(tapWithFocusInFrame(scene)))
      assert.deepStrictEqual(scene.sent, [...pressedInFrame, "page pointerDown"])
    }))

  it.effect("fails a tap as gone where the page closes during the focus lookup, sending no touch", () =>
    Effect.gen(function*() {
      const scene = yield* focusScene((_context, event) =>
        Effect.andThen(event("browsingContext.contextDestroyed", destroyed), Effect.fail(refused))
      )
      gone(yield* Effect.exit(tapWithFocusInFrame(scene)))
      assert.deepStrictEqual(scene.sent, [])
    }))

  it.effect("writes the touch up to the page when interrupted, its modifier down in the focused iframe", () =>
    Effect.gen(function*() {
      const written = yield* Deferred.make<void>()
      const scene = yield* focusScene(undefined, (actions) =>
        actions.includes("page pointerDown")
          ? Deferred.succeed(written, undefined).pipe(Effect.andThen(Effect.never))
          : undefined)
      const fiber = yield* Effect.forkChild(tapWithFocusInFrame(scene))
      yield* Deferred.await(written)
      yield* Fiber.interrupt(fiber)
      assert.deepStrictEqual(scene.sent, [...pressedInFrame, "page pointerDown", "page pointerUp"])
    }))

  it.effect("fails a click whose press closes the page, leaving its release unsent", () =>
    Effect.gen(function*() {
      const { exit } = yield* dispatching("page", shiftClick, closingAfter((action) => action === "pointerDown"))
      gone(exit)
    }))
})
