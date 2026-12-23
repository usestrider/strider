/**
 * File choosers on launched stock WebKit. In automation mode the browser cancels every chooser a page opens, with no
 * files preset, and then reports it with Automation's `fileChooserDismissed`, which names the page but not the input.
 * The input is found by its `cancel` event: every frame's page world queues the inputs a trusted `cancel` reached, and
 * the oldest queued across the page's frames is the chooser's. Files chosen after are set on that input with
 * `setFilesForInputFileUpload`, which fires `input` and `change`.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import * as Protocol from "../../protocol/Protocol.ts"
import * as Automation from "../../webkit-automation-protocol/Automation.ts"
import * as Runtime from "../../webkit-stock-protocol/Runtime.ts"
import type * as Adapter from "../adapter.ts"
import * as Declarations from "../declarations.ts"
import * as Operation from "../operation.ts"
import type * as WebKitAutomation from "../webkitAutomation.ts"
import { pageWorldOf } from "./input.ts"
import { type FrameEntry, type PageEntry, placement, type RealmEntry, type State } from "./state.ts"

const queueKey = `Symbol.for("@usestrider/browser/fileChoosers")`
const seenKey = `Symbol.for("@usestrider/browser/fileChoosers/seen")`

/**
 * The page-world script that queues each input a trusted `cancel` reaches, with when and whether it takes several
 * files. A page's own `cancel` isn't trusted, and is left out. The window's listener sees an input in the document; an
 * input a script opens with `click` or `showPicker`, which may be in no document, is listened to itself. `cancel`
 * isn't composed, so an input inside a shadow root never reaches the window's listener: one a click reaches, which is
 * composed, is listened to itself from the window's `click` listener. An input inside a closed shadow root is hidden
 * from that listener's `composedPath`, so a chooser it opens, other than by a script's `click` or `showPicker`, is
 * reported without its input. A file input and a shadow root are told by brand, through the getters of the DOM
 * interfaces kept as the document started, so an input adopted from another document counts and a page's replaced
 * globals don't. An input adopted from another document keeps that window's prototype, so its `click` wrapper there
 * listens to it too: every window records an input's `cancel` in the queue of the window whose document holds the
 * input, and only once: each window keeps its set of events already seen to itself, and publishes only a function
 * that records an event's first sighting. The listener calls both sets' `has` and `add`, and every function it
 * keeps, through `Reflect.apply` as the document started, so a page that replaces either changes nothing it records.
 *
 * `click` and `showPicker` are replaced where the browser defines them, with their own descriptor's flags, so a page
 * sees the same properties; what it can observe is the replacement itself: its source (`toString`), and its frame on
 * the stack of an error thrown inside it. The queue and that function are non-enumerable properties of the window
 * under registered symbols, so a page can read them, call the function, and change the queue, but not the set.
 */
export const source = `(() => { const key = ${queueKey}; if (Object.hasOwn(window, key)) return; const queue = []; ` +
  `Object.defineProperty(window, key, { value: queue }); const seen = new WeakSet(), watched = new WeakSet(); ` +
  `const apply = Reflect.apply, has = WeakSet.prototype.has, add = WeakSet.prototype.add; ` +
  `const first = (event) => { if (apply(has, seen, [event])) return false; apply(add, seen, [event]); return true }; ` +
  `const kept = globalThis[Symbol.for("@usestrider/browser/constructors")]; ` +
  `const getterOf = (type, name) => Object.getOwnPropertyDescriptor(type.prototype, name).get; ` +
  `const nodeType = getterOf(kept?.Node ?? Node, "nodeType"), localName = getterOf(kept?.Element ?? Element, "localName"); ` +
  `const namespace = getterOf(kept?.Element ?? Element, "namespaceURI"), host = getterOf(kept?.ShadowRoot ?? ShadowRoot, "host"); ` +
  `const isInput = (value) => { try { return apply(nodeType, value, []) === 1 && ` +
  `apply(namespace, value, []) === "http://www.w3.org/1999/xhtml" && apply(localName, value, []) === "input" } catch { return false } }; ` +
  `const isShadowRoot = (value) => { try { return apply(nodeType, value, []) === 11 && (apply(host, value, []), true) } catch { return false } }; ` +
  `const ownerDocument = getterOf(kept?.Node ?? Node, "ownerDocument"), defaultView = getterOf(kept?.Document ?? Document, "defaultView"); ` +
  `Object.defineProperty(window, ${seenKey}, { value: first }); ` +
  `const home = (input) => { try { const view = apply(defaultView, apply(ownerDocument, input, []), []); ` +
  `if (view !== null && view !== window && Object.hasOwn(view, key)) return [view[key], view[${seenKey}]] } catch {} return [queue, first] }; ` +
  `const record = (event) => { const input = event.target; if (!event.isTrusted || ` +
  `!isInput(input) || input.type !== "file") return; const [into, once] = home(input); if (!once(event)) return; ` +
  `into.push({ at: performance.timeOrigin + performance.now(), multiple: input.multiple, input }) }; ` +
  `const watch = (input) => { if (!apply(has, watched, [input])) { apply(add, watched, [input]); input.addEventListener("cancel", record, true) } }; ` +
  `window.addEventListener("cancel", record, true); ` +
  `window.addEventListener("click", (event) => { const input = event.composedPath()[0]; ` +
  `if (isInput(input) && input.type === "file" && isShadowRoot(input.getRootNode())) watch(input) }, true); ` +
  `for (const name of ["click", "showPicker"]) { let owner = (kept?.HTMLInputElement ?? HTMLInputElement).prototype; ` +
  `while (owner && !Object.hasOwn(owner, name)) owner = Object.getPrototypeOf(owner); if (!owner) continue; ` +
  `const descriptor = Object.getOwnPropertyDescriptor(owner, name); const original = descriptor.value; ` +
  `if (typeof original !== "function") continue; ` +
  `Object.defineProperty(owner, name, { ...descriptor, value: { [name](...args) { ` +
  `if (isInput(this)) watch(this); ` +
  `return apply(original, this, args) } }[name] }) } })();`

const evaluate = (realm: RealmEntry, expression: string, returnByValue: boolean) =>
  Runtime.evaluate({
    expression,
    returnByValue,
    ...(realm.contextId === undefined ? {} : { contextId: realm.contextId as Runtime.ExecutionContextId }),
    doNotPauseOnExceptionsAndMuteConsole: true
  }).pipe(Protocol.on(realm.session))

const framesOf = (state: State, page: PageEntry): ReadonlyArray<FrameEntry> =>
  [...state.frames.values()].filter((frame) => frame.page === page && !frame.removed)

/** Queues choosers in the frames' current documents, which loaded before the script was set to run in each. */
export const install = (state: State, page: PageEntry) =>
  Effect.forEach(framesOf(state, page), (frame) => {
    const realm = pageWorldOf(frame)
    return realm === undefined ? Effect.void : Effect.ignore(evaluate(realm, source, true))
  }, { concurrency: "unbounded", discard: true })

const declared = (state: State, page: PageEntry) =>
  state.registry.all().some((each) =>
    each.declaration._tag === "FileChooser" && Declarations.covers(each.scope, placement(page))
  )

/** The oldest queued input across the page's frames, taken from its queue. */
const takeInput = Effect.fnUntraced(function*(state: State, page: PageEntry) {
  let oldest: { readonly realm: RealmEntry; readonly at: number; readonly multiple: boolean } | undefined
  for (const frame of framesOf(state, page)) {
    const realm = pageWorldOf(frame)
    if (realm === undefined) continue
    const peeked = yield* evaluate(
      realm,
      `(() => { const queue = window[${queueKey}]; return queue && queue.length > 0 ? [queue[0].at, queue[0].multiple] : null })()`,
      true
    ).pipe(Effect.option)
    const value = Option.isSome(peeked) ? peeked.value.result.value as [number, boolean] | null : null
    if (value !== null && (oldest === undefined || value[0] < oldest.at)) {
      oldest = { realm, at: value[0], multiple: value[1] }
    }
  }
  if (oldest === undefined) return undefined
  const taken = yield* evaluate(oldest.realm, `window[${queueKey}].shift().input`, false).pipe(Effect.option)
  const objectId = Option.isSome(taken) ? taken.value.result.objectId : undefined
  const document = oldest.realm.document
  return {
    multiple: oldest.multiple,
    element: objectId === undefined || document === undefined
      ? undefined
      : { document: document.id, binding: objectId } satisfies Adapter.NodeBinding
  }
})

/**
 * A chooser the browser dismissed in one of the process's pages. The browser cancels the chooser before it sends the
 * event (WebKit's `WebAutomationSession::handleRunOpenPanel`), and the page's process gets the cancellation first, so
 * the input's `cancel` has fired before any command sent after the event reaches the page. Each chooser takes its
 * input from the queue, declared or not, so the queue keeps step with the choosers.
 */
const dismissed = Effect.fnUntraced(function*(state: State, handle: Automation.BrowsingContextHandle) {
  const page = [...state.pageHandles].find(([, each]) => each === handle)?.[0]
  if (page === undefined || page.ended) return
  const input = yield* takeInput(state, page)
  if (!declared(state, page)) return
  const obligation = state.ids.obligation()
  state.obligations.set(obligation, { _tag: "FileChooser", id: obligation, page, element: input?.element })
  yield* state.buffer.run(() =>
    state.buffer.emit({
      _tag: "ObligationOpened",
      obligation,
      subject: {
        _tag: "FileChooser",
        navigable: page.id,
        multiple: input?.multiple ?? false,
        element: Option.fromUndefinedOr(input?.element)
      }
    })
  )
})

/** Watches a process's file choosers for the connection's life, under no operation's deadline. */
export const watch = (state: State, process: WebKitAutomation.Process) =>
  Effect.scoped(
    Effect.flatMap(
      process.automation.subscribe(Automation.fileChooserDismissed),
      Stream.runForEach((params) => dismissed(state, params.browsingContextHandle).pipe(Effect.ignore))
    )
  ).pipe(Effect.ignore, Operation.detached, Effect.forkIn(state.scope!), Effect.asVoid)
