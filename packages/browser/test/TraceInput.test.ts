/** The input phase keeps its target lookup within the capture's own budget. */
import { assert, it } from "@effect/vitest"
import { Browser, Deadline, Target } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as BrowserClock from "../src/internal/browserClock.ts"
import * as Engine from "../src/internal/engine.ts"
import * as Fake from "../src/internal/fake.ts"
import type { LocatorImpl } from "../src/internal/locator.ts"
import * as Operation from "../src/internal/operation.ts"
import * as Recorders from "../src/internal/recorders.ts"
import * as Trace from "../src/internal/trace.ts"

it.effect("bounds target resolution at the input phase independently of the action deadline", () => {
  let lookups = 0
  let slowLookupFinished = false
  const layer = BrowserImpl.layer((sink) =>
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
      ...adapter,
      realm: () => Effect.succeed(Target.RealmId.make("trace-realm")),
      evaluate: Effect.fnUntraced(function*(_realm, call) {
        if (call.functionDeclaration === Engine.install) {
          return { _tag: "Value", value: { type: "string", value: "installed" } } as const
        }
        if (call.functionDeclaration === Engine.element) {
          if (++lookups === 2) {
            yield* BrowserClock.sleep(1500)
            slowLookupFinished = true
          }
          return { _tag: "Value", value: { type: "string", value: JSON.stringify({ _tag: "NoMatch" }) } } as const
        }
        // Failed DOM captures are omitted; this case isolates the target lookup preceding one.
        return {
          _tag: "Exception",
          text: "capture unavailable",
          exception: { type: "undefined" },
          stack: Option.none()
        } as const
      })
    })))
  )
  return Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const owner = (page.locator("button") as LocatorImpl).owner
    yield* Trace.start(owner.runtime, { _tag: "Page", entry: owner.page }, {
      screenshots: "off",
      screencast: "off",
      domSnapshots: true,
      responseBodyLimit: undefined,
      scriptBodies: false
    }, yield* Effect.scope)
    yield* Effect.gen(function*() {
      const record = yield* Operation.record
      yield* Operation.applyingInput
      yield* Operation.answered(record, Effect.void)
    }).pipe(
      Operation.named("Locator.click", { attributes: { "browser.page.id": owner.page.id } }),
      Effect.provideService(
        Recorders.CurrentSubject,
        Option.some({ steps: (page.locator("button") as LocatorImpl).steps, secret: false })
      ),
      Deadline.within("100 millis"),
      Effect.exit
    )
    assert.isAtLeast(lookups, 2)
    assert.isFalse(slowLookupFinished, "the input target lookup exceeded its one-second capture budget")
  }).pipe(Effect.scoped, Effect.provide(layer))
})
