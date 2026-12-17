/** A saved state with a SameSite=None cookie that isn't Secure, which browsers refuse: refused before anything changes. */
import { assert, describe, it } from "@effect/vitest"
import { Browser, CookieJar, StorageState } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"

const cookie = (name: string, secure: boolean) =>
  new CookieJar.Cookie({
    name: CookieJar.Name.make(name),
    value: Redacted.make("1"),
    domain: CookieJar.Domain.make("example.test"),
    path: "/",
    expires: Option.none(),
    httpOnly: false,
    secure,
    sameSite: Option.some("none"),
    partitionKey: { _tag: "Unpartitioned" },
    priority: Option.none()
  })

const state = new StorageState.StorageState({ cookies: [cookie("secure", true), cookie("cross", false)], origins: [] })

describe("A storage state with a SameSite=None cookie that isn't Secure", () => {
  it.effect("fails newContext as InvalidInput, naming the cookie", () =>
    Effect.scoped(Effect.gen(function*() {
      const error = yield* Effect.flip(Browser.newContext({ storageState: state }))
      if (error._tag !== "UserContextError") return yield* Effect.die(error)
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.include(String(error.reason.hint), "cross at example.test/")
    })).pipe(Effect.provide(Browser.layerTest(""))))

  it.effect("fails setStorageState as InvalidInput, leaving the context's cookies", () =>
    Effect.scoped(Effect.gen(function*() {
      const context = yield* Browser.newContext({ storageStateTracking: true })
      yield* context.cookies.set({ name: "kept", value: "1", scope: { url: "https://example.test/" } })
      const error = yield* Effect.flip(context.setStorageState(state))
      if (error._tag !== "UserContextError") return yield* Effect.die(error)
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.deepStrictEqual((yield* context.cookies.list).map((each) => each.name), ["kept"])
    })).pipe(Effect.provide(Browser.layerTest(""))))
})
