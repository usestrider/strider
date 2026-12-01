import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Stream from "effect/Stream"
import { expect, it } from "vitest"
import * as Navigated from "../../../src/internal/navigated.ts"
import * as Operation from "../../../src/internal/operation.ts"
import * as Target from "../../../src/Target.ts"
import { modelFact } from "../../integration/navigationProbe.ts"

// The instrumented wait, run against a model that holds only what each branch reads
const reached = (
  document: string,
  entry: Option.Option<{ changes: Stream.Stream<any>; ended: Deferred.Deferred<Target.CloseReason> }>,
  deadline: Option.Option<number> = Option.none()
) =>
  Navigated.reached(
    {
      document: () =>
        Option.map(entry, (each) => ({ id: document, state: { changes: each.changes }, ended: each.ended }))
    } as any,
    { _tag: "Committed", id: `navigation-${document}`, document } as any,
    "load",
    deadline as any
  )

it("failing navigation probe retained", async () => {
  await Effect.runPromise(
    Operation.named("Probe.goto")(reached("MISSING_DOCUMENT", Option.none()))
  )
  const ended = Effect.runSync(Deferred.make<Target.CloseReason>())
  Effect.runSync(Deferred.succeed(ended, new Target.DocumentReplaced({})))
  await Effect.runPromise(reached("ENDED_DOCUMENT", Option.some({ changes: Stream.never, ended })))
  const open = Effect.runSync(Deferred.make<Target.CloseReason>())
  await Effect.runPromise(
    reached("READY_DOCUMENT", Option.some({ changes: Stream.make({ readiness: "complete" }), ended: open }))
  )
  await Effect.runPromise(reached("LATE_DOCUMENT", Option.some({ changes: Stream.never, ended: open }), Option.some(0)))
  modelFact({ _tag: "DocumentReadiness", document: "READY_DOCUMENT", readiness: "complete" }, {
    documents: new Map([["READY_DOCUMENT", {}]]),
    navigables: []
  })
  expect(false).toBe(true)
})
