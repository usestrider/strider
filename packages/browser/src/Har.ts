/**
 * HAR recordings: a page's or context's network traffic, exported as an HTTP Archive.
 *
 * Exports are redacted unless `include` names a class of secret. Bodies can be embedded, left out, or attached as
 * files, in one zip or a directory beside a plain HAR. `Route.fromHar` answers requests from a recorded HAR.
 *
 * @stability experimental
 * @since 0.1.0
 */
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as Deadline from "./Deadline.ts"
import type * as Declaration from "./Declaration.ts"
import * as Diagnostics from "./Diagnostics.ts"
import type * as FilePath from "./FilePath.ts"
import * as Access from "./internal/access.ts"
import type * as Adapter from "./internal/adapter.ts"
import * as BaseUrl from "./internal/baseUrl.ts"
import * as Filters from "./internal/filters.ts"
import * as Handles from "./internal/handles.ts"
import * as HarImpl from "./internal/har.ts"
import * as HarLog from "./internal/harLog.ts"
import type * as Model from "./internal/model.ts"
import * as Operation from "./internal/operation.ts"
import * as Paths from "./internal/paths.ts"
import * as ReasonCause from "./internal/reasonCause.ts"
import * as Recordings from "./internal/recordings.ts"
import * as Redaction from "./internal/redaction.ts"
import * as Spans from "./internal/spans.ts"
import * as UrlPattern from "./internal/urlPattern.ts"
import * as Watchable from "./internal/watchable.ts"
import * as WebSocketObservations from "./internal/webSocketObservations.ts"
import * as NetworkResponse from "./NetworkResponse.ts"
import type * as Page from "./Page.ts"
import * as Reason from "./Reason.ts"
import * as Target from "./Target.ts"
import type * as Url from "./Url.ts"
import type * as UserContext from "./UserContext.ts"
import type * as WatchableApi from "./Watchable.ts"
import type * as WebSocketObservation from "./WebSocketObservation.ts"

/**
 * A class of secret that an export can include on request: a URL's credentials, cookie values, `Authorization`
 * headers, text typed into a trace, or the bodies requests sent.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type SecretClass = "credentials" | "cookies" | "authorizationHeaders" | "typedText" | "requestBodies"

/**
 * What a HAR records.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Options {
  /**
   * Where bodies go: embedded in the HAR, attached as files beside it, in one zip or in `resourcesDir`, or left
   * out. Required: never inferred from a file extension.
   */
  readonly content: "embed" | "attach" | "omit"
  /**
   * With `content: "attach"`, the directory the bodies are written into, beside a plain HAR, rather than one zip.
   * A relative one is resolved as the export's path is, and it must be the HAR's directory or inside it, symbolic
   * links followed, so `Route.fromHar` can read the HAR back. That is checked as the files are when `exportHar`
   * starts, not guarded against a change to the directory while it writes. Refused with any other `content`.
   *
   * **Example** (Writing a HAR and its bodies into a fixtures directory)
   *
   * ```ts import.meta.vitest
   * import { Har, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const recordFixture = Effect.fn("recordFixture")(function*(page: Page.Page) {
   *   const har = yield* Har.record(page, {
   *     content: "attach",
   *     resourcesDir: "fixtures/cart-bodies"
   *   })
   *   yield* page.goto("https://shop.example.com/cart")
   *   // fixtures/cart.har, its entries naming cart-bodies/<file> by _file
   *   return yield* har.exportHar("fixtures/cart.har")
   * })
   * ```
   *
   * @default none: the HAR and its bodies are one zip
   */
  readonly resourcesDir?: string | undefined
  /**
   * Full entries, or only what tools need to show a timeline.
   *
   * **Details**
   *
   * With `"full"` (the default), the recording writes one page per top-level document load, records `pageTimings`
   * (`onContentLoad` and `onLoad`), and performs one best-effort `<title>` read per top-level load once the document
   * finishes loading (falling back to the document's URL redacted unless `include` names `"credentials"`). On a cold
   * document, that read may first pay one-time setup work: creating the isolated world or sandbox on Chromium and
   * Firefox, or installing the query engine in the page's world on stock WebKit (reinstalling it if missing).
   *
   * With `"minimal"`, entries leave out headers, cookies, `postData`, timings, `pageref`, the server's address and
   * TLS details, and sizes: request and response `bodySize` are -1, and `_transferSize` and `content.compression`
   * are left out. `pages` is empty, and no title reads are made.
   *
   * @default "full"
   */
  readonly detail?: "full" | "minimal" | undefined
  /**
   * Record only requests to matching URLs: a URL pattern string, a `RegExp` tested against the whole URL, or a
   * `URLPattern` object, as `Url.Filter` says. A string is joined to the context's `baseURL`; the others aren't.
   *
   * @default every request
   */
  readonly url?: Url.Filter | undefined
  /**
   * Record WebSocket frames: `true` as the browser reports them, which WebDriver BiDi can't, or
   * `{ implementation: "script" }` as a page script reports them, on every backend, Firefox included. The script
   * watches the recording's target for as long as it records, as `observeWebSockets` does, with the same options,
   * defaults and limits, which its Gotchas list (`WebSocketObservation`): a context's recording on WebKit, or on an
   * attached Chromium, needs `timing: "bestEffort"`. Either way, the frames go on the entry of the socket's
   * handshake, a request answered 101.
   *
   * @default false
   */
  readonly webSocketFrames?: boolean | WebSocketObservation.Options | undefined
  /**
   * Whether stopping and exporting wait for requests still in flight, or mark them incomplete.
   *
   * **Details**
   *
   * `exportHar` awaits pending `<title>` reads (and the bodies of already-ended requests) present at the export
   * cutoff under its budget in both modes. Stopping (`remove` or scope close) may interrupt in-flight title reads
   * under `"markIncomplete"` (leaving affected pages to fall back to their URL, redacted unless `include` names
   * `"credentials"`), and drains pending title reads under `"wait"`.
   *
   * @default "markIncomplete"
   */
  readonly inFlightAtStop?: "wait" | "markIncomplete" | undefined
}

/**
 * Settings for exporting a HAR.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface ExportOptions {
  /**
   * Classes of secret to write out in full.
   *
   * @default none: everything classified is redacted
   */
  readonly include?: ReadonlyArray<SecretClass> | undefined
}

/**
 * A HAR being recorded; stopped by `remove` or when its scope closes.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export interface Recording extends Declaration.Registration {
  /**
   * How many entries have been recorded so far.
   *
   * **Gotchas**
   *
   * An entry is counted as its request starts, so a count doesn't mean the responses have ended. An export marks a
   * request still in flight as incomplete, without its body, unless the recording sets `inFlightAtStop: "wait"`,
   * which makes the export wait for it.
   *
   * **Example** (Waiting for a page's API calls before exporting)
   *
   * ```ts import.meta.vitest
   * import { Har, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const recordLanding = Effect.fn("recordLanding")(function*(page: Page.Page) {
   *   const har = yield* Har.record(page, {
   *     content: "omit",
   *     url: "https://shop.example.com/api/**",
   *     inFlightAtStop: "wait"
   *   })
   *   yield* page.goto("https://shop.example.com")
   *   yield* har.entries.waitFor((entries) => entries >= 3)
   *   return yield* har.exportHar("landing.har")
   * })
   * ```
   */
  readonly entries: WatchableApi.Watchable<number>
  /**
   * Writes the HAR to `path`, redacted except for the classes of secret `include` names.
   *
   * **Gotchas**
   *
   * The HAR is written to `path` a piece at a time, so a failed or interrupted export removes the file it was
   * writing and doesn't restore one that was there before; with `resourcesDir`, the body files it wrote stay. With
   * `content: "attach"` and no `resourcesDir`, the zip is built in memory first, so a HAR that can't be encoded
   * leaves a file already at `path` as it was.
   *
   * **Example** (Exporting a sign-up with the bodies it sent)
   *
   * ```ts import.meta.vitest
   * import { Har, Page } from "@usestrider/browser"
   * import { Effect } from "effect"
   *
   * const recordSignUp = Effect.fn("recordSignUp")(function*(page: Page.Page) {
   *   const har = yield* Har.record(page, { content: "embed" })
   *   yield* page.goto("https://app.example.com/sign-up")
   *   yield* page.getByRole("button", { name: "Sign up" }).click()
   *   return yield* har.exportHar("sign-up.har", { include: ["requestBodies"] })
   * })
   * ```
   */
  exportHar(path: FilePath.Local | string, options?: ExportOptions | undefined): Effect.Effect<FilePath.Local, HarError>
}

/**
 * Starts recording a HAR of a page or context, until `remove` or until the scope it runs in closes.
 *
 * **Details**
 *
 * - From now on, each redirect hop of each request the target makes is an entry, with its response and, unless
 *   `content` is `"omit"`, the response body, read as the hop finishes.
 * - With `detail: "full"` (the default), `pages` has one page per top-level document committed while it records,
 *   keyed by the document's id, even for a document the browser sends no request for, such as a `data:` URL, and
 *   whatever `url` filters out. Once a top-level document reaches `complete`, the recording performs one best-effort
 *   `<title>` read per top-level load (apart from any operation; in the utility world on Chromium and Firefox, or
 *   through the query engine in the page's world on stock WebKit). On a cold document, that read may first pay
 *   one-time setup work: creating the isolated world or sandbox on Chromium and Firefox, or installing the query
 *   engine in the page's world on stock WebKit (reinstalling it if missing). An empty `<title>` stays `""`; if the
 *   read fails or the page has already navigated away, `title` falls back to the document's URL, with credentials
 *   redacted unless `include` names `"credentials"`. `pageTimings` records `onContentLoad` and `onLoad` relative to
 *   the page's start when each lifecycle event is reached. `exportHar` awaits pending title reads present at its
 *   cutoff under its budget in both `inFlightAtStop` modes, while stopping (`remove` or scope close) may interrupt
 *   in-flight title reads under `"markIncomplete"` and drains them under `"wait"`.
 * - Each full-detail entry's `pageref` names its top-level document: an iframe's or dedicated worker's requests share
 *   their top-level document's `pageref` while keeping their own frame in `_frameref`; a request whose frame is
 *   unknown (such as a Chromium or WebKit WebSocket handshake) names its page's document with no `_frameref`, and a
 *   shared or service worker's request has neither. Requests from a document already open before the recording
 *   started get a fallback page titled with that document's redacted URL. An entry's `startedDateTime`, and a page's
 *   when it starts with a request, comes from `NetworkRequest`'s `wallTime`; a page starting with a load uses wall
 *   time anchored as the recording starts.
 * - With `detail: "minimal"`, `pages` is empty, entries omit `pageref`, and no title reads are made.
 * - Timings come from Strider's clock, so they mean the same on every backend: `send` is 0, `wait` runs from the
 *   request to its response, `receive` from the response to the end, and `blocked`, `dns`, `connect`, and `ssl`
 *   are -1.
 * - `exportHar` writes HAR 1.2. With `content: "attach"`, it writes one zip holding `har.har` and the bodies it
 *   names, or with `resourcesDir` a plain HAR, and each body a file in that directory, which `_file` names
 *   relative to the HAR's directory.
 * - With `content: "attach"`, a WebSocket's frames are a `.jsonl` file, one message a line, which the handshake's
 *   `response.content._file` names, rather than its `_webSocketMessages`.
 * - A URL's credentials, cookie values, and the `Authorization` and `Proxy-Authorization` headers are `REDACTED`
 *   unless `include` names their class.
 * - A response's body, where it is embedded, is `text` when its MIME type is textual and its bytes are valid UTF-8,
 *   and base64 otherwise. A `mimeType` is the `Content-Type` as sent, with parameters such as its charset.
 * - An entry's request is the one sent: where a route changed its URL, method, headers or body with
 *   `Route.continueWith` or `Route.fallthroughWith`, the entry has the changes, with the headers the browser adds
 *   as it sends, such as `Cookie`. A change the browser refused leaves the request as the page made it: Firefox
 *   sends a new URL only for a navigation.
 * - On Firefox and WebKit, a textual response body, embedded or attached, is the text the browser decoded, so bytes
 *   that aren't valid text in its encoding aren't recorded exactly, and an embedded one is written as `text`
 *   (`NetworkResponse.CapturedResponse`, `network.responseBody.textBytes`).
 * - The body of a response a route fulfilled is the route's, with its `Content-Encoding` decoded, recorded even
 *   where the browser keeps no copy or the page cancels the load. On Firefox, one with a `Content-Encoding` is what
 *   Firefox decoded, recorded as a server's body is (`NetworkResponse.CapturedResponse`).
 * - The body each request sent is recorded whatever `content` says, and written as `postData` only when
 *   `include` names `"requestBodies"`. A text body that is valid UTF-8 is written as `text`, with a form's
 *   `params`; any other is base64 (marked with `_encoding`) or a file beside the HAR when bodies are attached. A
 *   request's `bodySize` is its body's bytes, 0 for one that sent none, and -1 for every request with
 *   `detail: "minimal"`.
 * - A response's `bodySize` is its body's bytes as transferred, `_transferSize` the whole response's, headers
 *   included, `content.compression` the bytes decoding saved, and each `headersSize` the request's or response's
 *   header block, each counted as `NetworkRequest.sizes` counts them. Each is -1, or left out, where the browser
 *   doesn't report it, as Chromium reports no request header count, and for a response from a cache, a service
 *   worker or a route, or one a 304 revalidated. With `detail: "minimal"`, both `bodySize`s and both
 *   `headersSize`s are -1, and `_transferSize` and `content.compression` are left out.
 * - An entry's `serverIPAddress` and `_serverPort` are the address of the server that answered, and
 *   `_securityDetails` an HTTPS response's TLS `protocol`, `subjectName`, `issuer`, `validFrom`, and `validTo`, in
 *   seconds since the epoch. What the browser doesn't report is left out: Firefox reports none of them, and
 *   WebKit no issuer, nor any of them for a redirect hop. With `detail: "minimal"`, they are all left out.
 * - A cookie with no name, which a header writes as a value with no `=`, is listed with the name `""`, and its
 *   value is redacted as any cookie's is. A `Set-Cookie`'s `Max-Age` gives its `expires`, counted from the
 *   response, ahead of its `Expires`.
 * - The log's `creator` is Strider, at the version of `@usestrider/browser` that wrote it.
 *
 * **Gotchas**
 *
 * - The recording uses the `NetworkResponse.BodyLimit` in effect when it starts. It keeps the entries for
 *   responses over that limit and leaves their bodies out.
 * - On Chromium, the entry for a popup's initial document, when a service worker serves it, has no body.
 * - On WebKit, while response bodies are collected, navigation and reload wait for the responded, committed main
 *   document to finish loading and for document body reads already started on the page to settle. Unresponded
 *   or uncommitted loads and unfinished iframe loads do not delay dispatch. The wait is interruptible within the
 *   existing navigation deadline, with no grace: a main document that streams indefinitely can consume that
 *   deadline and make navigation or reload fail with `Deadline.Timeout`.
 * - If preserving that body is unnecessary, close the scope owning response-body collection before navigating.
 *   Stopping a recording with `remove` alone does not release its collection declaration; other active response
 *   collections on the page can also keep the wait enabled. Navigation started by page scripts or input is
 *   outside this coordination.
 * - `webSocketFrames: true` is `Unsupported` on WebDriver BiDi, Firefox's protocol, which has no WebSocket frame
 *   events. `webSocketFrames: { implementation: "script" }` records them there through a page script, which replaces
 *   the page's `WebSocket` constructor while the recording runs: it sees only sockets opened after the recording
 *   starts, through that constructor, reports messages rather than wire frames, and leaves out a message over 1 MiB.
 *   `observeWebSockets`' Gotchas (`WebSocketObservation`) give the rest. Its entries carry `_observedBy: "script"`.
 *   It takes `observeWebSockets`' `workers` and `timing` too. When a page opens more than one same-URL socket whose
 *   handshakes can't be told apart by frame (such as in different frames on Chromium or WebKit), script observation
 *   keeps the handshake entries with no messages; `webSocketFrames: true` stays exact.
 * - A page script reports a socket's messages to Strider after the page has them, so an export right after the page
 *   sees its socket close can miss the last ones, as on WebKit: wait for the script's `NetworkConnection` to close
 *   first.
 * - A WebSocket's handshake entry is named by the socket's `ws:` URL on Chromium and WebKit, and by its `http:` URL
 *   on Firefox, as each browser reports it.
 * - Each recording takes one source's frames, so a socket that both the browser and a page script report, as on
 *   Chromium while `observeWebSockets` is in place, is recorded once: by the browser's report with `true`, and by
 *   the script's with `{ implementation: "script" }`.
 * - Chromium keeps only the body a request's last hop sent, so an earlier hop's body that its event didn't carry,
 *   such as a file upload that a 307 redirected, is left out.
 * - An invalid `options.url` pattern fails with `InvalidInput`, formatted under `Diagnostics.CurrentPreset`.
 *
 * **Example** (Recording a checkout's traffic)
 *
 * ```ts import.meta.vitest
 * import { Har, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const checkout = Effect.fn("checkout")(function*(page: Page.Page) {
 *   const har = yield* Har.record(page, { content: "attach" })
 *   yield* page.goto("https://shop.example.com/cart")
 *   yield* page.getByRole("button", { name: "Pay" }).click()
 *   return yield* har.exportHar("checkout.zip")
 * })
 * ```
 *
 * **Example** (Releasing body collection before leaving a streaming page)
 *
 * ```ts import.meta.vitest
 * import { Har, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const recordThenLeave = Effect.fn("recordThenLeave")(function*(page: Page.Page) {
 *   yield* Effect.scoped(Effect.gen(function*() {
 *     yield* Har.record(page, { content: "embed" })
 *     yield* page.goto("https://example.com/stream")
 *   }))
 *   // The collection scope has closed; the unfinished body need not be preserved.
 *   yield* page.goto("https://example.com/next")
 * })
 * ```
 *
 * @stability experimental
 * @category constructors
 * @since 0.1.0
 */
export const record = (
  target: UserContext.UserContext | Page.Page,
  options: Options
): Effect.Effect<Recording, HarError | Target.TargetGone | Deadline.Timeout, Scope.Scope> =>
  Effect.gen(function*() {
    const scope = yield* Effect.scope
    const found = Handles.target(target)
    const { runtime, grant } = found.behind
    const { id } = yield* Operation.record
    const fail = (reason: HarErrorReason) => new HarError({ reason, diagnostics: Operation.diagnostics(id) })
    yield* Access.check(grant)
    let matches: (url: string) => boolean = () => true
    const rawUrl = options.url
    if (rawUrl !== undefined) {
      const compiled = typeof rawUrl === "string"
        ? UrlPattern.tryCompileResolved(BaseUrl.resolve(rawUrl, BaseUrl.of(found.behind.entry)))
        : UrlPattern.tryCompile(rawUrl)
      if (compiled._tag === "Failure") {
        const preset = yield* Diagnostics.CurrentPreset
        const make = (p: Diagnostics.Preset) =>
          fail(
            new Reason.InvalidInput({
              input: "url",
              expected: "a URL pattern, a RegExp, or a URLPattern",
              hint: UrlPattern.compileHint(compiled.snapshot, compiled.error, p)
            })
          )
        return yield* Effect.fail(Redaction.withErrorMessage(make(preset), (p) => make(p).message, preset))
      }
      matches = compiled.matches
    }
    if (options.resourcesDir !== undefined && options.content !== "attach") {
      return yield* Effect.fail(fail(
        new Reason.InvalidInput({
          input: "resourcesDir",
          expected: "resourcesDir only with content: \"attach\"",
          hint: `content is "${options.content}", which writes no body files`
        })
      ))
    }
    const webSocketFrames = options.webSocketFrames
    if (webSocketFrames === true) {
      yield* Filters.requires(runtime, "Har.record", "webSocketFrames").pipe(
        Effect.mapError((error) => fail(error.reason as HarErrorReason))
      )
    }
    // The script watches the target for as long as the recording runs
    const observing = yield* Scope.fork(scope)
    if (typeof webSocketFrames === "object" && webSocketFrames !== null) {
      yield* WebSocketObservations.register(
        runtime,
        found._tag === "Page"
          ? (found.behind.entry as Model.PageEntry).contextEntry
          : found.behind.entry as Model.ContextEntry,
        found._tag === "Page" ? found.behind.entry as Model.PageEntry : undefined,
        webSocketFrames
      ).pipe(
        Effect.mapError((error) => error._tag === "WebSocketObservationError" ? fail(error.reason) : error),
        Scope.provide(observing)
      )
    }
    const scopeOf: Adapter.DeclarationScope = found._tag === "Page"
      ? { _tag: "Page", page: found.behind.entry.id }
      : { _tag: "UserContext", context: found.behind.entry.id }
    // Requests' bodies are always kept, which an export can include; responses' unless they are omitted
    const responseBodyLimit = yield* NetworkResponse.BodyLimit
    yield* HarImpl.collect(
      runtime,
      found,
      options.content === "omit" ? ["request"] : ["request", "response"],
      responseBodyLimit,
      id
    ).pipe(Effect.mapError((error) => Deadline.isTimeout(error) || Target.isTargetGone(error) ? error : fail(error)))
    const { recorder, stop } = yield* HarImpl.start(runtime, found.behind.entry, {
      content: options.content,
      responseBodyLimit,
      requestBodies: true,
      readTitles: (options.detail ?? "full") === "full",
      matches,
      webSocketFrames: webSocketFrames === true
        ? "browser"
        : typeof webSocketFrames === "object" && webSocketFrames !== null
        ? "script"
        : undefined,
      inFlightAtStop: options.inFlightAtStop ?? "markIncomplete"
    }, scope)
    const info = runtime.model.adapter.info
    const recording: Recording = {
      remove: Effect.andThen(stop, Scope.close(observing, Exit.void)),
      entries: Watchable.make({
        ref: recorder.count,
        project: Option.some,
        ended: () => Option.none(),
        target: found._tag === "Page" ? { _tag: "Page", id: found.behind.entry.id } : { _tag: "UserContext" },
        operation: "Har.Recording.entries.waitFor"
      }),
      exportHar: (path, exportOptions) =>
        Effect.gen(function*() {
          const snapshot = yield* (options.inFlightAtStop ?? "markIncomplete") === "wait"
            ? recorder.settle
            : recorder.flush
          const resolved = yield* Recordings.resolve(runtime, path)
          // Bodies in resourcesDir are named relative to the HAR's directory, which must hold them
          const resources = options.resourcesDir === undefined
            ? undefined
            : yield* Recordings.resolve(runtime, options.resourcesDir)
          const rules = Paths.hostRules(runtime.path)
          const directory = Paths.dirname(resolved, rules)
          const relative = resources === undefined ? undefined : Paths.within(directory, resources, rules)
          // Checked on the real paths too, so a symbolic link can't lead the bodies out of it
          const home = yield* Recordings.canonical(runtime, directory)
          const escapes = (target: string, real: string): Recordings.WriteFailure => ({
            path: resolved,
            hint: `${target} is outside the HAR's directory${
              real === target ? "" : `, at ${real}`
            }, where replay reads its files`
          })
          if (resources !== undefined) {
            const real = yield* Recordings.canonical(runtime, resources)
            if (relative === undefined || Paths.within(home, real, rules) === undefined) {
              return yield* Effect.fail(escapes(`resourcesDir ${resources}`, real))
            }
          }
          const { log, files } = HarImpl.logOf(
            snapshot.entries,
            snapshot.loads,
            recorder.clock,
            {
              detail: options.detail ?? "full",
              include: new Set(exportOptions?.include ?? []),
              bodies: options.content === "embed"
                ? { _tag: "Embed" }
                : options.content === "attach"
                ? { _tag: "File", prefix: relative === undefined || relative === "" ? "" : `${relative}/` }
                : { _tag: "Omit" }
            },
            { name: info.product, version: info.version }
          )
          const unencoded = (error: { readonly message: string }): Recordings.WriteFailure => ({
            path: "",
            hint: `The HAR couldn't be encoded: ${error.message}`
          })
          const text = (yield* Effect.mapError(HarLog.text(log), unencoded)).pipe(
            Stream.encodeText,
            Stream.mapError(unencoded)
          )
          if (resources !== undefined) {
            // A body file that is already there may be a link out of the directory
            const targets = yield* Effect.forEach(files, (file) => {
              const target = `${directory}/${file.path}`
              return Effect.flatMap(Recordings.canonical(runtime, target), (real) => {
                const inside = Paths.within(home, real, rules)
                return inside === undefined || inside === ""
                  ? Effect.fail(escapes(target, real))
                  : Effect.succeed({ path: real as FilePath.Local, content: file.content })
              })
            })
            yield* Effect.forEach(targets, (file) => Recordings.write(runtime, file.path, file.content), {
              discard: true
            })
            return yield* Recordings.writeStream(runtime, resolved, text)
          }
          if (options.content === "attach") {
            const content = yield* Stream.mkUint8Array(text)
            const bytes = yield* Recordings.zip([{ path: "har.har", content }, ...files])
            return yield* Recordings.write(runtime, resolved, bytes)
          }
          return yield* Recordings.writeStream(runtime, resolved, text)
        }).pipe(
          Effect.mapError((failure) =>
            new HarError({
              reason: new WriteFailed({
                path: failure.path === "" ? String(path) : failure.path,
                hint: failure.hint,
                ...(failure.cause === undefined ? {} : { cause: failure.cause })
              }),
              diagnostics: Operation.diagnosticsNow()
            })
          ),
          Operation.named("Har.exportHar", { attributes: { ...Spans.scopeAttributes(scopeOf), "browser.path": path } })
        )
    }
    return yield* Access.track<Recording>(grant)(recording)
  }).pipe(Operation.named("Har.record", {
    attributes: { "browser.har.content": options.content, "browser.har.detail": options.detail ?? "full" }
  }))

/**
 * Reason for a HAR that couldn't be written.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class WriteFailed extends Schema.Error<WriteFailed>("@usestrider/browser/Har/WriteFailed")({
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
 * Reason for a HAR that couldn't be read for replay.
 *
 * @stability experimental
 * @category reasons
 * @since 0.1.0
 */
export class ReadFailed extends Schema.Error<ReadFailed>("@usestrider/browser/Har/ReadFailed")({
  _tag: Schema.tag("ReadFailed"),
  path: Schema.String,
  hint: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `Couldn't read ${this.path} (${this.hint})`
  }
}

/**
 * Schema for the reasons recording, exporting, or replaying a HAR can fail.
 *
 * @stability experimental
 * @category schemas
 * @since 0.1.0
 */
export const HarErrorReason = Schema.Union([
  WriteFailed,
  ReadFailed,
  Reason.InvalidInput,
  Reason.NotPermitted,
  Reason.Unsupported,
  Reason.BackendFailure
])

/**
 * The reasons recording, exporting, or replaying a HAR can fail.
 *
 * @stability experimental
 * @category models
 * @since 0.1.0
 */
export type HarErrorReason = typeof HarErrorReason.Type

const HarErrorTypeId = "~@usestrider/browser/Har/HarError"

/**
 * Error for a HAR that couldn't be recorded, exported, or read for replay.
 *
 * **Example** (Logging a HAR that couldn't be written)
 *
 * ```ts import.meta.vitest
 * import { Har } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const saveHar = Effect.fn("saveHar")(function*(har: Har.Recording) {
 *   yield* har.exportHar("artifacts/run.har").pipe(
 *     Effect.catchReason(
 *       "HarError",
 *       "WriteFailed",
 *       (reason) => Effect.logWarning(`No HAR: ${reason.hint}`)
 *     )
 *   )
 * })
 * ```
 *
 * @stability experimental
 * @category errors
 * @since 0.1.0
 */
export class HarError extends Schema.TaggedError<HarError>(HarErrorTypeId)("HarError", {
  reason: HarErrorReason,
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [HarErrorTypeId] = HarErrorTypeId
  override get message(): string {
    return this.reason.message
  }
  override get cause(): unknown {
    return ReasonCause.of(this.reason)
  }
}

/**
 * Checks whether a value is a `HarError`.
 *
 * @stability experimental
 * @category guards
 * @since 0.1.0
 */
export const isHarError = (u: unknown): u is HarError => Predicate.hasProperty(u, HarErrorTypeId)
