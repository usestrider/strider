/** Chromium claims discover active page identity through tab attachment, never URL matching. */
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Page from "../../cdp/Page.ts"
import * as Target from "../../cdp/Target.ts"
import type * as L1Page from "../../Page.ts"
import type * as CdpConnection from "../../protocol/CdpConnection.ts"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import { sideSessionClosed } from "./declare.ts"
import * as Responses from "./responses.ts"
import { contextOf, pageNow, pageOf, type State } from "./state.ts"
import { contextFor } from "./tree.ts"

const dialogKind = (value: string): L1Page.Prompt["kind"] =>
  value === "alert" || value === "confirm" || value === "prompt" || value === "beforeunload" ? value : "unknown"

export const make = (
  state: State,
  browser: string,
  client: Effect.Effect<CdpConnection.CdpConnection, Adapter.AdapterError, Scope.Scope>
): Adapter.Claims => {
  const targets = () =>
    Kit.protocol(Target.getTargets({ filter: [{ exclude: false }] }).pipe(Protocol.on(state.root())))
  // Run once a claim's probes have all closed. Which page one reached isn't known where it ends before naming it, so
  // each in the tabs' context is taken to have been. The default context's id may not have been learned.
  const probed = (browserContextId: string | undefined) =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from(state.pages.values()).filter((page) =>
          !page.ended && (page.context.browserContextId ?? browserContextId) === browserContextId
        ),
        (page) => sideSessionClosed(state, page.target),
        { discard: true }
      )
    )
  const childOf = Effect.fnUntraced(
    function*(tab: Target.TargetInfo) {
      const identity = yield* client
      return yield* Effect.acquireUseRelease(
        Kit.protocol(
          Target.attachToTarget({ targetId: tab.targetId, flatten: true }).pipe(Protocol.on(identity.browser))
        ),
        ({ sessionId }) =>
          Effect.gen(function*() {
            const session = yield* identity.session(sessionId)
            const attached = yield* session.subscribe(Target.attachedToTarget)
            const next = yield* attached.pipe(
              Stream.filter((event) => event.targetInfo.type === "page" && event.targetInfo.subtype !== "prerender"),
              Stream.runHead,
              Effect.forkChild
            )
            yield* Kit.protocol(
              Target.setAutoAttach({
                autoAttach: true,
                waitForDebuggerOnStart: false,
                flatten: true,
                filter: [{ type: "page" }, { exclude: true }]
              }).pipe(Protocol.on(session))
            )
            const active = yield* Fiber.join(next)
            if (Option.isNone(active)) {
              return yield* Effect.fail(
                new Protocol.ProtocolError({ reason: new Protocol.SessionEnded({ why: "modelUnavailable" }) })
              )
            }
            return active.value.targetInfo
          }),
        ({ sessionId }) => Target.detachFromTarget({ sessionId }).pipe(Protocol.on(identity.browser), Effect.ignore)
      )
    },
    Effect.scoped,
    Effect.mapError((error) => error._tag === "ProtocolError" ? Kit.protocolError(error) : error)
  )
  const findPage: Adapter.Claims["findPage"] = Effect.fnUntraced(function*(identity) {
    const { targetInfos } = yield* targets()
    const tab = targetInfos.find((target) =>
      target.type === "tab" && target.targetId === identity.tab && target.browserContextId === identity.context
    )
    if (tab === undefined) return undefined
    const info = yield* childOf(tab).pipe(Effect.ensuring(probed(tab.browserContextId)))
    // The native target may precede its PageAdded fact on the other connection. Flush already queued
    // facts, then use the adapter's gap-free waiter for later ones. A live tab is not evidence of Gone.
    yield* state.buffer.run(() => {})
    const page = yield* state.buffer.waitFor(() =>
      Array.from(state.pages.values()).find((page) => page.targetId === info.targetId && !page.ended)
    )
    // A response held for its `ExtraInfo` keeps its `PageAdded` from the model
    yield* Responses.waitDelivered(state, "Target.getTargets")
    // The page may have ended during the wait, and its tab may have another by now
    return page.ended ? yield* findPage(identity) : page.id
  })
  return {
    browser,
    dismiss: Effect.fnUntraced(function*(id, prompt) {
      // Answering a prompt already known causes no event the model needs, and that prompt can be what holds up the
      // page's initial sync, so it doesn't wait for it
      const page = yield* pageNow(state, id)
      const pending = Array.from(state.obligations.values()).find((entry) =>
        entry._tag === "Prompt" && entry.prompt === prompt && entry.target.page === page
      )
      if (pending === undefined) return false
      yield* Kit.protocol(Page.handleJavaScriptDialog({ accept: false }).pipe(Protocol.on(pending.target.session)))
      yield* pending.target.session.drainObserved
      yield* state.buffer.run(() => {})
      return true
    }),
    dialogs: Effect.fnUntraced(
      function*(id) {
        const page = yield* pageOf(state, id)
        const identity = yield* client
        // Detached and answered before the settings are sent again: closing the connection alone says nothing of
        // when Chromium has reset them
        const { sessionId } = yield* Effect.acquireRelease(
          Target.attachToTarget({ targetId: page.targetId as Target.TargetID, flatten: true }).pipe(
            Protocol.on(identity.browser)
          ),
          ({ sessionId }) =>
            Target.detachFromTarget({ sessionId }).pipe(
              Protocol.on(identity.browser),
              Effect.ignore,
              Effect.andThen(sideSessionClosed(state, page.target))
            )
        )
        const session = yield* identity.session(sessionId)
        const found: Array<{ readonly kind: L1Page.Prompt["kind"]; readonly message: string }> = []
        const opened = yield* session.subscribe(Page.javascriptDialogOpening)
        yield* Stream.runForEach(opened, (event) =>
          Effect.sync(() => {
            found.push({
              kind: dialogKind(event.type),
              message: event.message
            })
          })).pipe(Effect.forkChild)
        yield* Page.enable().pipe(Protocol.on(session))
        yield* session.drainObserved
        return found
      },
      Effect.scoped,
      Effect.mapError((error) => error._tag === "ProtocolError" ? Kit.protocolError(error) : error)
    ),
    page: Effect.fnUntraced(function*(id) {
      const page = yield* pageOf(state, id)
      const { targetInfos } = yield* targets()
      const info = targetInfos.find((target) => target.targetId === page.targetId)
      if (info?.browserContextId === undefined) {
        return yield* Effect.fail(Kit.unsupported("claims.contextIdentity", "Chromium did not report the page context"))
      }
      const candidates = targetInfos.filter((target) =>
        target.type === "tab" && target.browserContextId === info.browserContextId
      )
      if (candidates.length === 0) {
        return yield* Effect.fail(
          Kit.unsupported("claims.tabIdentity", "Chromium did not report any tab in the page's context")
        )
      }
      // Only a match can win. A sibling with no active child must not block discovery of this page.
      // A sibling that vanished is irrelevant; other protocol failures keep their normal error contract.
      const probes = candidates.map((candidate) =>
        childOf(candidate).pipe(
          Effect.flatMap((child) => child?.targetId === page.targetId ? Effect.succeed(candidate) : Effect.never),
          Effect.catch((error) => {
            const reason = error.reason
            const gone = reason._tag === "Gone" || (reason._tag === "Protocol" && (
              (reason.error.reason._tag === "Rejected" && reason.error.reason.reason === "NoSuchTarget") ||
              (reason.error.reason._tag === "SessionEnded" &&
                ["detached", "targetDestroyed", "swapped", "crashed"].includes(reason.error.reason.why))
            ))
            return gone ? Effect.never : Effect.fail(error)
          })
        )
      )
      // The race ends once the probes it interrupts have closed their sessions
      const tab = yield* probes.slice(1).reduce((first, next) => Effect.raceFirst(first, next), probes[0]!).pipe(
        Effect.ensuring(probed(info.browserContextId))
      )
      return { browser, tab: tab.targetId, context: info.browserContextId }
    }),
    context: Effect.fnUntraced(function*(id) {
      const context = yield* contextOf(state, id)
      if (context.browserContextId === undefined) {
        return yield* Effect.fail(Kit.unsupported("claims.contextIdentity", "Chromium did not report the context id"))
      }
      return context.browserContextId
    }),
    findPage,
    findContext: Effect.fnUntraced(function*(id) {
      const contexts = yield* Kit.protocol(Target.getBrowserContexts().pipe(Protocol.on(state.root())))
      if (!contexts.browserContextIds.some((context) => context === id)) return undefined
      const context = contextFor(state, id)
      yield* state.buffer.flush
      yield* Responses.waitDelivered(state, "Target.getBrowserContexts")
      // The context may have been disposed or removed during the wait
      const live = !context.disposed && state.contexts.get(context.id) === context
      return context.isDefault || !live ? undefined : context.id
    })
  }
}
