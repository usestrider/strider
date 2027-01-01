import { Browser } from "@usestrider/browser"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import type * as Adapter from "../../src/internal/adapter.ts"
import * as BrowserImpl from "../../src/internal/browser.ts"
import * as BrowserClock from "../../src/internal/browserClock.ts"
import * as Fake from "../../src/internal/fake.ts"

export const harness = Effect.fnUntraced(
  function*(
    test: (
      bridge: () => Adapter.HostBridge,
      emit: Adapter.Sink
    ) => Effect.Effect<void, unknown, Browser.Browser | Scope.Scope>,
    evaluate?: Adapter.AdapterConnection["evaluate"],
    options?: {
      readonly capture?: boolean
      readonly onUnregister?: Effect.Effect<void>
      /** Runs before a declaration is answered. */
      readonly onDeclare?: (declaration: Adapter.Declaration) => Effect.Effect<void>
      readonly releaseHandles?: Adapter.AdapterConnection["releaseHandles"]
      readonly realm?: Adapter.AdapterConnection["realm"]
      readonly settled?: Adapter.AdapterConnection["settled"]
    }
  ) {
    let bridge!: Adapter.HostBridge
    let emit!: Adapter.Sink
    const clock = yield* Clock.clockWith(Effect.succeed)
    const backend = BrowserImpl.layer((sink) => {
      emit = sink
      return Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })(sink).pipe(Effect.map((fake) => ({
        ...fake,
        ownership: "launched" as const,
        ...(evaluate === undefined ? {} : { evaluate }),
        ...(options?.realm === undefined ? {} : { realm: options.realm }),
        ...(options?.settled === undefined ? {} : { settled: options.settled }),
        ...(options?.releaseHandles === undefined ? {} : { releaseHandles: options.releaseHandles }),
        declare: (scope, declaration) =>
          fake.declare(scope, declaration).pipe(
            Effect.tap(() => options?.onDeclare?.(declaration) ?? Effect.void),
            Effect.tap(() => Effect.addFinalizer(() => options?.onUnregister ?? Effect.void)),
            Effect.tap(() =>
              Effect.sync(() => {
                if (declaration._tag === "InitScript" && declaration.hostBridge !== undefined) {
                  const current = declaration.hostBridge
                  bridge = {
                    ...current,
                    receive: (realm, ...args) => {
                      if (options?.capture !== false) {
                        Effect.runSync(current.captured(realm, "shim" as Adapter.HandleId))
                      }
                      return current.receive(realm, ...args)
                    }
                  }
                }
              })
            )
          )
      })))
    })
    yield* test(() => bridge, (fact) => emit(fact)).pipe(
      Effect.provide(backend),
      Effect.provideService(BrowserClock.CurrentClock, BrowserClock.fromClock(clock))
    )
  }
)
