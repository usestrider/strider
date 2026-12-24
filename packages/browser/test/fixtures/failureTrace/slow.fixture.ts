import { it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { connection } from "../../integration/failureTrace.ts"

const step = Effect.gen(function*() {
  const trace = connection("slow")
  trace("send", "STEP_STARTED")
  yield* Effect.sleep("3 seconds")
  trace("receive", "LATE_ANSWER")
})

it.live("times out while an uninterruptible step waits on", () => Effect.uninterruptible(step), 1_600)
it.live("passes after the same wait", () => Effect.uninterruptible(step), 10_000)
