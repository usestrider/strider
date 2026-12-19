import { assert, describe, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import { fromAdapter, toAdapter } from "../src/internal/storage.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import * as Storage from "../src/internal/webkitAdapter/storage.ts"
import type * as Protocol from "../src/protocol/Protocol.ts"
import type * as Page from "../src/webkit-stock-protocol/Page.ts"

const expiresMs = 2_145_916_800_125
const expiresSeconds = 2_145_916_800.125
const fields = {
  name: "cookie",
  value: Redacted.make("value"),
  domain: "example.com",
  path: "/",
  httpOnly: false,
  secure: false
}

const fixture = (cookies: ReadonlyArray<Page.Cookie> = []) => {
  const commands: Array<{ readonly method: string; readonly params: unknown }> = []
  const session: Pick<Protocol.ProtocolSession, "send"> = {
    send: <M extends string, P, A>(command: Protocol.Command<M, P, A>) =>
      Effect.sync(() => {
        commands.push({ method: command.method, params: command.params })
        switch (command.method) {
          case "Page.getCookies":
            return { cookies } as A
          case "Storage.setCookie":
            return {} as A
          default:
            throw new Error(`Unexpected WebKit command ${command.method}`)
        }
      })
  }
  const ids = Kit.makeIds()
  const context = { id: ids.userContext(), browserContextId: "default" }
  const page = { id: ids.navigable(), context, ended: false, session, target: { session } }
  const state = {
    ids,
    contexts: new Map([[context.id, context]]),
    pages: new Map([[page.id, page]]),
    automation: { process: () => ({ anchorInspector: session }) }
  } as unknown as State.State
  return { state, id: context.id, commands }
}

const persistent: Adapter.Cookie = {
  ...fields,
  expires: Option.some(expiresSeconds),
  sameSite: Option.some("Lax"),
  partitionKey: Option.none(),
  priority: Option.none()
}
const session: Adapter.Cookie = { ...persistent, name: "session", expires: Option.none() }
const expired: Adapter.Cookie = { ...persistent, name: "expired", expires: Option.some(0) }

describe("stock WebKit cookie expiry", () => {
  for (
    const [mode, list, inspector] of [
      ["attached", Storage.cookiesAttached, Storage.inspectorAttached],
      ["launched", Storage.cookiesLaunched, Storage.inspectorLaunched]
    ] as const
  ) {
    it.effect(`reads inspector expiry in ${mode} WebKit`, () =>
      Effect.gen(function*() {
        const { commands, id, state } = fixture([
          { ...fields, sameSite: "Lax", expires: expiresMs, session: false },
          { ...fields, sameSite: "Lax", name: "session-zero", expires: 0, session: true },
          { ...fields, sameSite: "Lax", name: "session-negative", expires: -1, session: true },
          { ...fields, sameSite: "Lax", name: "negative-sentinel", expires: -1, session: false }
        ])
        const cookies = yield* list(state, id)
        assert.deepStrictEqual(commands.map(({ method }) => method), ["Page.getCookies"])
        assert.deepStrictEqual(cookies.map(({ name, expires }) => [name, expires]), [
          ["cookie", Option.some(expiresSeconds)],
          ["session-zero", Option.none()],
          ["session-negative", Option.none()],
          ["negative-sentinel", Option.none()]
        ])
        const listed = fromAdapter(cookies[0]!)
        assert.deepStrictEqual(listed.expires, Option.some(DateTime.makeUnsafe(expiresMs)))
        assert.deepStrictEqual(toAdapter(listed).expires, Option.some(expiresSeconds))
      }))

    it.effect(`sends expiry in milliseconds to Storage.setCookie in ${mode} WebKit`, () =>
      Effect.gen(function*() {
        const { commands, id, state } = fixture()
        yield* Storage.setCookies(inspector(state, id), [persistent, session, expired])
        assert.deepStrictEqual(commands, [
          {
            method: "Storage.setCookie",
            params: { cookie: { ...fields, sameSite: "Lax", expires: expiresMs, session: false } }
          },
          {
            method: "Storage.setCookie",
            params: { cookie: { ...fields, sameSite: "Lax", name: "session", expires: 0, session: true } }
          },
          {
            method: "Storage.setCookie",
            params: { cookie: { ...fields, sameSite: "Lax", name: "expired", expires: 1000, session: false } }
          }
        ])
      }))
  }
})
