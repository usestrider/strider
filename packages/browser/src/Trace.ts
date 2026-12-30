/**
 * Recordings of what happened on a page, exported as traces that Playwright's trace viewer opens.
 *
 * Every operation is already a span, which any tracer you install receives (OTLP through `effect/observability`
 * or `effect/devtools`). `record` adds what spans can't carry, such as screenshots and DOM snapshots, and an
 * export, which is explicit and redacted.
 *
 * @stability experimental
 * @since 0.1.0
 */
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as FilePath from "./FilePath.ts"
import * as Access from "./internal/access.ts"
import * as DurationInput from "./internal/durationInput.ts"
import * as Filters from "./internal/filters.ts"
import * as Handles from "./internal/handles.ts"
import * as HarImpl from "./internal/har.ts"
import * as Operation from "./internal/operation.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as TraceImpl from "./internal/trace.ts"
import * as NetworkResponse from "./NetworkResponse.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import * as Target from "./Target.ts"
import type * as UserContext from "./UserContext.ts"

/**
 * What a trace records beyond spans, logs, errors, and console messages.
 *
 * **Details**
 *
 * DOM snapshots render with the recorded network, so `domSnapshots: true` needs `network: true` beside it, and
 * options with one but not the other don't compile. Options built from a computed flag choose a branch:
 * `flag ? { domSnapshots: true, network: true } : {}`.
 * A polled screencast needs a finite, positive interval. `record` fails with `InvalidInput` before starting
 * the recording if the interval is invalid.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type Options = CaptureOptions & (NetworkOptions | SnapshotOptions)

/**
 * The screenshots and frames a trace records, whichever the other options are.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface CaptureOptions {
  /**
   * Screenshots of each action before it, as it writes its input, and after it, of each navigation before and
   * after it, and of each page-associated expectation after it, whether it succeeds or fails. Each capture has a
   * fixed one-second budget on the browser's clock, independent of the operation's deadline. The caller waits for
   * capture; a failed or timed-out capture is omitted without changing the operation's result.
   *
   * @default "off"
   */
  readonly screenshots?: "perAction" | "off" | undefined
  /**
   * Frames as the browser renders them, or screenshots polled at a finite, positive interval. Where video is
   * supported, `"native"` is the video of each page (`Capability.Video`).
   *
   * @default "off"
   */
  readonly screencast?: "native" | { readonly polled: Duration.Input } | "off" | undefined
}

/**
 * Options for a trace without DOM snapshots, with or without the network.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface NetworkOptions {
  /**
   * DOM snapshots, which need `network: true` beside them.
   *
   * @default false
   */
  readonly domSnapshots?: false | undefined
  /**
   * Network entries: the requests a `Har` would record, with their bodies, but for the scripts' unless
   * `includeScriptBodies` is set.
   *
   * @default false
   */
  readonly network?: boolean | undefined
  /**
   * Keeps the bodies of the scripts a page loads, such as a `<script src>`'s, in the network entries.
   *
   * @default false
   */
  readonly includeScriptBodies?: boolean | undefined
}

/**
 * Options for a trace with DOM snapshots, and the network they render with.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface SnapshotOptions {
  /**
   * DOM snapshots of every frame of the page before and after each action, navigation, and page screenshot, and as
   * an action writes its input, which the trace viewer renders.
   */
  readonly domSnapshots: true
  /**
   * Network entries, so DOM snapshots render with their resources.
   */
  readonly network: true
  /**
   * Keeps the bodies of the scripts a page loads, such as a `<script src>`'s, in the network entries. DOM
   * snapshots render without them, since the viewer never runs a snapshot's scripts.
   *
   * @default false
   */
  readonly includeScriptBodies?: boolean | undefined
}

/**
 * A trace being recorded; stopped by `remove` or when its scope closes.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Recording extends Declaration.Registration {
  /**
   * Writes the trace as a Playwright trace-viewer archive (format 9), redacted.
   *
   * **Example** (Exporting a trace of signing in)
   *
   * ```ts import.meta.vitest
   * import { Page, Trace } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const traceSignIn = Effect.fn("traceSignIn")(function*(page: Page.Page) {
   *   const trace = yield* Trace.record(page, { screenshots: "perAction" })
   *   yield* page.goto("https://app.example.com/sign-in")
   *   yield* page.getByRole("button", { name: "Sign in" }).click()
   *   return yield* trace.exportTrace("sign-in-trace.zip")
   * })
   * ```
   */
  exportTrace(path: FilePath.Local | string): Effect.Effect<FilePath.Local, TraceError>
}

/**
 * Starts recording a trace of a page or context, until `remove` or until the scope it runs in closes.
 *
 * **Details**
 *
 * - Each Strider operation on the target is a step, with its name, its span's attributes as params, its duration,
 *   and its error. A span of yours that encloses steps, such as an `Effect.fn`'s, is a step too, so the trace
 *   nests as the program did.
 * - Available caller file, line, and column locations link steps to the viewer's Source tab, even when operation
 *   spans are disabled. Enclosing caller spans retain their available locations too.
 * - Export includes the local files referenced by those locations, read at export time. Source contents and file
 *   paths are included unchanged under every diagnostics preset; review the archive before sharing it.
 * - Console messages and uncaught exceptions are always recorded.
 * - `screenshots: "perAction"` adds screenshots of each action before it, as it writes its input, and after it,
 *   of each navigation before and after it, and of each page-associated expectation after it, whether it succeeds
 *   or fails. A navigation writes no input, so it has no screenshot in between. Value expectations without a page
 *   do not capture screenshots. The caller waits for capture, with a fixed one-second budget on the browser's clock
 *   independent of the operation's deadline. A failed or timed-out capture is omitted without changing the
 *   operation's result.
 * - `screencast` adds frames: the page's video where `Capability.Video` is supported, native frames otherwise
 *   (`Capability.Screencast`), or screenshots polled at a finite, positive interval.
 * - `network` adds the requests a `Har` would record, with their bodies, and each WebSocket's messages: as the
 *   browser reports them, or on Firefox, whose WebDriver BiDi reports none, as a page script reports them while
 *   `observeWebSockets` is in place, where the handshake's entry carries `_observedBy: "script"`; when a page opens
 *   more than one same-URL socket whose handshakes can't be told apart by frame, script observation keeps their
 *   handshake entries with no messages rather than guessing. On Firefox and WebKit, a textual response body is the
 *   text the browser decoded, not always the bytes the server sent, as in a `Har` (`network.responseBody.textBytes`).
 *   The body of a response a route fulfilled is the route's, with its `Content-Encoding` decoded, or on Firefox,
 *   where it has one, what Firefox decoded, as in a `Har`.
 *   The trace uses the `NetworkResponse.BodyLimit` in effect when it starts and leaves out bodies over that limit.
 * - The network leaves out the bodies of the scripts a page loads, such as a `<script src>`'s, which the viewer
 *   never runs, unless `includeScriptBodies` is set; their entries stay, with their headers and sizes. JavaScript
 *   fetched with `fetch` or `XMLHttpRequest` can still include its body. A `Har` recorded beside the trace can
 *   also include scripts' bodies.
 * - `domSnapshots` adds a snapshot of each frame of the page before and after each action, navigation, and
 *   `Page.screenshot`, and as an action writes its input, which the viewer renders with the recorded network and
 *   the action's target highlighted in the snapshots at its input and after it.
 * - Times come from Strider's clock, never Effect's, so a trace made under `TestClock` still has a timeline.
 * - The trace's header states the viewport, device scale factor, mobile flag, and user agent the context was
 *   created with (`UserContext.Options.emulation`), or its page's context was; a setting it wasn't created with is
 *   left out. Its extra HTTP headers, credentials, and cookies are never written, nor emulation applied later with
 *   `emulate`, whose calls are steps.
 * - `exportTrace` writes a zip that trace.playwright.dev opens, with step params (including `browser.route.pattern`)
 *   and recorded step error messages formatted under the `Diagnostics.CurrentPreset` active at `exportTrace` time.
 *   Console locations, uncaught exception names, messages, and stacks, and browser-generated console diagnostics also
 *   follow the export preset. Under `strict`, URLs in those fields lose credentials and fragments, query values
 *   become `REDACTED`, `data:` URLs become `data:REDACTED`, and withheld URLs such as `javascript:` become
 *   `REDACTED`. In diagnostic text, an explicit `data URL:` label identifies an unquoted `data:` value
 *   through the end of its line. Strict export preserves the label and replaces the value with `data:REDACTED`.
 *   In unlabeled prose, the payload of an unquoted data URL can remain visible even under strict export
 *   if the header contains spaces and falls outside recognized media-type syntax. Redacting an unquoted
 *   script URL can remove the rest of its line.
 *   Console locations and stack frames retain their line and column under both presets. Under
 *   `local`, the exporter copies those fields in full. Page-authored console text is copied as recorded under
 *   both presets.
 *   Under the strict preset, snapshots also redact password inputs and fields filled with `Redacted` text.
 *
 * **Gotchas**
 *
 * - Locations depend on runtime stacks and source maps. An operation constructed by a synchronous public method or
 *   getter can retain that call site; one constructed later uses the nearest available enclosing caller frame.
 *   Disabled or unavailable stack capture leaves no location. Unreadable source files are omitted; locations remain.
 *   Sources are not fetched from remote URLs, and changes to a source file before export appear in the archive.
 * - `domSnapshots` needs `network: true`, since a snapshot's images, fonts, and cross-origin styles come from the
 *   network recording. The types refuse one without the other; options that get past them, such as a cast, fail
 *   with `InvalidInput`.
 * - The capture at an action's input runs before its input is sent, apart from its deadline, and can't be
 *   interrupted, so it adds to the action's time: a lookup of its target within one second, its frames' snapshots
 *   within five seconds together, and its screenshot within one second, about seven seconds at most for each
 *   recording that covers the action. Each capture that doesn't finish in its budget is left out.
 * - Snapshots are taken in an isolated world of Strider's, which the page can't see, and each one reads every
 *   stylesheet again. Stock WebKit has no isolated worlds, so there they run in the page's own.
 * - A frame's snapshot is left out once a navigation to a new document is under way in the frame or the page,
 *   rather than holding the action until the new document arrives, as Chromium would, and when it takes longer
 *   than 5 seconds.
 * - The viewer draws a snapshot's canvas from the action's screenshot, so canvases need
 *   `screenshots: "perAction"`.
 * - Each export applies its diagnostics preset to locator descriptions in step parameters and recorded errors,
 *   including drag targets, capture hints, handler triggers, and locators in expectation subjects and diagnostic
 *   observations. Under `"strict"`, network URLs retain their origin and path with redacted query values.
 *   `data:` becomes `data:REDACTED`. Other withheld URLs and locator RegExp arguments appear as `REDACTED`.
 * - Failed expectations keep their original message plus the last observation, observation history, check
 *   count and triggers, elapsed time, nearest match, and suggestions where available in the viewer's error message.
 *   Each export applies its diagnostics preset: URL expectations redact query values, credentials, and fragments
 *   under `"strict"`, and keep whole URLs under `"local"`. Expected URL regexps and titles are hidden under
 *   `"strict"`; form values are hidden under both presets. Direct `Expect.that` inputs from `page.url` and
 *   `page.title` classify observations too; generic condition descriptions are exported as written. User
 *   transformations and reconstructed failures do not inherit that source classification. Redaction follows the
 *   originating expectation through enclosing operations and rethrows. The original failure returned to the caller is unchanged.
 * - The page's video ends at the first `exportTrace`, which reads its file. If native video cannot be acquired,
 *   stopped, or read, export still succeeds. The trace viewer's Console tab shows an error with the page ID,
 *   stage (`acquisition`, `stop`, or `file-read`), and underlying cause. Later exports retain that diagnostic;
 *   they do not retry the failed recording. Error URLs follow the diagnostics preset chosen for each export.
 * - Export does not wait for native video acquisition. If acquisition is still pending when export begins,
 *   the Console tab explains the missing video as pending, without a browser error. Later exports show the
 *   actual outcome: the video once acquired, or its failure reason. They do not retain a stale pending message.
 *
 * When `TestRun` is available and names a running test, recording captures its identity, retry attempt, and
 * repeat at the start. A missing repeat defaults to zero.
 * The context header's `title` is its test ID; `striderTest` preserves `project`, `file`, `id`, and `attempt`
 * (zero for the first run). Later exports retain that identity, even after the running test changes. Without
 * a named test, neither field is added. Test names and file paths are exported as written.
 *
 * **Example** (Exporting a trace when checkout fails)
 *
 * ```ts import.meta.vitest
 * import { Page, Trace } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const traced = Effect.fn("traced")(function*(page: Page.Page) {
 *   const recording = yield* Trace.record(page.context, { screenshots: "perAction" })
 *   yield* page.getByRole("button", { name: "Pay" }).click().pipe(
 *     Effect.tapError(() => recording.exportTrace("./checkout-trace.zip"))
 *   )
 * })
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const record = (
  target: UserContext.UserContext | Page.Page,
  options?: Options | undefined
): Effect.Effect<Recording, TraceError | Target.TargetGone | Deadline.Timeout, Scope.Scope> =>
  Effect.gen(function*() {
    const scope = yield* Effect.scope
    const found = Handles.target(target)
    const { runtime, grant } = found.behind
    const { id } = yield* Operation.record
    const fail = (reason: TraceErrorReason) => new TraceError({ reason, diagnostics: Operation.diagnostics(id) })
    yield* Access.check(grant)
    const requestedScreencast = options?.screencast ?? "off"
    let screencast: TraceImpl.Settings["screencast"]
    if (typeof requestedScreencast === "object") {
      const interval = DurationInput.toFiniteMillis(requestedScreencast.polled)
      if (Option.isNone(interval) || interval.value <= 0) {
        return yield* Effect.fail(fail(
          new Reason.InvalidInput({
            input: "screencast.polled",
            expected: "a finite positive duration",
            hint: "Set the delay between screenshots, for example \"250 millis\""
          })
        ))
      }
      screencast = interval.value
    } else {
      screencast = requestedScreencast
    }
    if (screencast === "native" && !(yield* Filters.supported(runtime, "capability.video"))) {
      yield* Filters.requires(runtime, "Trace.record", "capability.screencast").pipe(
        Effect.mapError((error) => fail(error.reason as TraceErrorReason))
      )
    }
    if (options?.domSnapshots === true && options.network !== true) {
      return yield* Effect.fail(fail(
        new Reason.InvalidInput({
          input: "domSnapshots",
          expected: "network: true beside it",
          hint: "A snapshot's images, fonts, and cross-origin styles come from the network recording"
        })
      ))
    }
    const responseBodyLimit = options?.network === true ? yield* NetworkResponse.BodyLimit : undefined
    if (responseBodyLimit !== undefined) {
      const skip = options?.includeScriptBodies === true ? undefined : TraceImpl.scriptResources
      yield* HarImpl.collect(runtime, found, ["response"], responseBodyLimit, id, skip).pipe(
        Effect.mapError((error) => Deadline.isTimeout(error) || Target.isTargetGone(error) ? error : fail(error))
      )
    }
    const { exportTrace, stop } = yield* TraceImpl.start(
      runtime,
      found._tag === "Page"
        ? { _tag: "Page", entry: found.behind.entry }
        : { _tag: "UserContext", entry: found.behind.entry },
      {
        screenshots: options?.screenshots ?? "off",
        screencast,
        responseBodyLimit,
        scriptBodies: options?.includeScriptBodies === true,
        domSnapshots: options?.domSnapshots === true
      },
      scope
    )
    const recording: Recording = {
      remove: stop,
      exportTrace: (path) =>
        exportTrace(path).pipe(
          Effect.mapError((failure) =>
            new TraceError({
              reason: new WriteFailed({
                path: failure.path === "" ? String(path) : failure.path,
                hint: failure.hint,
                ...(failure.cause === undefined ? {} : { cause: failure.cause })
              }),
              diagnostics: Operation.diagnosticsNow()
            })
          ),
          Operation.named("Trace.exportTrace", { attributes: { "browser.path": path } })
        )
    }
    return yield* Access.track<Recording>(grant)(recording)
  }).pipe(Operation.named("Trace.record", {
    attributes: { "browser.trace.screenshots": options?.screenshots ?? "off" }
  }))

/**
 * Reason for a trace that couldn't be written.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class WriteFailed extends Schema.Error<WriteFailed>("@usestrider/browser/Trace/WriteFailed")({
  _tag: Schema.tag("WriteFailed"),
  path: Schema.String,
  hint: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `Couldn't write ${this.path} (${this.hint})`
  }
}

/**
 * Schema for the reasons recording or exporting a trace can fail.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const TraceErrorReason = Schema.Union([
  WriteFailed,
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons recording or exporting a trace can fail.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type TraceErrorReason = typeof TraceErrorReason.Type

const TraceErrorTypeId = "~@usestrider/browser/Trace/TraceError"

/**
 * Error for a trace that couldn't be recorded or exported.
 *
 * **Example** (Falling back to polled screenshots)
 *
 * ```ts import.meta.vitest
 * import { Page, Trace } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const recordVideo = Effect.fn("recordVideo")(function*(page: Page.Page) {
 *   return yield* Trace.record(page, { screencast: "native" }).pipe(
 *     Effect.catchReason(
 *       "TraceError",
 *       "Unsupported",
 *       () => Trace.record(page, { screencast: { polled: "500 millis" } })
 *     )
 *   )
 * })
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class TraceError extends Schema.TaggedError<TraceError>(TraceErrorTypeId)("TraceError", {
  reason: TraceErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [TraceErrorTypeId] = TraceErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `TraceError`.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isTraceError = (u: unknown): u is TraceError => Predicate.hasProperty(u, TraceErrorTypeId)
