/** BiDi channels are private to one opted-in declaration and scoped preload. */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Script from "../../bidi-protocol/Script.ts"
import * as Adapter from "../adapter.ts"
import * as Declarations from "../declarations.ts"
import * as Preloads from "./preloads.ts"
import { closingOf, placement, type RealmEntry, type State } from "./state.ts"

export const channel = (bridge: Adapter.HostBridge): Script.ChannelValue => ({
  type: "channel",
  value: { channel: bridge.name as Script.Channel, ownership: "root" }
})
export const prepare = Effect.fnUntraced(
  function*(state: State, scope: Adapter.DeclarationScope, bridge: Adapter.HostBridge) {
    // The realm entries it learned, kept past their removal from the table: an ended one records why it ended
    const known = new Map<string, RealmEntry>()
    const messages = yield* state.root().subscribe(Script.message).pipe(Scope.provide(bridge.scope))
    const deliver = (event: Script.MessageParameters): Effect.Effect<void> | undefined => {
      const realm = state.realms.get(event.source.realm)
      if (realm === undefined || realm.ended) {
        // A realm of a context held as a possible preload: delivered where it came, if a tab holds the context
        if (realm === undefined) {
          Preloads.defer(state, event.source.realm, () => {
            const captured = deliver(event)
            if (captured !== undefined) state.buffer.later(captured)
          })
        }
        return
      }
      known.set(event.source.realm, realm)
      if (event.data.type === "object" && event.data.handle !== undefined) {
        const handle = state.ids.handle()
        state.handles.set(handle, { handle: event.data.handle, realm: realm.bidi })
        return bridge.captured(realm.id, handle, () => !realm.ended)
      }
      if (event.data.type !== "string") return
      bridge.receive(
        realm.id,
        Effect.succeed(event.data.value),
        realm.navigable === undefined
          ? { _tag: "Worker", realm: realm.id }
          : { _tag: "Frame", page: realm.navigable.page.id, frame: realm.navigable.id },
        { isAlive: () => !realm.ended }
      )
    }
    yield* messages.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => event.channel === bridge.name ? deliver(event) : undefined).pipe(
          Effect.flatMap((captured) => captured ?? Effect.void)
        )
      ),
      Effect.onExit((exit) =>
        Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause) ? Effect.void : Effect.sync(() => {
          for (const realm of known.values()) bridge.failed(realm.id)
        })
      ),
      Effect.forkIn(bridge.scope)
    )
    const destroyed = yield* state.root().subscribe(Script.realmDestroyed).pipe(Scope.provide(bridge.scope))
    yield* destroyed.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          const realm = known.get(event.realm)
          if (realm !== undefined) {
            known.delete(event.realm)
            // The fold has already removed it, with the reason it chose
            bridge.ended(realm.id, realm.endedWith ?? closingOf(state, realm)())
          }
        })
      ),
      Effect.forkIn(bridge.scope)
    )
    for (const realm of state.realms.values()) {
      if (
        realm.ended || realm.world._tag !== "Main" || realm.navigable === undefined ||
        !Declarations.covers(scope, placement(realm.navigable))
      ) continue
      yield* state.send(Script.callFunction({
        functionDeclaration: `(send) => { globalThis[${JSON.stringify(bridge.name)}] = send }`,
        target: { realm: realm.bidi },
        arguments: [channel(bridge)],
        awaitPromise: false
      })).pipe(Effect.mapError(Adapter.protocolError))
    }
  }
)
