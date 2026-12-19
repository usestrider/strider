/** Cookies on stock WebKit. The UI-process inspector writes to the store, and each open page lists what it sees. */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Protocol from "../../protocol/Protocol.ts"
import type * as Target from "../../Target.ts"
import type * as UserContext from "../../UserContext.ts"
import * as Automation from "../../webkit-automation-protocol/Automation.ts"
import * as Page from "../../webkit-stock-protocol/Page.ts"
import * as Storage from "../../webkit-stock-protocol/Storage.ts"
import type * as Adapter from "../adapter.ts"
import * as Kit from "../adapterKit.ts"
import { automationOf, pageHandleOf, processOfContext } from "./automation.ts"
import { answered, contextOf, type PageEntry, type State, type TargetEntry } from "./state.ts"

// ── Through pages ─────────────────────────────────────────────────────────────────────────────────────────

/** The cookies each page's document can see, from each page's target, once each. */
const cookiesOf = Effect.fnUntraced(function*(pages: ReadonlyArray<PageEntry>) {
  const seen = new Map<string, Adapter.Cookie>()
  for (const page of pages) {
    if (page.target === undefined || page.ended) continue
    const reply = yield* answered(Page.getCookies().pipe(Protocol.on(page.target.session)))
    if (reply._tag === "None") continue
    for (const cookie of reply.value.cookies) {
      seen.set(`${cookie.name}|${cookie.domain}|${cookie.path}`, {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        expires: cookie.session || cookie.expires < 0 ? Option.none() : Option.some(cookie.expires / 1000),
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        sameSite: Option.some(cookie.sameSite as "Strict" | "Lax" | "None"),
        partitionKey: cookie.partitionKey === undefined || cookie.partitionKey === ""
          ? Option.none()
          : Option.some({ topLevelSite: cookie.partitionKey, crossSiteAncestor: Option.none() }),
        priority: Option.none()
      })
    }
  }
  return [...seen.values()]
})

/** Clears the listed cookies through a page's target, each by a URL it's sent to. */
const clearListedThrough = (target: TargetEntry, cookies: ReadonlyArray<Adapter.Cookie>) =>
  Effect.forEach(cookies, (cookie) => {
    const host = cookie.domain.startsWith(".") ? cookie.domain.slice(1) : cookie.domain
    return Kit.protocol(
      Page.deleteCookie({
        cookieName: cookie.name,
        url: `${cookie.secure ? "https" : "http"}://${host}${cookie.path}`
      }).pipe(Protocol.on(target.session))
    )
  }, { discard: true })

// ── Attached ──────────────────────────────────────────────────────────────────────────────────────────────

const anyPage = (state: State) =>
  Effect.suspend(() => {
    const page = [...state.pages.values()].find((each) => each.target !== undefined && !each.ended)
    return page === undefined
      ? Effect.fail(Kit.unsupported("cookies", "stock WebKit needs an open page to change cookies when attached"))
      : Effect.succeed(page)
  })

export const cookiesAttached = (state: State, _id: UserContext.Id) => cookiesOf([...state.pages.values()])

export const inspectorAttached = (state: State) => Effect.map(anyPage(state), (page) => page.session)

export const clearCookiesAttached = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const page = yield* anyPage(state)
  yield* clearListedThrough(page.target!, yield* cookiesAttached(state, id))
})

// ── Launched ──────────────────────────────────────────────────────────────────────────────────────────────

/** A context's pages: each context is a browser of its own. */
const pagesIn = (state: State, id: UserContext.Id) =>
  [...state.pages.values()].filter((page) => page.context.id === id && page.target !== undefined && !page.ended)

export const cookiesLaunched = (state: State, id: UserContext.Id) => cookiesOf(pagesIn(state, id))

export const inspectorLaunched = Effect.fnUntraced(function*(state: State, id: UserContext.Id) {
  const process = yield* processOfContext(state, yield* contextOf(state, id))
  return process.anchorInspector
})

/** What the list shows, removed through a page: a context with none open lists none (QUIRKS.md, Q225). */
export const clearCookiesLaunched = Effect.fnUntraced(
  function*(state: State, id: UserContext.Id, options?: { readonly page: Target.NavigableId }) {
    const page = pagesIn(state, id)[0]
    if (page === undefined) return
    if (options !== undefined) {
      const seed = state.pages.get(options.page)
      if (seed === undefined || seed.context.id !== id) {
        return yield* Effect.fail(Kit.unsupported("cookies.clear", "A page of this context is required"))
      }
      const process = yield* processOfContext(state, seed.context)
      const handle = yield* pageHandleOf(state, seed)
      yield* automationOf(process, Automation.deleteAllCookies({ browsingContextHandle: handle }))
      // Read through Automation after the deletion command, rather than returning while its IPC is queued.
      yield* automationOf(process, Automation.getAllCookies({ browsingContextHandle: handle }))
      return
    }
    yield* clearListedThrough(page.target!, yield* cookiesLaunched(state, id))
  }
)

// ── Exact writes and deletes ──────────────────────────────────────────────────────────────────────────────

type Inspector = Effect.Effect<Protocol.ProtocolSession, Adapter.AdapterError>

/** A blank name is invalid for Storage.setCookie and is a wildcard in Storage.deleteCookies. */
const requireNames = (list: ReadonlyArray<Adapter.Cookie>) =>
  list.some((cookie) => cookie.name === "")
    ? Effect.fail(
      Kit.unsupported("cookies.nameless", "stock WebKit can't set or exactly remove a cookie with an empty name")
    )
    : Effect.void

export const setCookies = Effect.fnUntraced(function*(inspector: Inspector, list: ReadonlyArray<Adapter.Cookie>) {
  yield* requireNames(list)
  if (list.length === 0) return
  const session = yield* inspector
  for (const cookie of list) {
    const expires = Option.getOrUndefined(cookie.expires)
    yield* Kit.protocol(
      Storage.setCookie({
        cookie: {
          name: cookie.name,
          value: cookie.value,
          domain: cookie.domain,
          path: cookie.path,
          // The inspector uses milliseconds and treats nonpositive expiries as session cookies.
          expires: expires === undefined ? 0 : Math.max(1000, expires * 1000),
          session: expires === undefined,
          httpOnly: cookie.httpOnly,
          secure: cookie.secure,
          sameSite: Option.getOrElse(cookie.sameSite, () => "Lax")
        }
      }).pipe(Protocol.on(session))
    )
  }
})

export const deleteCookies = Effect.fnUntraced(function*(inspector: Inspector, list: ReadonlyArray<Adapter.Cookie>) {
  yield* requireNames(list)
  if (list.length === 0) return
  const session = yield* inspector
  for (const { domain, name, path } of list) {
    yield* Kit.protocol(Storage.deleteCookies({ filter: { name, domain, path } }).pipe(Protocol.on(session)))
  }
})
