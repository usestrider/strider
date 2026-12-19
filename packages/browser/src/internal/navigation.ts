/**
 * A navigation's outcome as callers see it, shared by `goto`, `reload`, `back` and `forward` and by
 * `PageNavigation.next`, so recovery reads the same whichever way the navigation came:
 * a `PageNavigation` for one that got somewhere, and the `PageError` reason `goto` gives for one that didn't.
 * `PageNavigation` reaches it through `Runtime.settle`, since importing `Page` there would be a load cycle;
 * what needs no `Page` is in `navigated.ts`.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Diagnostics from "../Diagnostics.ts"
import * as Page from "../Page.ts"
import * as PageNavigation from "../PageNavigation.ts"
import type * as Target from "../Target.ts"
import * as Url from "../Url.ts"
import type * as Adapter from "./adapter.ts"
import type * as Model from "./model.ts"
import * as Navigated from "./navigated.ts"
import type * as NavigationOptions from "./navigationOptions.ts"
import * as Operation from "./operation.ts"
import * as Redaction from "./redaction.ts"

type FailureReason =
  | PageNavigation.BecameDownload
  | PageNavigation.NoContent
  | PageNavigation.NavigationFailed
  | PageNavigation.NavigationSuperseded
  | PageNavigation.NavigationCanceled

/**
 * A navigation's outcome: the navigation, at `at` (where it ended), or why the page didn't get there, going to
 * `url` if that is known. A download or a 204 the caller accepts is a navigation too.
 */
export const settle = (
  model: Model.Model,
  operation: string,
  navigation: PageNavigation.Id,
  page: Target.NavigableId,
  frame: Target.NavigableId,
  url: Option.Option<Url.Url>,
  at: Url.Url,
  outcome: Adapter.NavigationOutcome,
  id: Diagnostics.OperationId,
  accept: ReadonlyArray<typeof NavigationOptions.GotoAccept.Type> = []
): Effect.Effect<PageNavigation.PageNavigation, Page.PageError> => {
  const fail = (
    reason: (visibleUrl: Option.Option<Url.Url>, preset: Diagnostics.Preset) => FailureReason
  ) =>
    Effect.flatMap(Diagnostics.CurrentPreset, (preset) => {
      const make = (p: Diagnostics.Preset) =>
        reason(
          p === "local"
            ? url
            : Option.map(
              Option.flatMap(url, (raw) => Option.fromUndefinedOr(Redaction.urlValue(raw, p))),
              Url.Url.make
            ),
          p
        )
      const failure = Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset)
      return Effect.fail(Redaction.withReasonMessage(
        new Page.PageError({ operation, reason: failure, diagnostics: Operation.diagnostics(id) })
      ))
    })

  switch (outcome._tag) {
    case "Committed":
    case "SameDocument":
    case "Restored":
    case "Activated":
      return Effect.succeed(Option.getOrThrow(Navigated.succeeded(model, navigation, page, frame, at, outcome)))
    case "Download":
      // `goto({ accept })`: the outcomes the caller asked for are navigations
      if (accept.includes("download")) {
        return Effect.succeed({ _tag: "BecameDownload", id: navigation, page, frame, url: at })
      }
      return fail((url) =>
        new PageNavigation.BecameDownload({
          url,
          hint: "The response was a download, so the page stayed where it was"
        })
      )
    case "NoContent":
      if (accept.includes("noContent")) {
        return Effect.succeed({
          _tag: "NoContent",
          id: navigation,
          page,
          frame,
          url: at,
          response: Option.flatMap(outcome.response, model.response)
        })
      }
      return fail((url) =>
        new PageNavigation.NoContent({
          url,
          hint: "the page stayed where it was; goto with accept: [\"noContent\"] returns it as a navigation"
        })
      )
    case "Failed":
      return fail((visibleUrl, preset) => {
        // A browser's error text can repeat the destination, including a URL without an authority.
        const netError = preset === "strict" && Option.isSome(url)
          ? outcome.error.replaceAll(url.value, () => Option.getOrElse(visibleUrl, () => "REDACTED"))
          : outcome.error
        return new PageNavigation.NavigationFailed({
          url: visibleUrl,
          netError: Redaction.text(netError, preset),
          hint: "The browser couldn't load the page"
        })
      })
    case "Superseded":
      return fail((url) =>
        new PageNavigation.NavigationSuperseded({
          url,
          by: outcome.by,
          hint: "Another navigation of the page replaced this one before it committed"
        })
      )
    case "Canceled":
      return fail((url) =>
        new PageNavigation.NavigationCanceled({
          url,
          why: outcome.reason,
          hint: "The page or the browser canceled the navigation"
        })
      )
    case "NoOp":
      return fail((url) =>
        new PageNavigation.NavigationFailed({
          url,
          netError: `noop: ${outcome.reason}`,
          hint: "The navigation did nothing: a javascript: URL that returned no document"
        })
      )
  }
}
