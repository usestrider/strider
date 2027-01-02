/** Creation-time device scales, including declarations inherited from the browser. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, layer } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import { WebKit } from "@usestrider/browser/webkit"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Adapter from "../../../src/internal/adapter.ts"
import * as BrowserImpl from "../../../src/internal/browser.ts"
import * as WebKitAdapter from "../../../src/internal/webkitAdapter.ts"
import * as WebKitAutomation from "../../../src/internal/webkitAutomation.ts"
import { json, makeRecorder } from "../adapter/harness.ts"
import { webkitgtk } from "../browsers.ts"
import { socketConnector } from "../sockets.ts"
import { useXvfb } from "../stockWebKit.ts"

const viewport = { width: 375, height: 300, deviceScaleFactor: 2 }
const timeout = 60_000

layer(NodeServices.layer, { excludeTestServices: true, timeout })((it) => {
  it.effect(
    "launches the default context at its declared device scale factor",
    () =>
      Effect.scoped(Effect.gen(function*() {
        yield* useXvfb()
        yield* Effect.gen(function*() {
          const browser = yield* Browser.Browser
          const page = yield* (yield* browser.defaultContext.control).newPage
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(() => [innerWidth, devicePixelRatio]),
            [375, 2]
          )
        }).pipe(Effect.provide(
          WebKit.layer({
            executablePath: webkitgtk.executable,
            defaultContext: { emulation: { viewport } }
          }).pipe(Layer.provide(socketConnector))
        ))
      })),
    timeout
  )

  it.effect(
    "applies an explicit device scale factor of 1 over the launch environment",
    () =>
      Effect.scoped(Effect.gen(function*() {
        yield* useXvfb()
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage({
            emulation: { viewport: { ...viewport, deviceScaleFactor: 1 } }
          })
          assert.strictEqual(yield* page.evaluateInMainWorld(() => devicePixelRatio), 1)
        }).pipe(Effect.provide(
          WebKit.layer({
            executablePath: webkitgtk.executable,
            env: { ...process.env, GDK_SCALE: "2" }
          }).pipe(Layer.provide(socketConnector))
        ))
      })),
    timeout
  )

  it.effect(
    "preserves a context device scale factor under a broader viewport declaration",
    () =>
      Effect.scoped(Effect.gen(function*() {
        yield* useXvfb()
        let adapter!: Adapter.AdapterConnection
        const backend = BrowserImpl.layer((sink) =>
          Effect.gen(function*() {
            const group = yield* WebKitAutomation.start({ executablePath: webkitgtk.executable })
            adapter = yield* WebKitAdapter.connect(group.transport, { sink, ownership: "launched", automation: group })
            return adapter
          })
        ).pipe(Layer.provide(socketConnector))
        yield* Effect.gen(function*() {
          const context = yield* Browser.newContext({ emulation: { viewport } })
          const page = yield* context.newPage
          yield* adapter.declare(
            { _tag: "Browser" },
            { _tag: "Override", override: { _tag: "Viewport", ...viewport, deviceScaleFactor: 1, mobile: false } }
          )
          assert.deepStrictEqual(
            yield* page.evaluateInMainWorld(() => [innerWidth, devicePixelRatio]),
            [375, 2]
          )
        }).pipe(Effect.provide(backend))
      })),
    timeout
  )

  it.effect(
    "refuses an omitted viewport scale conflicting with Browser scale before launch",
    () =>
      Effect.scoped(Effect.gen(function*() {
        yield* useXvfb()
        let launches = 0
        const backend = BrowserImpl.layer((sink) =>
          Effect.gen(function*() {
            const group = yield* WebKitAutomation.start(
              { executablePath: webkitgtk.executable },
              { deviceScaleFactor: 2 }
            )
            const adapter = yield* WebKitAdapter.connect(group.transport, {
              sink,
              ownership: "launched",
              automation: {
                ...group,
                launch: (options) =>
                  Effect.suspend(() => {
                    launches++
                    return group.launch(options)
                  })
              }
            })
            yield* adapter.declare(
              { _tag: "Browser" },
              { _tag: "Override", override: { _tag: "Viewport", ...viewport, mobile: false } }
            )
            return adapter
          })
        ).pipe(Layer.provide(socketConnector))
        yield* Effect.gen(function*() {
          // A viewport without deviceScaleFactor declares the documented default of 1.
          // It must receive the same pre-launch refusal as an explicit 1 under Browser scale 2.
          const error = yield* Browser.newContext({
            emulation: { viewport: { width: 375, height: 300 } }
          }).pipe(Effect.flip)
          assert.strictEqual(error._tag, "UserContextError")
          if (error._tag === "UserContextError") {
            assert.strictEqual(error.reason._tag, "Unsupported")
            if (error.reason._tag === "Unsupported") {
              assert.strictEqual(error.reason.capability, "emulation.viewport.deviceScaleFactor")
            }
          }
          assert.strictEqual(launches, 0, "refused before launching a context process")
        }).pipe(Effect.provide(backend))
      })),
    timeout
  )

  it.effect(
    "refuses an inherited fractional device scale factor before launch",
    () =>
      Effect.scoped(Effect.gen(function*() {
        yield* useXvfb()
        let launches = 0
        const backend = BrowserImpl.layer((sink) =>
          Effect.gen(function*() {
            const group = yield* WebKitAutomation.start({ executablePath: webkitgtk.executable })
            const adapter = yield* WebKitAdapter.connect(group.transport, {
              sink,
              ownership: "launched",
              automation: {
                ...group,
                launch: (options) =>
                  Effect.suspend(() => {
                    launches++
                    return group.launch(options)
                  })
              }
            })
            // The default context keeps its own viewport; only future contexts inherit the broader one.
            yield* adapter.declare(
              { _tag: "UserContext", context: adapter.defaultContext },
              { _tag: "Override", override: { _tag: "Viewport", ...viewport, deviceScaleFactor: 1, mobile: false } }
            )
            const declaration = yield* Effect.exit(
              adapter.declare(
                { _tag: "Browser" },
                { _tag: "Override", override: { _tag: "Viewport", ...viewport, deviceScaleFactor: 1.5, mobile: false } }
              )
            )
            if (Exit.isFailure(declaration)) {
              const error = Option.getOrUndefined(Exit.findErrorOption(declaration))
              assert.strictEqual(error?.reason._tag, "Unsupported")
              if (error?.reason._tag === "Unsupported") {
                assert.strictEqual(error.reason.capability, "emulation.viewport.deviceScaleFactor")
              }
              return adapter
            }
            const created = yield* Effect.exit(
              adapter.createUserContext({ proxy: Option.none(), acceptInsecureCerts: false })
            )
            if (Exit.isSuccess(created)) {
              yield* adapter.removeUserContext(created.value)
            }
            assert.isTrue(Exit.isFailure(created), "an inherited fractional scale must be refused")
            const error = Option.getOrUndefined(
              Exit.findErrorOption(created).pipe(Option.filter((error) => error instanceof Adapter.AdapterError))
            )
            assert.strictEqual(error?.reason._tag, "Unsupported")
            if (error?.reason._tag === "Unsupported") {
              assert.strictEqual(error.reason.capability, "emulation.viewport.deviceScaleFactor")
            }
            assert.strictEqual(launches, 0, "refused before launching a context process")
            return adapter
          })
        ).pipe(Layer.provide(socketConnector))
        yield* Browser.Browser.pipe(Effect.provide(backend))
      })),
    timeout
  )

  for (const browserScale of [1, 2]) {
    it.effect(
      `honors Browser-scope device scale factor ${browserScale} when creating a context`,
      () =>
        Effect.scoped(Effect.gen(function*() {
          yield* useXvfb()
          let adapter!: Adapter.AdapterConnection
          let launches = 0
          const facts = makeRecorder()
          const backend = BrowserImpl.layer((sink) =>
            Effect.gen(function*() {
              const group = yield* WebKitAutomation.start(
                { executablePath: webkitgtk.executable },
                { deviceScaleFactor: browserScale }
              )
              adapter = yield* WebKitAdapter.connect(group.transport, {
                sink: (fact) => Effect.andThen(facts.sink(fact), sink(fact)),
                ownership: "launched",
                automation: {
                  ...group,
                  launch: (options) =>
                    Effect.suspend(() => {
                      launches++
                      return group.launch(options)
                    })
                }
              })
              yield* adapter.declare(
                { _tag: "Browser" },
                {
                  _tag: "Override",
                  override: { _tag: "Viewport", ...viewport, deviceScaleFactor: browserScale, mobile: false }
                }
              )
              return adapter
            })
          ).pipe(Layer.provide(socketConnector))
          yield* Effect.gen(function*() {
            // Browser scope is an adapter declaration; the public API has only context and page emulation.
            // No context viewport overrides it here, so the browser's scale is the effective one.
            const created = yield* Effect.exit(adapter.createUserContext({
              proxy: Option.none(),
              acceptInsecureCerts: false,
              ...(browserScale === 1 ? { deviceScaleFactor: 2 } : {})
            }))
            if (Exit.isFailure(created)) {
              assert.strictEqual(launches, 0, "refused before launching a context process")
              const error = Option.getOrUndefined(
                Exit.findErrorOption(created).pipe(Option.filter((error) => error instanceof Adapter.AdapterError))
              )
              assert.strictEqual(error?.reason._tag, "Unsupported")
              if (error?.reason._tag === "Unsupported") {
                assert.strictEqual(error.reason.capability, "emulation.viewport.deviceScaleFactor")
              }
              return
            }
            yield* Effect.addFinalizer(() => adapter.removeUserContext(created.value).pipe(Effect.orDie))
            const page = yield* adapter.createPage(created.value)
            const realm = yield* facts.when(
              "RealmAdded",
              (fact) => fact.kind._tag === "Window" && fact.kind.navigable === page && fact.kind.world._tag === "Main"
            )
            const result = yield* adapter.evaluate(realm.realm, {
              functionDeclaration: "() => [innerWidth, devicePixelRatio]",
              arguments: [],
              awaitPromise: true,
              result: "value",
              userActivation: false
            })
            assert.strictEqual(result._tag, "Value")
            if (result._tag === "Value") {
              assert.deepStrictEqual(json(result.value), [375, browserScale])
            }
          }).pipe(Effect.provide(backend))
        })),
      timeout
    )
  }
})
