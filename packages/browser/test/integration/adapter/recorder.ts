/** An adapter's facts, kept for a test to wait on: apart from `harness.ts`, which needs the pinned browsers. */
import * as Effect from "effect/Effect"
import type * as Adapter from "../../../src/internal/adapter.ts"

export interface Recorder {
  readonly sink: Adapter.Sink
  readonly facts: ReadonlyArray<Adapter.Fact>
  /** Waits for a fact that matches, from the first fact recorded on. */
  readonly next: <F extends Adapter.Fact>(
    predicate: (fact: Adapter.Fact) => fact is F,
    timeout?: number
  ) => Effect.Effect<F>
  /** Waits for a fact of a tag, matching `where`. */
  readonly when: <T extends Adapter.Fact["_tag"]>(
    tag: T,
    where?: (fact: Extract<Adapter.Fact, { _tag: T }>) => boolean
  ) => Effect.Effect<Extract<Adapter.Fact, { _tag: T }>>
  /** Every fact of a tag so far. */
  readonly all: <T extends Adapter.Fact["_tag"]>(tag: T) => ReadonlyArray<Extract<Adapter.Fact, { _tag: T }>>
}

export const makeRecorder = (): Recorder => {
  const facts: Array<Adapter.Fact> = []
  const waiters = new Set<() => void>()
  const next = <F extends Adapter.Fact>(predicate: (fact: Adapter.Fact) => fact is F, timeout = 10_000) =>
    Effect.callback<F>((resume) => {
      const check = () => {
        const found = facts.find(predicate)
        if (found === undefined) return false
        waiters.delete(waiter)
        resume(Effect.succeed(found))
        return true
      }
      const waiter = () => void check()
      if (check()) return
      waiters.add(waiter)
      return Effect.sync(() => waiters.delete(waiter))
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.die(
            new Error(`No matching fact within ${timeout} ms. Facts: ${facts.map((fact) => fact._tag).join(", ")}`)
          )
      })
    )
  return {
    facts,
    sink: (fact) =>
      Effect.sync(() => {
        facts.push(fact)
        for (const waiter of Array.from(waiters)) waiter()
      }),
    next,
    when: (tag, where) => next((fact): fact is any => fact._tag === tag && (where === undefined || where(fact as any))),
    all: (tag) => facts.filter((fact) => fact._tag === tag) as any
  }
}
