/** Body capture on a page or context that has gone fails as `TargetGone`, not as a refusal of its own. */
import { assert, it } from "@effect/vitest"
import { Har, NetworkRequest, NetworkResponse, Target, Trace } from "@usestrider/browser"
import type { Page, UserContext } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Scope from "effect/Scope"
import * as Adapter from "../src/internal/adapter.ts"
import * as Handles from "../src/internal/handles.ts"
import type * as Model from "../src/internal/model.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const gone = [
  ["page", { _tag: "Page", id: "page" }, new Target.PageClosed({ by: "command" })],
  ["context", { _tag: "UserContext" }, new Target.UserContextRemoved({})]
] as const

/** A handle to a target that has gone, over an adapter that says so of anything declared on it. */
const handle = (kind: "page" | "context", target: { readonly _tag: any }, reason: Target.CloseReason) => {
  const adapter = {
    declare: () => Effect.fail(new Adapter.AdapterError({ reason: { _tag: "Gone", target, reason } }))
  }
  const runtime = { backend: "test", model: { adapter } } as unknown as Runtime.Runtime
  const context = { state: { getUnsafe: () => ({ settings: { baseURL: undefined } }) } }
  if (kind === "page") {
    const page = {} as Page.Page
    Handles.registerPage(page, {
      grant: Option.none(),
      entry: { id: "page", events: {}, contextEntry: context } as unknown as Model.PageEntry,
      runtime
    })
    return page
  }
  const userContext = {} as UserContext.UserContext
  Handles.registerContext(userContext, {
    grant: Option.none(),
    entry: { ...context, id: "context", events: {} } as unknown as Model.ContextEntry,
    runtime
  })
  return userContext
}

for (const [kind, target, reason] of gone) {
  it.effect(`keeps TargetGone when capturing bodies of a ${kind} that has gone`, () =>
    Effect.gen(function*() {
      const found = handle(kind, target, reason)
      const filter = {
        url: "**/data",
        body: (message: { readonly text: Effect.Effect<string, unknown> }) => message.text
      }
      const captures: ReadonlyArray<Effect.Effect<unknown, unknown, Scope.Scope>> = [
        NetworkRequest.next(found, filter as never),
        NetworkRequest.stream(found, filter as never) as never,
        NetworkResponse.next(found, filter as never),
        NetworkResponse.stream(found, filter as never) as never,
        Har.record(found, { content: "embed" }),
        Trace.record(found, { network: true })
      ]
      for (const capture of captures) {
        const error = yield* Effect.flip(Effect.scoped(capture))
        assert.isTrue(Target.isTargetGone(error), String(error))
        if (Target.isTargetGone(error)) assert.strictEqual(error.reason._tag, reason._tag)
      }
    }))
}
