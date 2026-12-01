/**
 * Permissions set for every origin on BiDi, whose `permissions.setPermission` takes one origin. While a context has
 * a setting for every origin in force, the browser's request intercept pauses every request (`carry.ts`, which
 * shares it), and each request that can commit a document, a page's or a frame's, waits until the settings are set
 * for its origin, the first time a request of the context reaches it, before it goes on. Other requests go on at
 * once. A name set for one origin of its own keeps that origin's setting: L1 sends what its declarations resolve to.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import type * as Network from "../../bidi-protocol/Network.ts"
import type * as Protocol from "../../protocol/Protocol.ts"
import type * as UserContext from "../../UserContext.ts"
import * as Carry from "./carry.ts"
import { resourceType } from "./mapping.ts"
import { type ContextEntry, navigableOf, type State } from "./state.ts"

/** A context's settings for every origin, and the origins its documents' requests have reached since. */
export interface Entry {
  readonly settings: Map<string, "granted" | "denied">
  /** Each origin reached, with when its settings were set. */
  readonly reached: Map<string, Deferred.Deferred<void>>
  /** `[origin, name]` JSON of the settings for one origin, which a setting for every origin leaves. */
  readonly own: Set<string>
}

const entryOf = (state: State, id: UserContext.Id): Entry => {
  let entry = state.everyOrigin.get(id)
  if (entry === undefined) {
    entry = { settings: new Map(), reached: new Map(), own: new Set() }
    state.everyOrigin.set(id, entry)
  }
  return entry
}

/** Records `name` set for every origin in context `id`, and pauses the browser's requests while one is. */
export const set = (
  state: State,
  id: UserContext.Id,
  name: string,
  setting: "granted" | "denied"
): Effect.Effect<void, Protocol.ProtocolError> => {
  entryOf(state, id).settings.set(name, setting)
  return Carry.reconcile(state, undefined)
}

/** Records `name` set for `origin` alone in context `id`. */
export const own = (state: State, id: UserContext.Id, origin: string, name: string) =>
  void entryOf(state, id).own.add(JSON.stringify([origin, name]))

/** Forgets context `id`'s settings, and ends the browser's pause with the last context's. */
export const clear = (state: State, id: UserContext.Id): Effect.Effect<void, Protocol.ProtocolError> => {
  if (!state.everyOrigin.delete(id)) return Effect.void
  return Carry.reconcile(state, undefined)
}

/**
 * What a paused request waits for before it goes on: the settings for every origin, set for its origin when it is
 * the first of its context's document requests to reach it; `undefined` when it waits for nothing.
 */
export const before = (
  state: State,
  params: {
    readonly request: Network.RequestData
    readonly context: string | null
    readonly userContext?: string | null | undefined
  },
  send: (
    context: ContextEntry,
    origin: string,
    name: string,
    setting: "granted" | "denied"
  ) => Effect.Effect<unknown, Protocol.ProtocolError>
): Effect.Effect<void> | undefined => {
  if (state.everyOrigin.size === 0 || resourceType(params.request) !== "document") return undefined
  const context = (params.userContext == null ? undefined : state.contextsByBidi.get(params.userContext)) ??
    navigableOf(state, params.context)?.context
  if (context === undefined) return undefined
  const entry = state.everyOrigin.get(context.id)
  if (entry === undefined || entry.settings.size === 0) return undefined
  const origin = URL.parse(params.request.url)?.origin
  // An opaque origin, such as a data: URL's, has nothing to grant
  if (origin === undefined || origin === "null") return undefined
  const reached = entry.reached.get(origin)
  if (reached !== undefined) return Deferred.isDoneUnsafe(reached) ? undefined : Deferred.await(reached)
  const done = Deferred.makeUnsafe<void>()
  entry.reached.set(origin, done)
  const granted = state.granted.get(context.id) ?? new Set()
  state.granted.set(context.id, granted)
  return Effect.forEach([...entry.settings], ([name, setting]) => {
    const key = JSON.stringify([origin, name])
    if (entry.own.has(key)) return Effect.void
    granted.add(key)
    return Effect.ignore(send(context, origin, name, setting))
  }, { discard: true }).pipe(Effect.ensuring(Deferred.succeed(done, undefined)))
}
