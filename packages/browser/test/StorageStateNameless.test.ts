/** A saved state with a cookie of an empty name, where the backend can't set one: refused before anything changes. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, CookieJar, StorageState } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Fake from "../src/internal/fake.ts"

/** The fake, with `cookies.nameless` unsupported, counting the cookies it's asked to set. */
const fake = (set: Array<string>) =>
  Layer.unwrap(Clock.clockWith((clock) =>
    Effect.succeed(
      BrowserImpl.layer((sink) =>
        Effect.map(
          Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({
              entries: [...Fake.capabilities, {
                name: "cookies.nameless",
                status: "unsupported",
                evidence: "this test",
                limitations: ["no empty names here"]
              }]
            })
          })(sink),
          (connection) => ({
            ...connection,
            setCookies: (context, list) => {
              set.push(...list.map((cookie) => cookie.name))
              return connection.setCookies(context, list)
            }
          })
        )
      ).pipe(Layer.provide(Layer.succeed(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))))
    )
  ))

const cookie = (name: string) =>
  new CookieJar.Cookie({
    name: CookieJar.Name.make(name),
    value: Redacted.make("unnamed"),
    domain: CookieJar.Domain.make("example.test"),
    path: "/",
    expires: Option.none(),
    httpOnly: false,
    secure: false,
    sameSite: Option.none(),
    partitionKey: { _tag: "Unpartitioned" },
    priority: Option.none()
  })

const state = new StorageState.StorageState({ cookies: [cookie("named"), cookie("")], origins: [] })

describe("A storage state with a nameless cookie where cookies.nameless is unsupported", () => {
  it.effect("fails newContext as Unsupported, setting no cookie", () => {
    const set: Array<string> = []
    return Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flip(Browser.newContext({ storageState: state }))
      if (error._tag !== "UserContextError") return yield* Effect.die(error)
      assert.strictEqual(error.reason._tag, "Unsupported")
      assert.deepStrictEqual(set, [])
    })).pipe(Effect.provide(fake(set)))
  })

  it.effect("fails setStorageState as Unsupported, setting no cookie", () => {
    const set: Array<string> = []
    return Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext({ storageStateTracking: true })
      const error = yield* Effect.flip(context.setStorageState(state))
      if (error._tag !== "UserContextError") return yield* Effect.die(error)
      assert.strictEqual(error.reason._tag, "Unsupported")
      assert.deepStrictEqual(set, [])
    })).pipe(Effect.provide(fake(set)))
  })
})
