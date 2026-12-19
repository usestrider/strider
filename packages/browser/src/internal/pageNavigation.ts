/**
 * The navigations of a page or a context (`PageNavigation`): which entries a filter takes, and, for `next`, settling the
 * navigation until its document reaches the load state asked for.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Deadline from "../Deadline.ts"
import type * as Page from "../Page.ts"
import type * as PageNavigation from "../PageNavigation.ts"
import * as Reason from "../Reason.ts"
import * as Target from "../Target.ts"
import type * as UserContext from "../UserContext.ts"
import * as BaseUrl from "./baseUrl.ts"
import * as EventModule from "./eventModule.ts"
import type * as Events from "./events.ts"
import * as Filters from "./filters.ts"
import * as Handles from "./handles.ts"
import type * as Model from "./model.ts"
import * as Navigated from "./navigated.ts"
import * as NavigationOptions from "./navigationOptions.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"

export const { history, next, stream } = EventModule.make<
  Page.ObservedPage | UserContext.ObservedUserContext,
  PageNavigation.NextFilter,
  Model.NavigationEvent,
  PageNavigation.PageNavigation,
  Page.PageError | Target.TargetGone | Deadline.Timeout
>({
  name: "PageNavigation",
  noun: "a navigation",
  describe: (filter, preset) => {
    if (!NavigationOptions.isOptions(filter)) return []
    const waitUntil = NavigationOptions.decodeLoadState(filter?.waitUntil)
    return Filters.described([
      Filters.describeUrl(filter?.url, preset),
      filter?.frames === "all" ? "in any frame" : undefined,
      Filters.describeAmong("that reached", Option.getOrUndefined(waitUntil))
    ])
  },
  prepare: (target, filter, operation, forNext) => {
    let waitUntil: PageNavigation.LoadState = "commit"
    if (forNext) {
      const validated = NavigationOptions.checkOptions(filter, "filter") ??
        NavigationOptions.waitUntil(filter?.waitUntil, waitUntil, "filter.waitUntil")
      if (validated instanceof Reason.InvalidInput) {
        return Effect.fail(Filters.invalid(operation, validated.input, validated.expected, validated.hint))
      }
      waitUntil = validated
    }
    const { behind } = Handles.target(target)
    const all = filter?.frames === "all"
    const { model } = behind.runtime
    return Effect.map(Filters.url(operation, filter?.url, BaseUrl.of(behind.entry)), (matches) => {
      // A page's own navigations, not its frames', unless the filter takes all of them
      const ours = (entry: Events.Entry<Model.NavigationEvent>) => all || entry.value.frame === entry.value.page
      return {
        channel: behind.entry.events.navigation,
        accepts: (entry: Events.Entry<Model.NavigationEvent>) =>
          ours(entry) && Navigated.gotSomewhere(entry.value.outcome) && Filters.urlMatches(matches, entry.value.url),
        // `next` also waits for a navigation that didn't get anywhere, which fails it
        waitsFor: (entry: Events.Entry<Model.NavigationEvent>) =>
          ours(entry) && Filters.urlMatches(matches, entry.value.url),
        // Only a navigation that got somewhere is delivered as one (`accepts` takes nothing else)
        deliver: (event: Model.NavigationEvent) =>
          Option.getOrThrow(
            Navigated.succeeded(model, event.navigation, event.page, event.frame, event.url, event.outcome)
          ),
        delivery: {
          deliver: Effect.fnUntraced(function*(event: Model.NavigationEvent) {
            const id = Operation.idNow()
            // A frame's removal ends the wait for the frame's navigation, as it ends `Frame.goto`
            const detached = Effect.fail(
              new Target.TargetGone({
                target: { _tag: "Frame", id: event.frame },
                reason: new Target.FrameDetached({}),
                diagnostics: Operation.diagnostics(id)
              })
            )
            const page = model.page(event.page)
            const outcome = event.outcome
            if (outcome._tag === "FrameRemoved") return yield* detached
            if (Option.isSome(page) && (yield* Navigated.left(model, page.value, event.frame, outcome))) {
              return yield* detached
            }
            const result = yield* behind.runtime.settle(
              "PageNavigation.next",
              event.navigation,
              event.page,
              event.frame,
              Option.some(event.url),
              event.url,
              outcome,
              id
            )
            // The deadline is `next`'s, which bounds the whole wait
            const reached = yield* Navigated.reached(model, result, waitUntil, Option.none())
            if (Option.isSome(page) && (yield* Navigated.detached(model, page.value, result, reached))) {
              return yield* detached
            }
            return result
          }),
          unfinished: (event: Model.NavigationEvent, preset) =>
            `A navigation to ${
              Redaction.describeUrl(event.url, preset)
            } committed, but its document hadn't reached ${waitUntil}`
        }
      }
    })
  },
  attributes: (filter) => {
    if (!NavigationOptions.isOptions(filter)) return {}
    const waitUntil = filter?.waitUntil
    if (waitUntil === undefined) return { "browser.navigation.wait_until": "commit" }
    const decoded = NavigationOptions.decodeLoadState(waitUntil)
    return Option.isSome(decoded) ? { "browser.navigation.wait_until": decoded.value } : {}
  }
})
