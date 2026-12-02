/**
 * Recorder-only probe of a navigation's readiness wait: `tracePlugin.ts` calls these from instrumented copies of
 * `internal/navigated.ts`, `internal/page.ts` and `internal/fold.ts`. `failureTrace.ts` describes the entries.
 */
import { connection } from "./failureTrace.ts"

/** Host live monotonic nanoseconds, as `BrowserClock.now` reads them. */
const now = () => Math.round(performance.now() * 1e6)

/** Records how the model applied a fact a navigation's wait depends on, as the fold begins applying it. */
export const modelFact = (
  fact: any,
  known: { documents: Map<unknown, unknown>; navigables: Array<Map<unknown, unknown>> }
) => {
  switch (fact._tag) {
    case "DocumentCommitted":
    case "DocumentOpened":
    case "DocumentReadiness":
    case "NavigationEnded":
      break
    default:
      return
  }
  const document = fact._tag === "NavigationEnded" ? fact.outcome.document ?? null : fact.document
  connection("host-model")("host-model-fact", {
    fact: fact._tag,
    document,
    navigation: fact.navigation ?? null,
    outcome: fact.outcome?._tag ?? null,
    readiness: fact.readiness ?? null,
    generation: fact.generation ?? null,
    replaced: fact._tag === "DocumentCommitted" && fact.replaced._tag === "Some" ? fact.replaced.value : null,
    navigable: fact.navigable ?? null,
    // Before this fact: a commit whose navigable is unknown adds no document; the others need the document
    documentKnown: document === null ? null : known.documents.has(document),
    navigableKnown: fact.navigable === undefined ? null : known.navigables.some((each) => each.has(fact.navigable)),
    now: now(),
    clock: "host-live-monotonic-ns"
  })
}

/** Records the navigation `navigateIn` settled on, before it waits for that document's readiness. */
export const settled = (operationId: unknown, navigation: any, waitUntil: string) =>
  connection("host-navigation")("host-navigation-settled", {
    operationId,
    navigation: navigation.id,
    outcome: navigation._tag,
    document: navigation.document ?? null,
    waitUntil,
    now: now(),
    clock: "host-live-monotonic-ns"
  })

/**
 * Makes the recorder of one readiness wait's end: the first branch to end it wins, later calls are ignored. `deadline`
 * is on the operation's clock, which a test may replace; `started` and `now` are always on the host live clock.
 */
export const waitEnd = (operation: any, navigation: any, waitUntil: string, deadline: any) => {
  const started = now()
  let done = false
  return (branch: string, detail?: object) => {
    if (done) return
    done = true
    connection("host-navigation")("host-navigation-wait", {
      branch,
      ...detail,
      operationId: operation._tag === "Some" ? operation.value.id : null,
      navigation: navigation.id,
      outcome: navigation._tag,
      document: navigation.document ?? null,
      waitUntil,
      deadline: deadline._tag === "Some" ? deadline.value : null,
      started,
      now: now(),
      clock: "host-live-monotonic-ns"
    })
  }
}
