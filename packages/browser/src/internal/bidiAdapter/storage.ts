/**
 * Cookies and permissions on BiDi. A user context's cookies are listed from all its partitions, and set or deleted in
 * one, named by its top-level site as `sourceOrigin`; permissions are granted or denied per origin, and since BiDi has
 * no reset, the ones set are remembered and set back to `prompt`.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Permissions from "../../bidi-protocol/Permissions.ts"
import * as Storage from "../../bidi-protocol/Storage.ts"
import type * as UserContext from "../../UserContext.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import { bytesOf } from "./mapping.ts"
import { type ContextEntry, contextOf, type State } from "./state.ts"

/**
 * A user context's cookies, or one top-level site's partition. Without `sourceOrigin`, Firefox lists every
 * partition's cookies and deletes from all of them; with it, it sets a cookie in that site's partition.
 */
const partition = (context: ContextEntry, topLevelSite?: string): Storage.PartitionDescriptor => ({
  type: "storageKey",
  userContext: context.bidi,
  ...(topLevelSite === undefined ? {} : { sourceOrigin: topLevelSite })
})

/**
 * Whether a cookie's domain may be in the site of a host. Firefox lists with a partition the site's own unpartitioned
 * cookies, those of any of its hosts, and says of no cookie which it is. With no list of public suffixes here, two
 * hosts that share their last two labels count as one site, so a cookie that may be the site's own is never taken for
 * a partitioned one.
 */
export const maySiteOf = (domain: string, host: string) => {
  const last = (name: string) =>
    /^\d+\.\d+\.\d+\.\d+$/.test(name) || name.startsWith("[") ? name : name.split(".").slice(-2).join(".")
  return last(domain.replace(/^\./, "").toLowerCase()) === last(host.toLowerCase())
}

const noCrossSiteAncestor = Kit.unsupported(
  "cookies.partitioned.crossSiteAncestor",
  "Firefox's partitions are named by their top-level site alone, with no cross-site ancestor"
)

export const cookies = Effect.fnUntraced(function*(state: State, id: UserContext.Id, within?: string) {
  const context = yield* contextOf(state, id)
  const { cookies } = yield* Kit.protocol(
    state.send(Storage.getCookies({ partition: partition(context, within) }))
  )
  // A cookie in a partition's list that can't be the site's own is in the partition
  const host = within === undefined ? undefined : new URL(within).hostname
  return yield* Effect.forEach(
    cookies,
    (cookie) =>
      Effect.map(bytesOf(Redacted.value(cookie.value), "storage.getCookies"), (value): Adapter.Cookie => ({
        name: cookie.name,
        value: Redacted.make(new TextDecoder().decode(value)),
        domain: cookie.domain,
        path: cookie.path,
        expires: cookie.expiry === undefined ? Option.none() : Option.some(cookie.expiry),
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: cookie.sameSite === "strict"
          ? Option.some("Strict" as const)
          : cookie.sameSite === "lax"
          ? Option.some("Lax" as const)
          : cookie.sameSite === "none"
          ? Option.some("None" as const)
          : Option.none(),
        partitionKey: within === undefined || host === undefined || maySiteOf(cookie.domain, host)
          ? Option.none()
          : Option.some({ topLevelSite: within, crossSiteAncestor: Option.none() }),
        priority: Option.none()
      }))
  )
})

export const setCookies = Effect.fnUntraced(
  function*(state: State, id: UserContext.Id, list: ReadonlyArray<Adapter.Cookie>) {
    const context = yield* contextOf(state, id)
    if (
      list.some((cookie) =>
        Option.isSome(cookie.partitionKey) && Option.getOrElse(cookie.partitionKey.value.crossSiteAncestor, () => false)
      )
    ) {
      return yield* Effect.fail(noCrossSiteAncestor)
    }
    yield* Kit.protocol(Effect.forEach(list, (cookie) =>
      state.send(Storage.setCookie({
        cookie: {
          name: cookie.name,
          value: Redacted.make({ type: "string", value: Redacted.value(cookie.value) }),
          domain: cookie.domain,
          path: cookie.path,
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          ...(Option.isSome(cookie.sameSite) ? { sameSite: sameSite[cookie.sameSite.value] } : {}),
          ...(Option.isSome(cookie.expires) ? { expiry: Math.round(cookie.expires.value) } : {})
        },
        partition: partition(
          context,
          Option.isSome(cookie.partitionKey) ? cookie.partitionKey.value.topLevelSite : undefined
        )
      })), { discard: true }))
  }
)

const sameSite = { Strict: "strict", Lax: "lax", None: "none" } as const

/**
 * Deletes each cookie by its name, domain, and path: in its partition where it has one, and otherwise in every
 * partition, since a cookie Firefox lists without a partition may be in any of them.
 */
export const deleteCookies = Effect.fnUntraced(
  function*(state: State, id: UserContext.Id, list: ReadonlyArray<Adapter.Cookie>) {
    const context = yield* contextOf(state, id)
    yield* Kit.protocol(Effect.forEach(list, (cookie) =>
      state.send(Storage.deleteCookies({
        filter: { name: cookie.name, domain: cookie.domain, path: cookie.path },
        partition: partition(
          context,
          Option.isSome(cookie.partitionKey) ? cookie.partitionKey.value.topLevelSite : undefined
        )
      })), { discard: true }))
  }
)

export const clearCookies = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  yield* Kit.protocol(state.send(Storage.deleteCookies({ partition: partition(context) })))
})

const setPermission = (
  state: State,
  context: ContextEntry,
  origin: string,
  name: string,
  setting: "granted" | "denied" | "prompt"
) =>
  state.send(Permissions.setPermission({
    descriptor: { name },
    state: setting,
    origin,
    ...(context.bidi === "default" ? {} : { userContext: context.bidi })
  }))

export const grantPermissions = Effect.fnUntraced(function*(
  state: State,
  id: UserContext.Id,
  origin: Option.Option<string>,
  permissions: ReadonlyArray<string>,
  setting: "granted" | "denied"
) {
  const context = yield* contextOf(state, id)
  if (Option.isNone(origin)) {
    return yield* Effect.fail(
      Kit.unsupported("permissions.anyOrigin", "WebDriver BiDi grants a permission to one origin")
    )
  }
  for (const name of permissions) {
    yield* Kit.protocol(setPermission(state, context, origin.value, name, setting))
    const set = state.granted.get(id) ?? new Set()
    set.add(JSON.stringify([origin.value, name]))
    state.granted.set(id, set)
  }
})

export const resetPermissions = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const context = yield* contextOf(state, id)
  for (const entry of state.granted.get(id) ?? []) {
    const [origin, name] = JSON.parse(entry) as [string, string]
    yield* Kit.protocol(setPermission(state, context, origin, name, "prompt"))
  }
  state.granted.delete(id)
})
