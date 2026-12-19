/** Stock WebKit refuses unsupported media features and values when declared, before registering or sending commands. */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Browser from "../src/Browser.ts"
import * as Declaration from "../src/Declaration.ts"
import * as Diagnostics from "../src/Diagnostics.ts"
import type * as Adapter from "../src/internal/adapter.ts"
import * as Kit from "../src/internal/adapterKit.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Emulation from "../src/internal/emulation.ts"
import type * as Runtime from "../src/internal/runtime.ts"
import { attachedCapabilities, launchedCapabilities } from "../src/internal/webkitAdapter/capabilities.ts"
import { declare } from "../src/internal/webkitAdapter/declare.ts"
import type * as State from "../src/internal/webkitAdapter/state.ts"
import type * as Protocol from "../src/protocol/Protocol.ts"

const info = new Browser.Info({
  product: "MiniBrowser (stock WebKit)",
  version: "2.54.1",
  protocol: "webkit",
  revision: "webkitgtk-2.54.1"
})

const mediaDeclaration = (
  features: Readonly<Record<string, string>>,
  media: Option.Option<"screen" | "print"> = Option.none()
): Adapter.Declaration => ({
  _tag: "Override",
  override: { _tag: "Media", media, features }
})

const fixture = Effect.fnUntraced(function*(
  mode: "empty" | "unattached-page" | "attached-target"
) {
  const ids = Kit.makeIds()
  const context = { id: ids.userContext(), browserContextId: "context" } as State.ContextEntry
  const registry = Declarations.make()
  const pages = new Map<State.PageEntry["id"], State.PageEntry>()
  const sent: Array<string> = []

  if (mode !== "empty") {
    const page = { id: ids.navigable(), context, ended: false } as State.PageEntry
    if (mode === "attached-target") {
      const session = {
        send: (command: Protocol.Command<string, unknown, unknown>) =>
          Effect.sync(() => {
            sent.push(command.method)
            return {}
          })
      } as unknown as State.TargetEntry["session"]
      page.target = { page, session, ended: false } as State.TargetEntry
    }
    pages.set(page.id, page)
  }

  const state = {
    ids,
    registry,
    pages,
    capabilities: yield* SubscriptionRef.make(launchedCapabilities(info))
  } as unknown as State.State

  const scope: Adapter.DeclarationScope = { _tag: "UserContext", context: context.id }
  return { state, scope, sent }
})

describe("Stock WebKit media declarations", () => {
  for (const mode of ["empty", "unattached-page"] as const) {
    it.effect(`refuses unsupported media features and values at declaration time (${mode})`, () =>
      Effect.gen(function*() {
        for (
          const [features, capability] of [
            [{ "forced-colors": "active" }, "emulation.media.forcedColors"],
            [{ "forced-colors": "none" }, "emulation.media.forcedColors"],
            [{ "prefers-contrast": "less" }, "emulation.media.contrast"],
            [{ "prefers-contrast": "custom" }, "emulation.media.contrast"]
          ] as const
        ) {
          const { state, scope } = yield* fixture(mode)
          const exit = yield* declare(state, scope, mediaDeclaration(features)).pipe(Effect.scoped, Effect.exit)
          assert.isTrue(
            Exit.isFailure(exit),
            `expected Unsupported for ${JSON.stringify(features)} in ${mode} context`
          )
          if (Exit.isFailure(exit)) {
            const error = Option.getOrThrow(Exit.findErrorOption(exit))
            assert(error.reason._tag === "Unsupported")
            assert.strictEqual(error.reason.capability, capability)
          }
          assert.deepStrictEqual(state.registry.all(), [])
        }
      }))
  }

  it.effect("refuses unsupported media values before sending protocol commands to an attached target", () =>
    Effect.gen(function*() {
      const { state, scope, sent } = yield* fixture("attached-target")
      const exit = yield* Effect.scoped(Effect.gen(function*() {
        const result = yield* declare(
          state,
          scope,
          mediaDeclaration(
            { "prefers-color-scheme": "dark", "prefers-contrast": "less" },
            Option.some("print")
          )
        ).pipe(Effect.exit)
        // Neither wire commands nor a registry entry should survive a refused declaration.
        assert.deepStrictEqual([...sent], [])
        assert.deepStrictEqual(state.registry.all(), [])
        return result
      }))
      assert.isTrue(Exit.isFailure(exit))
      if (Exit.isFailure(exit)) {
        const error = Option.getOrThrow(Exit.findErrorOption(exit))
        assert(error.reason._tag === "Unsupported")
        assert.strictEqual(error.reason.capability, "emulation.media.contrast")
      }
    }))

  it.effect("preflights media before applying sibling declarations and checks the parent before its fields", () =>
    Effect.gen(function*() {
      const { scope, sent, state } = yield* fixture("attached-target")
      const runtime = {
        backend: info.product,
        model: { adapter: { info, capabilities: state.capabilities, declare: declare.bind(undefined, state) } }
      } as unknown as Runtime.Runtime
      const refusal = Effect.fnUntraced(function*(
        media: { forcedColors: "active" } | { contrast: "custom" },
        extraHTTPHeaders?: Readonly<Record<string, string>>
      ) {
        const fields = Emulation.fields({ extraHTTPHeaders, media })
        assert(Array.isArray(fields))
        const error = yield* Emulation.declare(
          { runtime, scope, operation: "UserContext.emulate" },
          fields,
          Diagnostics.OperationId.make("media")
        ).pipe(Effect.flip)
        assert(Declaration.isDeclarationError(error) && error.reason._tag === "Unsupported", String(error))
        assert.deepStrictEqual(sent, [])
        assert.deepStrictEqual(state.registry.all(), [])
        return error.reason.capability
      })

      const headers = { "x-example": "set" }
      assert.strictEqual(yield* refusal({ forcedColors: "active" }, headers), "emulation.media.forcedColors")
      assert.strictEqual(yield* refusal({ contrast: "custom" }, headers), "emulation.media.contrast")

      yield* SubscriptionRef.set(state.capabilities, attachedCapabilities(info))
      assert.strictEqual(yield* refusal({ forcedColors: "active" }), "emulation.media")
    }).pipe(Effect.scoped))
})
