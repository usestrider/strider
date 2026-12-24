/** A page over a fake adapter whose request channel a test publishes to, for request body subscriptions. */
import { NetworkRequest, type Page, type Target, type Url } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Option from "effect/Option"
import type * as Access from "../../src/internal/access.ts"
import type * as Adapter from "../../src/internal/adapter.ts"
import * as Events from "../../src/internal/events.ts"
import * as Handles from "../../src/internal/handles.ts"
import type * as Model from "../../src/internal/model.ts"
import type * as Runtime from "../../src/internal/runtime.ts"

export const sent = (headers: Record<string, string> = {}) =>
  new NetworkRequest.NetworkRequest({
    hop: "request.0" as NetworkRequest.HopId,
    method: "POST",
    url: "https://example.test/send" as Url.Url,
    headerFields: [],
    headers: Headers.fromInput(headers),
    resourceType: "fetch",
    cause: Option.none(),
    initiator: { _tag: "Unattributed" },
    wallTime: 0,
    at: 0 as NetworkRequest.NetworkRequest["at"]
  })

export const setup = (body: unknown, grant: Option.Option<Access.Grant> = Option.none()) => {
  const channel = Events.make<NetworkRequest.NetworkRequest>({ _tag: "Browser" }, () => 10)
  const declarations: Array<Adapter.Declaration> = []
  let reads = 0
  let released = 0
  const page = {} as Page.ReadonlyPage
  const adapter = {
    declare: Effect.fnUntraced(function*(_scope: Adapter.DeclarationScope, declaration: Adapter.Declaration) {
      declarations.push(declaration)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          released++
        })
      )
      return "registration" as Adapter.RegistrationId
    }),
    captureRequestBody: () =>
      Effect.suspend(() => {
        reads++
        return Effect.isEffect(body) ? body : Effect.succeed(body)
      })
  }
  Handles.registerPage(page, {
    grant,
    entry: {
      id: "page" as Target.NavigableId,
      events: { request: channel },
      contextEntry: { state: { getUnsafe: () => ({ settings: { baseURL: undefined } }) } }
    } as unknown as Model.PageEntry,
    runtime: { backend: "test", model: { adapter } } as unknown as Runtime.Runtime
  })
  return { page, channel, declarations, reads: () => reads, released: () => released }
}

export const bytes = (text: string) => ({ _tag: "Bytes", bytes: new TextEncoder().encode(text) })
