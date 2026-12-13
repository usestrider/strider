# API: the ergonomic layer (L2)

*Revision 5.25, 2026-10-19. Every member this document declares is built, on Chromium, Firefox, and stock WebKit, with the agent toolkit and the `strider` command (CLI.md, Built); what a backend can't do fails with `Unsupported`, naming its capability. Not built: inferred click listeners in snapshots (Agents), and backend layers that carry their capabilities in their types, whose mechanism is open (Modules and backends). A member declared before it is built fails as the defect `NotBuilt`, and [PROTOCOL.md](PROTOCOL.md) (Status) lists what is. The full signatures live in the package's source, [packages/browser/src/](packages/browser/src/), declarations where nothing is built yet (the sketch), with each declaration's own contract in its JSDoc. It type-checks against Effect 4.1.2 and passes Effect's own JSDoc checker, and the API reference is generated from it (run `pnpm index` to list every declaration and member in the local `packages/browser/INDEX.md`). This document keeps the design: the contracts that span declarations, and the excerpts that explain them. Where an excerpt and the sketch differ, the sketch is right. Every behavior here must be expressible in [CONCEPTS.md](CONCEPTS.md).*

## Purpose

This layer is what users write. It turns the native model into a small vocabulary of browsers, contexts, pages, locators, actions, expectations, and events, with the following properties:

- No protocol knowledge.
- `Scope` only where something with a lifecycle is acquired.
- One deadline per call.
- Errors that say what happened.

Excerpts name each operation's own module error (`PageError`, `LocatorError`). Like every operation, they also include `TargetGone | Timeout`, which the excerpts spell out only where it matters.

## Conventions

The principles (docs/design.md), as they apply to this layer, written the way Effect's own modules are. The reasons live there; these are the rules.

**Modules**
- **Modules are namespaces.** The package exports each module as one, as Effect does: `import { Browser, Download, Page } from "@usestrider/browser"`. Types are written `Page.Page`, `Download.Download`, and `Locator.Locator`, like `Deferred.Deferred`. Inside a module, names are short, because the namespace supplies the context: `UserContext.Options`, `CookieJar.Input`, `PageNavigation.Filter`, `Download.Id`. Access levels keep their full names (`Page.ReadonlyPage`, `OriginStorage.ReadonlyOriginStorage`), as Effect writes `Record.ReadonlyRecord`; a bare `Readonly` would shadow TypeScript's own.
- **Backends and surfaces are subpaths,** each with its own barrel: `@usestrider/browser/chromium`, `/firefox`, `/webkit`, `/bidi`, `/ai`, `/test`, and `/cli`. The Vitest adapter is a package of its own, `@usestrider/vitest`, so `@usestrider/browser` depends on nothing but Effect.
- **Brands are Schemas in the module that owns them,** a Schema value and a type with one name, as Effect's `EntityId` is: `Download.Id`, `UserContext.Id`, `Snapshot.RefId`, `Keyboard.Key`. Values with no single owner have small modules of their own: `Url` (`Url.Url`, `Url.Pattern`, `Url.Origin`, `Url.Site`), `FilePath` (`Local`, `Remote`), `Pixels` (`Css`, `Device`), `AriaRole`, and `MonotonicInstant`. URLs are stored as strings, as Effect's own `HttpClientRequest.url` is, because a `URL` object can be changed in place and compares by reference; `effect/http`'s `Url` module is how one is changed (`Url.fromString(url)`, its setters, then `href`). A file that imports both `Url` modules aliases one.

**Members**
- **If it doesn't have to be a function, it isn't one** (principle 12).
  - Nothing to configure: a value. That is an `Effect` for operations (`page.title`, `locator.count`, `tab.inspect`, `context.newPage`) or a plain property for pure derivations (`locator.first`).
  - Settings: a trailing `options?: … | undefined`, as Effect's `handle.kill(options?)` and `client.get(url, options?)` take them. Every action has checks you can adjust, so actions are calls: `button.click()`, `button.click({ button: "right" })`, `page.goto(url, { waitUntil: "load" })`. Reads stay values.
- **`With` means "with a function",** as in Effect's `zipWith(that, f)` and `scopedWith(f)`: `Route.continueWith(change)`. It never means "with options".
- **Handles get members; cross-cutting settings are dual combinators** that work data-first and in `pipe`, each backed by a `Context.Reference`: `Deadline.within`, `Deadline.withDefaultBudget`, `Diagnostics.withPreset`, `Expect.withChecks`, and `Page.withUserGesture`, as in `button.click().pipe(Deadline.within("5 seconds"))`. Option bags hold only what is specific to one operation.
- **Services have module-level accessors,** as `HttpClient.get` uses the `HttpClient` in context: `Browser.newPage(options?)` and `Browser.newContext(options?)` use the `Browser` in context. Code that already holds a `Browser` uses its members, which do the same.
- **Layers are named `layer…`:** `Chromium.layer(options)`, `Chromium.layerConfig(config)`, `Chromium.layerConnect(endpoint, options?)`, `WebKit.layerAttach(endpoint)`, `Bidi.layerConnect(endpoint)`, and `Browser.layerTest(timeline)`.
- **Events are modules, not members.** `Download.next(page)` subscribes, and the action that causes the download comes on the next line (State and events).

**Lifetimes**
- **Anything with a lifecycle requires `Scope`:** contexts, pages, access upgrades, handles, capability handles, and every declaration (routes, dialog and file-chooser handlers, init scripts, overrides, grants and denials, clocks). Values with no remote lifetime (locators, snapshots, captured bodies, storage state) need none. Seeing an event acquires nothing: a popup belongs to the scope that acquired its opener, and a download's file to its context.
- **Every scoped acquisition returns a handle,** never `void`, with an idempotent `remove` and, where useful, state such as `hits: Watchable<number>`. Releasing early (`page.close()`, `remove`) makes the finalizer a no-op.
- **No public fibers, and no writable `Deferred`s or `Ref`s.** The library never forks for you; fork your own consumers with `Effect.forkScoped`. A latched result is handed out as an `Effect` that reads it.
- **No platform services at call sites.** They appear only in the launch and connect layers, so `Scope` (and `Browser`, for the accessors) is all an ordinary call site requires.

**Values and types**
- **Immutable by default.** Handles, locators, snapshots, events, and errors are immutable. Anything that can change is read through an `Effect` or a `Watchable` (`page.url`, `page.title`, `browser.capabilities`, page lists, held access), so it can't go stale in a variable. A plain field on a live handle must be fixed for the handle's lifetime and say why in its JSDoc; ids, `closed`, and sub-handles bound to their parent (`keyboard`, `mouse`, `clock`, `cookies`) are exempt.
- **Data that crosses a boundary is a Schema,** as `LLMS.md` asks ("all validation and domain modeling in Effect is done with `Schema`"). Events that are data (`NetworkRequest`, `NetworkResponse`, `ConsoleMessage`, `UncaughtException`, `PageNavigation`, `AutoResolution`, `DialogClose`, `NetworkConnection.Frame`), states (`Page.Status`, `Page.FrameTree`, `Download.Status`), cookies, snapshot trees, storage state, diagnostics, and every error are Schemas. The CLI's RPC, MCP results, `--json` output, history exports, and trace attachments encode them without hand-written serializers. Live handles (pages, locators, downloads) stay interfaces.
- **Brand liberally** (principle 14). Outputs are always branded. Inputs require the brand only where two meanings could be confused (`FileInput.local` / `FileInput.remote`, CSS vs device pixels); elsewhere a plain string is parsed at the boundary and fails at once if it is bad (`goto(url)`, `route(pattern)`). Tokens (ids, refs, generations, registration handles) are accepted only in branded form, and are checked against their origin when used.
- **Unions of valid models; `Option` for what's truly optional** (principle 15). Optional inputs are written `?: T | undefined`, as Effect writes them, so callers under `exactOptionalPropertyTypes` can pass `undefined`. Mutually exclusive inputs are unions: a cookie's scope is a URL *or* a domain and path. A caller never writes `_tag`: a choice that carries no data is a string (`area: "fullPage"`), and one that does is told by its keys (`scope: { url }` or `scope: { domain, path }`). Outputs keep `_tag`, for matching.
- **Access is typed.** `ObservedPage` ⊂ `ReadonlyPage` ⊂ `Page`, like `ReadonlyArray` ⊂ `Array`; contexts have two levels. `.inspect` and `.control` are the only way up, because access is a grant held by a `Scope`. A helper that only reads takes a `Page.ReadonlyPage`, and calling an action on a page you may only inspect is a compile error. A subtype never changes what an inherited member does.
- **Every handle is identified, pipeable, and inspectable.** Each public type has a string TypeId (`"~@usestrider/browser/Page"`), and each module a kind guard (`Page.isPage`, `Locator.isLocator`, `Download.isDownload`). Guards identify kinds, never access: `Page.isPage` narrows to `ObservedPage`. Handles are `Pipeable`, so `page.pipe(Expect.toHaveURL(…))` works, and `Inspectable`, so logging one shows a description rendered under the diagnostics preset.
- **Locators are values,** resolved again on every attempt. The one exception is a ref (`snapshot.ref(id)`), which is pinned to one node and fails with `StaleRef` rather than rebinding.

**Errors**
- **One error per module, with its detail in a `reason`** (principle 10), as `HttpClientError`, `SocketError`, and `AiError` are built. An operation fails with its module's error (`Locator.LocatorError`, `Page.PageError`, `Download.DownloadError`, `Declaration.DeclarationError`), and recovery matches the reason: `Effect.catchReason("LocatorError", "StrictViolation", …)`.
- **Reasons are classes.** Each is a `Schema.Error` with a `_tag`, its own fields, and a `hint`. A reason that belongs to one module is declared there (`Locator.StrictViolation`, `PageNavigation.NavigationFailed`); reasons several modules share live in `Reason` (`InvalidInput`, `NotPermitted`, `Unsupported`, `BackendFailure`, `EvaluationThrown`, `NotSerializable`). The module error derives its `message` from the reason, lifts the reason's `cause`, carries the `Diagnostics` envelope, and has a guard (`Locator.isLocatorError`).
- **Two errors cross every module:** `Target.TargetGone` and `Deadline.Timeout`, as Effect keeps `Cause.TimeoutError` outside any one module. Event streams add `Subscription.EventOverflow`.
- **A backend's detail is the failure's `cause`.** `Reason.BackendFailure` carries the browser's own error (`Protocol.ProtocolError`) as `cause`, with its code and message, so this layer never knows a backend's codes.
- **Every reason carries a hint,** shown in the rendered message:
  - `NotPermitted`: "call `.control` on this page"
  - `StaleRef`: "refs end with their document; use a locator or take a new snapshot"
  - `Unsupported`: "supported on: chromium (CDP)"
  - `StrictViolation`: "2 matches; try `getByRole('button', { name: 'Save' })`"
  - `Timeout` awaiting a `next`: "waited for a download; a download came 12 ms before Download.next subscribed; call Download.next before the action that causes it"

**Names**
- **Spec names first, then Effect's types.** `UserContext` is the spec's and BiDi's term, and it avoids Effect's `Context`. Where Effect has the type, we use it: `Headers`, `HttpMethod`, `HttpServerResponse`, `HttpClientRequest`, and `HttpIncomingMessage` from `effect/http`; `DateTime.DateTime.Input`; `Duration.Input`; and `Config`. A module name gets a prefix only where a bare one would clash with the DOM (`FileInput`, `BrowserWorker`, `ConsoleMessage`) or with Effect (`PageClock`). Long, explicit names are fine.
- **Names encode behavior** (principle 18):

  | Form | Meaning | Examples |
  |---|---|---|
  | verb, called | acts on the page, once | `click()`, `fill(value)`, `goto(url)`, `route(pattern, handler)` |
  | `read*`, `is*`, nouns | one-shot read; no waiting, no retry | `readText`, `isVisible`, `title`, `count`, `ConsoleMessage.history` |
  | `Watchable` members | state: read now, watch, `waitFor` | `status`, `url`, `download.status` |
  | `Expect.to*` | retries until the deadline | `Expect.toHaveText` |
  | `next`, `stream` | subscribe to an event type from now on | `Download.next(page)`, `NetworkRequest.stream(page)` |
  | `handle` | a scoped handler that decides an obligation | `Dialog.handle(page, Dialog.acceptAll)` |
  | `new*` | creates an owned resource | `Browser.newPage()`, `context.newPage`, `Browser.newContext()` |
  | `*With(f)` | the same operation, with a function | `Route.continueWith(change)` |
  | `with*`, `within` (dual) | a cross-cutting setting over any effect | `Deadline.within`, `Diagnostics.withPreset`, `Page.withUserGesture` |
  | `layer*` | a layer that provides a service | `Chromium.layer({ executablePath })`, `Browser.layerTest(timeline)` |
  | `export*`, `Json` | crosses a persistence boundary; carries secrets | `exportStorageState`, `StorageState.Json`, `exportTrace` |

**Behavior**
- **Signatures are checked, not described.** `packages/browser` declares the whole API in the package's real shape and checks it four ways: `tsc --strict` with `exactOptionalPropertyTypes`; Effect's language service, with `effectFnOpportunity` an error as in Effect's own repository; Tstyche type tests, which pin each access rule and requirement channel (an ordinary call site sees only `Browser` and `Scope`); and every JSDoc example, type-checked against the declarations.
- **The reference is generated.** Every declaration carries Effect's JSDoc contract: a description; optional **When to use**, **Details**, and **Gotchas**; titled examples; and `@see`, `@stability`, `@category`, and `@since`. `effect-jsdocs --check`, vendored unchanged from Effect (`pnpm jsdocs`), enforces it. `pnpm api-reference` writes the same dataset effect.website renders Effect's reference from: TypeDoc JSON per module, with a manifest. Until 1.0, everything is `@stability unstable` except what rests on an upstream proposal or an in-flight module, which is `experimental`.
- **Explicit over implicit** (rule 23). Nothing hidden changes behavior or adds waiting: no magic delays, grace periods, or heuristic windows. Every default is stated where its option is declared (`@default` in the JSDoc) and recorded in the operation's span, and no helper changes a default on your behalf. Actionability waiting is each action's documented contract: named checks, adjustable per call, reported in errors.
- **Every effect ends.** Waits run under a deadline, open-ended things are `Stream`s, and lifetime signals (`closed`) are the only exception.
- **One way to do each thing** (principle 22). A convenience exists only at the dominant call site, documented as its expansion: `page.url` is `page.status.map(…)`, `download.finished` is `status.waitFor(…)`, and `Browser.newPage()` is `newContext()` followed by `newPage`. So the accessibility tree alone is `snapshot({ sources: "aria" })`, not a second member, and one element's subtree is `locator.snapshot()`, not a `root` option.
- **One span per operation.** Each user-visible operation opens one span, as `HttpClient` opens one per request, with attributes in OpenTelemetry's style (`browser.operation`, `browser.page.id`, a redacted `url.full`, `error.type`). Everything beneath it is `Effect.fnUntraced`. Protocol commands get child spans only when `Browser.TraceProtocolCommands` is on, because they are a hot path. `Browser.SpanNameGenerator` and `Browser.TracerDisabledWhen` rename or suppress spans. A malformed browser-reported URL also emits a warning and a `browser.url.malformed` event on its own short-lived span, using the logger, tracer and settings captured when the connection opens. Both settings receive that diagnostic name with a Browser target; suppression skips its span and event but keeps the warning. `browser.operation` is the original operation or diagnostic name, independent of the generated span name. The warning annotation, span attribute and event use `browser.url.reported`, shown as `Diagnostics.CurrentPreset` allows: `REDACTED` under default strict, the exact browser string under local.
- **Reusable functions are `Effect.fn`.** Call sites write `Effect.fn("name")(function*(page: Page.Page) { … })`, never a function that returns `Effect.gen`; the language service rejects the latter. The library's own internals use `Effect.fnUntraced`.

## Top data models

```ts
// Page
interface ObservedPage extends Pipeable, Equal.Equal, Inspectable {   // state and events only
  readonly id: Target.NavigableId
  readonly status: Watchable.Watchable<Status>          // one consistent snapshot; ends with Closed{reason}
  readonly url: Watchable.Watchable<Url.Url>            // status.map(…): derived from the same source
  readonly frames: Watchable.Watchable<FrameTree>
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.ObservedBrowserWorker>>   // dedicated workers; a Page narrows to BrowserWorker
  readonly closed: Effect<Target.CloseReason>           // lifetime signal: waits as long as the page lives
  readonly inspect: Effect<ReadonlyPage, PageError, Scope>   // installs the utility world; page stays open
  readonly control: Effect<Page, PageError, Scope>           // access lasts for the scope; page stays open
}
interface ReadonlyPage extends ObservedPage { /* locators, reads, snapshots, screenshots — see Pages */ }
interface Page extends ReadonlyPage { /* input, navigation, main-world evaluation, declarations */ }

const Status = Schema.Union([
  Schema.TaggedStruct("Open", { url: Url.Url, document: DocumentStatus, prompt: Schema.Option(Prompt) }),
  Schema.TaggedStruct("Closed", { reason: Target.CloseReason })
])
const DocumentStatus = Schema.Struct({
  id: Target.DocumentId,
  readiness: Schema.Literals(["loading", "interactive", "complete"]),
  lifecycle: Schema.Literals(["active", "suspended"])
})

// PageNavigation: the success value of goto, reload, back and forward; also an event module
// url: where the page went, after redirects, or the URL a same-document navigation set
// page and frame (in every variant, left out below): the page it happened in, and the navigable, the page's own id or a frame's
// next, stream and history take a page or a context, whose subscription takes every page in it, including pages opened later
const PageNavigation = Schema.Union([
  Schema.TaggedStruct("Committed", {                    // 404/500 is still a commit; response is None for about:blank, data:, blob:
    id: Id, url: Url.Url, document: Target.DocumentId, response: Schema.Option(NetworkResponse.NetworkResponse) }),
  Schema.TaggedStruct("SameDocument", {
    id: Id, url: Url.Url, document: Target.DocumentId, via: Schema.Literals(["fragment", "historyApi", "intercepted"]) }),
  Schema.TaggedStruct("Restored", { id: Id, url: Url.Url, document: Target.DocumentId }),    // back/forward cache
  Schema.TaggedStruct("Activated", { id: Id, url: Url.Url, document: Target.DocumentId }),   // prerender activation is not implemented
  Schema.TaggedStruct("BecameDownload", { id: Id, url: Url.Url }),                          // only from goto with accept
  Schema.TaggedStruct("NoContent", { id: Id, url: Url.Url, response: Schema.Option(NetworkResponse.NetworkResponse) })   // likewise
])

// PageLifecycle: an event module on a page or a context, one event for each change that Page.frames, status and closed
// only show as their latest value. page and frame in every variant; frames: "main" | "all" decides whose loads match
const PageLifecycle = Schema.Union([
  Schema.TaggedStruct("FrameAdded", { parent: Target.NavigableId }),
  Schema.TaggedStruct("FrameRemoved", {}),                                                   // one for each nested frame too
  Schema.TaggedStruct("DomContentLoaded", { document: Target.DocumentId, url: Url.Url }),
  Schema.TaggedStruct("Loaded", { document: Target.DocumentId, url: Url.Url }),
  Schema.TaggedStruct("Closed", { reason: Target.CloseReason })                             // before a context's stream ends
])

// NetworkResponse: immutable; one redirect hop. NetworkRequest is its request-side twin
class NetworkResponse extends Schema.Class<NetworkResponse>("@usestrider/browser/NetworkResponse")({
  hop: NetworkRequest.HopId,
  url: Url.Url,
  status: StatusCode,                                   // a branded Int from 100 to 599, so it goes wherever Effect HTTP expects a status
                                                        // as the response came: the server's, a revalidation's 304 included (servedBy network), or a route's or service worker's own; on Chromium, a page's response reported before the server's status keeps the browser's
  statusText: Schema.String,                            // the reason phrase; empty for HTTP/2 and later
  httpVersion: Schema.Option(Schema.String),            // http/1.1, h2…; None on WebKit, which says it only at the end
  serverAddress: Schema.Option(ServerAddress),          // { ip, port }; None on WebKit, which says it only at the end, and on Firefox
  securityDetails: Schema.Option(SecurityDetails),      // TLS protocol, subjectName, issuer, validFrom, validTo (each an Option); None for plain HTTP and on Firefox
  headers: Schema.Headers,                              // Effect's Headers; classified values are redacted
  headerFields: Schema.Array(NetworkRequest.HeaderField), // { name, value } per field, in the order and grouping the browser reports
  servedBy: ServedBy,                                   // network, cache, serviceWorker, cacheOrServiceWorker, route
  at: MonotonicInstant.MonotonicInstant
}) {}
interface CapturedResponse<B> extends NetworkResponse, HttpIncomingMessage<ResponseError> {   // owned bytes, readable with Effect's decoders
  readonly body: B                                      // what the subscription's body decoder produced
}
interface StreamedResponse extends NetworkResponse {   // delivered on arrival, given body: "stream"
  readonly body: Stream<Uint8Array, ResponseError>      // readable while the subscription's scope is open
}
declare const BodyLimit: Context.Reference<ByteSize>   // the largest body a subscription collects; 10 MiB unless set with withBodyLimit

// Snapshot: the tree is data; the refs are bound to the page it came from
class Data extends Schema.Class<Data>("@usestrider/browser/Snapshot/Data")({
  document: Target.DocumentId,
  generation: Generation,
  root: Node,
  text: Schema.String                                   // the YAML rendering agents already read, plus evidence tags for inferred nodes
}) {}
interface Snapshot<L extends Locator.ReadonlyLocator = Locator.ReadonlyLocator> extends Data {   // L follows the page's access
  readonly refs: ReadonlyMap<RefId, Node>               // already branded
  ref(id: RefId): L                                     // pinned to one node, never rebound; acting fails with StaleRef once the document or generation moves on
  diff(previous: Snapshot): Effect<Diff, SnapshotError> // explicit; fails if the documents differ
}
interface Node {
  readonly ref: Option<RefId>                           // same node, same ref within a document generation
  readonly role:                                        // where the role came from is always visible
    | { readonly _tag: "Aria"; readonly role: AriaRole.AriaRole }
    | { readonly _tag: "Inferred"; readonly role: "clickable" | "editable" | "focusable"; readonly evidence: NonEmptyReadonlyArray<InteractivityEvidence> }
  readonly name:
    | { readonly _tag: "Accessible"; readonly value: string }
    | { readonly _tag: "Inferred"; readonly value: string; readonly from: "text" | "title" | "placeholder" | "alt" | "nearbyLabel" }
    | { readonly _tag: "None" }
  readonly states: ReadonlySet<"checked" | "checked=mixed" | "expanded" | "selected" | "disabled" | "focused" | "pressed" | "pressed=mixed" | "invalid">   // rendered as named: [checked=mixed]
  readonly level?: number | undefined                    // a heading's, or an aria-level list item's, row's or tree item's: [level=2]
  readonly validationMessage: Option<string>
  readonly children: ReadonlyArray<Node>
}
// Native constraint invalidity is read only when willValidate is true. Invalid controls carry invalid
// and validationMessage (rendered as [validationMessage="…"]); other nodes carry None. Reading never
// triggers validation or changes focus. Current invalidity does not prove a submission attempt.
// Diffs include message-only changes as well as invalidity clearing.
// InteractivityEvidence: "clickListener" | "cursorPointer" | "tabindex" | "contentEditable" | "onclickAttribute" | "password"
// Diff: added, removed (refs), changed, text
```

`Page.Page`, `Locator.Locator`, `UserContext.UserContext`, and the other model handles are `Equal`/`Hash` by identity (CONCEPTS.md §1). A `ReadonlyPage` and a `Page` for the same tab are equal, because identity is the tab and not the access level.

## Modules and backends

One package with subpath exports and a single version, the same model Effect v4 uses. Backends are imports, not option values, so only the protocol code you import is loaded:

```ts
import { Browser, Expect, Page } from "@usestrider/browser"    // API modules: types, services, combinators
import { Chromium } from "@usestrider/browser/chromium"        // CDP backend
import { Firefox } from "@usestrider/browser/firefox"          // BiDi backend
import { WebKit } from "@usestrider/browser/webkit"            // stock WebKit: launched (MiniBrowser), attached (WebKitGTK, WPE)
import { Bidi } from "@usestrider/browser/bidi"                // any BiDi endpoint (Safari Technology Preview, remote grids)
import { TestRun } from "@usestrider/browser/test"             // runner-agnostic test support
import { VitestBrowser } from "@usestrider/vitest"               // the Vitest adapter, a package of its own; peer dependency: vitest 5
import { BrowserToolkit, CapturePolicy } from "@usestrider/browser/ai"   // builds on effect/ai
// the package's bin is the CLI (CLI.md); @usestrider/browser/cli has only what `strider run` provides to segments
import * as Cdp from "@usestrider/browser/cdp"                 // raw generated L0 commands, for power users

// Chromium (and Firefox: the same three, whose layer and layerConfig also need Socket.WebSocketConstructor;
// WebKit: layer, layerConfig, layerAttach; Bidi: layerConnect)
declare const layer: (options: Browser.LaunchOptions) =>   // the executable it names, headless, temporary profile
  Layer<Browser.Browser, Browser.BrowserError, ChildProcessSpawner | FileSystem>
declare const layerConfig: (options: Config.Wrap<Browser.LaunchOptions>) =>   // e.g. the executable path from each machine's environment
  Layer<Browser.Browser, Browser.BrowserError | Config.ConfigError, ChildProcessSpawner | FileSystem>
declare const layerConnect: (endpoint: Url.Url | string, options?: Browser.ConnectOptions | undefined) =>
  Layer<Browser.Browser, Browser.BrowserError, Socket.WebSocketConstructor>
// Firefox's layer and layerConfig take Firefox.LaunchOptions: Browser.LaunchOptions, and
//   readonly prefs?: Readonly<Record<string, string | number | boolean>> | undefined   // written to user.js last, over the profile's and Strider's own

// Browser
interface LaunchOptions {
  readonly executablePath: FilePath.Local | string     // absolute; required, and nothing is looked up
  readonly headless?: boolean | undefined               // default true; a headless page reports a fine pointer with hover
  readonly args?: ReadonlyArray<string> | undefined
  readonly profile?: LaunchProfile.LaunchProfile | undefined    // default LaunchProfile.automation
  readonly userDataDir?: FilePath.Local | string | undefined    // a profile directory you own; never deleted
  readonly temporaryDirectory?: FilePath.Local | string | undefined    // absolute; where the temporary profile is made
  readonly env?: Readonly<Record<string, string | undefined>> | undefined   // the process's whole environment; default the launching process's
  readonly defaultContext?: UserContext.Options | undefined     // the default context's options, for the connection's life
}

// LaunchProfile: a value you can inspect; the actual args and prefs are recorded in the launch span and trace
class LaunchProfile extends Schema.Class<LaunchProfile>("@usestrider/browser/LaunchProfile")({
  name: Schema.Literals(["stock", "automation", "concurrent"]),
  args: Schema.Array(Schema.String),
  prefs: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
}) {}
declare const stock: LaunchProfile                       // the browser's own defaults; nothing added
declare const automation: LaunchProfile                  // first-run, sync and update prompts off; Chromium new-surface captures; and Firefox's new-tab preloading and JSON viewer off, so a JSON response is the document served, and its new pages opened as windows, so a page behind a popup keeps rendering
declare const concurrent: LaunchProfile                  // automation, plus background-timer and renderer throttling off, for many pages at once

program.pipe(Effect.provide(Chromium.layer({ executablePath: "/usr/bin/chromium" })))
program.pipe(Effect.provide(Chromium.layerConfig({ executablePath: Config.String("CHROMIUM_PATH") })))   // each machine says
```

- Chromium's automation and concurrent profiles hide infobars, so Chrome for Testing's "automated testing only" bar does not shrink a new window's page area, and enable `CDPScreenshotNewSurface`, which requests repaint on a new surface for captures. Capture can drive rendering and is not guaranteed to be unobservable to the page. Concurrent includes automation and adds background timer/renderer throttling switches. Stock adds nothing, and a caller-created profile's own arguments replace the named preset's arguments. Attached browsers are unchanged.
- **A headless launch reports a fine pointer with hover.** Headless Chromium and Firefox have no pointing device, so their pages would match `(hover: none)` and `(pointer: none)` although Strider drives them with a mouse. With `headless`, whatever the profile, `stock` included, Chromium gets `--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4` right after `--headless` and before the caller's `args`, so a caller's own `--blink-settings` wins; Firefox gets `ui.primaryPointerCapabilities` and `ui.allPointerCapabilities` set to 6 in `user.js`, unless the profile sets them or the launch's `prefs` do. A page then matches `(hover: hover)`, `(any-hover: hover)`, `(pointer: fine)`, and `(any-pointer: fine)`, as it does with a window, which reports the machine's own devices. Chromium's mobile touch emulation still overrides it with `(hover: none)` and `(pointer: coarse)`. In a profile directory you keep, Firefox saves the preferences a launch writes, these two pointer preferences included, into the directory's `prefs.js`, so a later launch in that directory keeps them, a launch with a window too. Attached browsers are unchanged.

- **Firefox takes preferences at launch.** `Firefox.layer`'s `prefs` are written to the profile's `user.js` after the launch profile's preferences and Strider's own (the headless pointer, `network.proxy.allow_hijacking_localhost`, and `dom.testing.testutils.enabled`), so the caller's value wins; overriding one of Strider's turns off what it gives, as `dom.testing.testutils.enabled: false` does `Page.collectGarbage`. Chromium and WebKit have no such option. In a profile directory you keep, Firefox saves them into its `prefs.js`, as it does the rest of a launch's preferences.

- **A launch names its browser's executable, and the library never looks for or installs one.** `executablePath` is required, so `Chromium.layer({})` doesn't compile, and it must be absolute: a relative path depends on the working directory and a bare command name on `PATH`, so either fails with `InvalidInput`. There are no channels, because no table of install locations is right on every system: NixOS, Snap, Flatpak, and the open-source Chromium are never where it says, and Firefox's channels share their install paths. Install a browser as you would any program (an operating system's package, a vendor's installer, a Nix package): stock browsers only, none patched for automation. A path where nothing is fails with `ExecutableNotFound{searched}`.
- **`strider browsers` finds the paths, for a person or an agent, once.** It lists the browsers on the machine, by backend: on `PATH` under the command names browsers install, where Chrome's, Edge's, and Firefox's installers put them, and, on Linux, where WebKitGTK's and WPE's packages put their MiniBrowser, each with the version it prints and where its path leads; a MiniBrowser's version is read from the path it leads to, where that names one, since asking it would open a window. `--json` prints the same as data. It runs nothing but `--version`, and the library never calls it. Code that runs on several machines reads the path from each one's environment with `layerConfig`.
- **No platform packages of our own.** Launching needs only Effect's `ChildProcessSpawner`, `FileSystem`, and `WebSocketConstructor` services, which `@effect/platform-node` and `@effect/platform-bun` provide. `Firefox.layer` needs all three: Firefox has no pipe, so its launcher dials BiDi's WebSocket.
- **Stock WebKit's launch needs a TCP socket.** `WebKit.layer` with WebKitGTK's or WPE's MiniBrowser reaches its inspector server over TCP, at a port it picks, through `SocketConnector` (`@usestrider/browser/protocol`): the shape of Effect's own `effect/socket/SocketConnector` (Effect-TS/effect#8735), provisional until Effect releases it. Node's sockets provide it: `SocketConnector.layer((endpoint) => NodeSocket.makeNet({ host: endpoint.host, port: endpoint.port }))`. Launch also requires Linux with readable `/proc/<spawned-pid>/net/tcp` and `/proc/<spawned-pid>/fd`. Before and after connecting, the spawned process itself must hold the same listening socket; a wrapper must exec MiniBrowser rather than only fork it. Other operating systems and unverifiable ownership refuse launch with `ConnectionFailed`, an explanation, and `WebKit.layerAttach` guidance. A procfs read failure stops ownership attempts and closes any rejected connection, then waits for a child exit event within the remaining launch deadline; if none is observed, refusal retains the original access error. A child exit observed during startup reports `ProcessExited`, with an exit code when available and stderr collected within the same deadline, plus the exec-wrapper requirement and attach alternative. An ordinary readiness timeout retains `ConnectionFailed{stage: "handshake"}`; explicit ownership and access refusals use `stage: "refused"`. Attach remains available with an externally managed inspector HTTP endpoint.
- **Stock WebKit, launched.** The MiniBrowser runs in automation mode, and WebKit's Automation protocol drives it as WebKit's own WebDriver does: pages, trusted input, dialogs, the window's size as the viewport, file inputs. Each context is a browser process of its own. Its window opens where `DISPLAY` or `WAYLAND_DISPLAY` says, since WebKitGTK has no headless mode (`headless: true` is `InvalidInput`). As when attached, the engine and init scripts run in the page's world and `evaluate` is refused; a dialog is `Dialog.Unknown`, with its message (QUIRKS.md, Q206), and the input that opens one returns once it's decided, as everywhere (Q224); a frame locator finds its frame through Automation (Q228). A page another page opens has no opener, so `Popup` refuses to wait for one or to name a page's opener (`popups.opener`, Q212); a context's cookies are those its open pages are sent (`cookies`, `partial`, Q225). A context created with a whole-number `deviceScaleFactor` in its `emulation.viewport` starts its MiniBrowser at that scale (`GDK_SCALE`), so its pages report it as `devicePixelRatio`, their sizes stay in CSS pixels, and screenshots come out in device pixels; the default context takes the scale of `defaultContext`'s viewport the same way, and a new context with none takes the scale of a viewport declared for every context. A viewport without a scale declares the default of 1. A viewport that would be in force at another scale, or a fractional one, is refused under `emulation.viewport.deviceScaleFactor`, for a new context before its process starts. Removing a viewport can't be refused, so a broader one at another scale can come back into force while the context keeps the scale it launched at. History traversal, the locale, the time zone, the user agent, a mobile viewport, touch, keyboard layouts, permissions, downloads, folder uploads (`upload.folders`), screencasts, and PDFs are `Unsupported`. So is closing a page through its `beforeunload` handlers (`close.runBeforeUnload`): WebKit answers leave for every page under automation, as WebDriver dismisses those prompts implicitly, so the prompt never opens and no handler can keep the page. File choosers are reported as on Firefox: the browser cancels each as it opens and reports it through Automation, so the input gets a `cancel` event before any decision, and the files a handler chooses arrive after it (`fileChooser`, `partial`); the input is found by that `cancel` event, and inside a shadow root by the click that opens it, so one inside a closed shadow root that no script opens with `click` or `showPicker` is reported without it, and files for its chooser are refused under `fileChooser`. Files given by path to an input that isn't in the document are refused under `fileChooser.detachedInput`, since Automation makes no node handle for a disconnected element. A page can't store a Blob or File in IndexedDB: the `put` fails with `UnknownError`, since WebKit refuses Blobs in IndexedDB in a private session, which automation always uses ([WebKit bug 156347](https://bugs.webkit.org/show_bug.cgi?id=156347)).
- **Profiles are temporary by default.** A launch acquires a directory with `FileSystem.makeTempDirectoryScoped` before the browser starts, and it is deleted after the browser exits. The profile, downloads, and crash dumps never outlive the `Browser` layer. `temporaryDirectory` names where that directory is made, an absolute path, in place of the system's temporary directory; on stock WebKit it holds every process's profile. `userDataDir` names a directory you own instead: it is created, with its parents, if it isn't there, a relative path taken from the working directory; it is never deleted, and the browser locks it, so one browser uses it at a time, and a launch that sets `temporaryDirectory` too fails with `InvalidInput` before the browser starts. Reusing a login across browsers is storage state, not a shared profile. Once `Chromium.layer` or `Firefox.layer` connects to the browser it launched, closing the layer's scope asks that browser to close and waits up to five seconds for process exit. If it is still running, Strider sends SIGTERM, then SIGKILL five seconds later if it has not exited. A hung browser can take roughly ten seconds to stop, plus process-group cleanup. If startup fails after spawning the browser, cleanup skips the graceful-close wait and uses signals. This best-effort shutdown helps preserve recent storage in a supplied `userDataDir`; crashes and forced termination can still lose writes.
- **`env` replaces the browser's environment.** Without it, the browser inherits the launching process's environment. With it, the browser gets that record and nothing else of the launching process's, so leaving out a variable, such as `DISPLAY`, is passing the environment without it; a variable whose value is `undefined` is left out. Off Windows, unless `coreDumps` is true, the browser starts through `/bin/sh`, which turns core dumps off, so it also gets the variables the shell sets for itself, such as `PWD` and `SHLVL`. Stock WebKit's launch still sets what it needs over it: `WEBKIT_INSPECTOR_SERVER`, the `XDG_DATA_HOME`, `XDG_CACHE_HOME`, and `XDG_CONFIG_HOME` directories inside the profile, with a proxy, the proxy variables, and `GDK_SCALE`, set to the context's device scale factor, 1 unless its viewport gives another.
- **Connecting attaches.** `Chromium.layerConnect` takes the browser's WebSocket URL or its HTTP endpoint (`http://127.0.0.1:9222`), whose `/json/version` names the WebSocket (added to the endpoint's path, keeping its query), asked through the proxy `HTTP_PROXY` or `HTTPS_PROXY` names unless `NO_PROXY` lists the host (the WebSocket itself is connected to directly); `Firefox.layerConnect` takes the remote agent (`ws://127.0.0.1:9222`), adding `/session`; `Bidi.layerConnect` takes any endpoint as given. `options.headers` go with the handshake. The browser, and every page and context the connection didn't create, stay as they were when the layer's scope closes. A BiDi connection ends the session it started then: Firefox allows one session at a time and keeps one after its socket closes, so a connect while another client holds it fails with `ConnectionFailed`. An attached Firefox session leaves file choosers to the browser, since its prompt settings are the whole browser's. Stock WebKit attaches with `WebKit.layerAttach`, through its remote inspector.
- **Stock WebKit attaches for looking.** `WebKit.layerAttach` takes a WebKitGTK or WPE inspector server's HTTP endpoint (`http://127.0.0.1:9333`, as `WEBKIT_INSPECTOR_HTTP_SERVER` names it), whose list names a WebSocket per page, read again every 250 ms for pages that arrive; `options.headers` go with the requests and handshakes. The pages are observed in one default context, and `inspect` and `control` gain access as on the other backends. Its inspector has no `Input`, `Dialog`, `Emulation`, or `Screencast` domain and makes no contexts, pages, or worlds, so input, dialogs, emulation, screencasts, `newContext`, `newPage`, and `evaluate` fail with `Unsupported`, and `evaluateInMainWorld` runs. The locator engine, init scripts, and the library's own reads run in the page's world (QUIRKS.md, Q194). `goto` navigates by script and refuses a fragment of the document shown, which stock WebKit wouldn't report (Q200); `screenshot` is PNG, or JPEG or WebP re-encoded from that PNG in the page; a navigation that downloads ends `BecameDownload` without a `Download` (Q198). `Browser.info` is `WebKit (stock)`, its version `unknown` (Q203). Safari's own inspector, and proxies to it such as ios-webkit-debug-proxy, list their pages another way, which isn't read.
- **Launch and connect fail with `Browser.BrowserError`.** Its reasons are `ExecutableNotFound{searched}`, `ProcessExited{code, stderrTail}`, `IncompatibleRevision`, `ConnectionFailed{stage}`, and `InvalidInput`.
- **Backend layers can carry their known capabilities in their types,** so specialized features need no `Unsupported` case when the backend is chosen in code (P7). The mechanism is still open: a capability-typed `Browser` service, or backend-specific accessors.
- **Launch profiles are values, not hidden flags** (rule 23). `concurrent` changes what pages observe (timer cadence, background rendering), so it is opt-in and visible. No profile disables the back/forward cache, third-party storage partitioning, or popup blocking: the model handles those hazards explicitly.

## Entry points and cross-cutting settings

```ts
// Browser
interface Browser {
  readonly info: Info                                   // fixed for the connection: product, version, protocol, revision
  readonly capabilities: Watchable.Watchable<CapabilitySet>   // refined as probes complete
  newContext(options?: UserContext.Options | undefined): Effect<UserContext.UserContext, UserContext.UserContextError | Timeout, Scope>   // owned; removed when the scope closes
  newPage(options?: UserContext.Options | undefined): Effect<Page.Page, Page.PageError | TargetGone | Timeout, Scope>   // a fresh context + page, released together
  readonly pages: Watchable.Watchable<ReadonlyArray<Page.ObservedPage>>   // attach mode: what exists, and changes
  readonly defaultContext: UserContext.ObservedUserContext   // fixed: exists for the whole connection
  readonly contexts: Watchable.Watchable<ReadonlyArray<UserContext.ObservedUserContext>>   // default first, then in the order added
  readonly closed: Effect<Target.CloseReason>             // waits while the connection lives: BrowserClosed or ConnectionLost
  readonly isConnected: Effect<boolean>                  // false once closed has completed
  readonly close: Effect<void, BrowserError | Timeout>   // ends the browser for every client, launched or attached; Unsupported on stock WebKit
}
declare const Browser: Context.Service<Browser, Browser>  // provided by a backend layer (Chromium.layer(options), …)
declare const newPage: (options?: UserContext.Options | undefined) => Effect<Page.Page, Page.PageError, Browser | Scope>
declare const newContext: (options?: UserContext.Options | undefined) => Effect<UserContext.UserContext, UserContext.UserContextError, Browser | Scope>

// Deadline: dual combinators over any effect
declare const within: Dual<Duration.Input>              // one deadline for everything inside, shared; nesting can only shorten it
declare const withDefaultBudget: Dual<Duration.Input>   // what an operation gets when no deadline encloses it; 30 seconds unless set
declare const remaining: Effect<Option<Duration>>       // time left before the enclosing deadline
declare const CurrentDeadline: Context.Reference<Option<MonotonicInstant>>   // read freely; set only through within
declare const DefaultBudget: Context.Reference<Duration>   // withDefaultBudget is Effect.provideService on this reference

// Operation: a program's own operations, kept as the library's are
declare const named: {                                  // the primitive, as Effect.withSpan; dual
  (name: string, options?: Options | undefined): <A, E, R>(self: Effect<A, E, R>) => Effect<A, E, Exclude<R, Current>>
}
declare const fn: (name: string, options?: Options | undefined) => Fn   // Effect.fn's shape: named around the body, the pipeables around that
declare const markSent: Effect<void, never, Current>    // a side effect of the program's own may have happened
declare const observe: (value: unknown) => Effect<void, never, Current>   // why it isn't done yet: the Timeout's history
declare const bound: <A, E, R>(self: Effect<A, E, R>) => Effect<A, E | Deadline.Timeout, R | Current>   // a wait of its own, ended at the deadline
class Current extends Context.Service<Current, Operation>()("@usestrider/browser/Operation/Current") {}   // provided only by fn and named
interface Operation { readonly name: string; readonly id: Diagnostics.OperationId }
interface Options { readonly attributes?: Readonly<Record<string, unknown>> | undefined }   // the span's; a url.full is also the Timeout's url

// Diagnostics
declare const withPreset: Dual<"local" | "strict">      // how Redactable values, span URLs, and a Timeout's url render inside; "strict" unless set
declare const CurrentPreset: Context.Reference<"local" | "strict">
// Dual<X> = { (x: X): <A, E, R>(self: Effect<A, E, R>) => Effect<A, E, R>; <A, E, R>(self: Effect<A, E, R>, x: X): Effect<A, E, R> }

// UserContext
interface ObservedUserContext {                         // a context we don't control, e.g. the default context when attached
  readonly id: Id
  readonly pages: Watchable.Watchable<ReadonlyArray<Page.ObservedPage>>
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.ObservedBrowserWorker>>   // shared and service workers
  readonly closed: Effect<Target.CloseReason>
  readonly control: Effect<UserContext, UserContextError, Scope>   // explicit; reading storage needs it too
}
interface UserContext extends ObservedUserContext {     // two levels only: reads happen on pages
  readonly newPage: Effect<Page.Page, Page.PageError | TargetGone | Timeout, Scope>   // closed with its unsolicited popups when the scope closes
  readonly pages: Watchable.Watchable<ReadonlyArray<Page.Page>>
  readonly workers: Watchable.Watchable<ReadonlyArray<BrowserWorker.BrowserWorker>>
  readonly cookies: CookieJar.CookieJar                 // a sub-handle bound to the context (Storage, below)
  readonly setStorageState: (state: StorageState.StorageState) => Effect<void, UserContextError | TargetGone | Deadline.Timeout>
  readonly exportStorageState: Effect<StorageState.StorageState, UserContextError | TargetGone | Timeout>   // values Redacted in memory
  readonly clock: PageClock.PageClock                   // context-wide timeline (opt-in)
  route<E, R, P extends Route.Phase = "request">(pattern: Url.Filter, handler: Route.Handler<E, R, NoInfer<P>>, options: Route.Options<P> & { readonly phase: P }): Effect<Route.Registration, Route.RouteError | TargetGone | Timeout, Scope | R>
  route<E, R>(pattern: Url.Filter, handler: Route.Handler<E, R>, options?: Route.Options | undefined): Effect<Route.Registration, Route.RouteError | TargetGone | Timeout, Scope | R>
  route<E, R, P extends Route.Phase = "request">(pattern: Url.Filter, handler: Route.Handler<E, R, NoInfer<P> | "request">, options?: Route.Options<P> | undefined): Effect<Route.Registration, Route.RouteError | TargetGone | Timeout, Scope | R>   // asked after the page's own
  // Script routing: shared 16 MiB; effective capacity 14 mocks or 7 proxies (mocks + 2 * proxies <= 14).
  routeWebSocket<E, R>(pattern: Url.Pattern | string, handler: (connection: WebSocketRoute.Connection) => Effect<void, E, R>, options: WebSocketRoute.Options): Effect<WebSocketRoute.Registration, WebSocketRoute.WebSocketRouteError | TargetGone | Timeout, Scope | R>
  observeWebSockets(options: WebSocketObservation.Options): Effect<WebSocketObservation.Registration, WebSocketObservation.WebSocketObservationError | TargetGone | Timeout, Scope> // every page's sockets become NetworkConnections, reported by a page script
  exposeBinding<A extends ReadonlyArray<unknown>, B, E, R>(name: string, schemas: Binding.Schemas<A, B>, handler: Binding.Handler<A, B, E, R>): Effect<Binding.Registration, Binding.BindingError | TargetGone | Timeout, Scope | R> // window[name](...) in every page and frame of the context
  addInitScript(script: InitScript.Source, options?: InitScript.Options | undefined): Effect<InitScript.InitScript, DeclarationError | TargetGone | Timeout, Scope>
  emulate(settings: Emulation.Emulation): Effect<Registration, DeclarationError | TargetGone | Timeout, Scope>
  grant(permissions: ReadonlyArray<Permission>, options?: GrantOptions | undefined): Effect<Registration, DeclarationError | TargetGone | Timeout, Scope>   // default every origin (not on Firefox); ANDed with Permissions Policy
  deny(permissions: ReadonlyArray<Permission>, options?: GrantOptions | undefined): Effect<Registration, DeclarationError | TargetGone | Timeout, Scope>    // the named permissions denied; same origins and limits as grant
}

interface Options {                                      // UserContext.Options; an unset option keeps the browser's own value unless a default is stated
  readonly acceptInsecureCerts?: boolean | undefined     // default false; not attached WebKit, nor a reclaimable Chromium context; creation-only, explicit values refused on reclaim
  readonly clientCertificates?: ReadonlyArray<{          // default none, and no proxy; Chromium and launched Firefox; not with proxy or a reclaimable context
    readonly origin: string                              // HTTPS origin: scheme, hostname and effective port
    readonly cert?: Uint8Array | undefined               // PEM, with key; or pfx alone
    readonly key?: Redacted<Uint8Array> | undefined
    readonly pfx?: Redacted<Uint8Array> | undefined
    readonly passphrase?: Redacted<string> | undefined
  }> | undefined                                         // loaded at creation (InvalidInput); a per-context loopback proxy presents them
  readonly proxy?: {
    readonly server: string                              // HTTP URL or host:port, default port 80; no userinfo, path, query or fragment
    readonly bypass?: ReadonlyArray<string> | undefined  // default []; hostnames or IP addresses, using native host matching
    readonly credentials?: { readonly username: string; readonly password: Redacted<string> } | undefined // default none
  } | undefined                                          // default existing browser proxy settings
  readonly httpCredentials?: {
    readonly origin?: string | undefined                 // HTTP(S) origin; default any website origin
    readonly username: string
    readonly password: Redacted<string>
  } | undefined                                          // default none; user auth routes take precedence; one attempt across a request and its redirect chain; never proxy challenges; Chromium/Firefox, WebKit refuses
  readonly storageStateTracking?: boolean | undefined   // default false; creation-only, enables setStorageState
  readonly storageState?: StorageState.StorageState | undefined   // decoded with StorageState.Json
  readonly dialogs?: "dismiss" | "accept" | "leaveOpen" | undefined   // decision when no handler claims a dialog; default "dismiss"
  readonly focus?: "system" | "emulated" | undefined    // default "emulated" on Chromium, "system" on Firefox and WebKit; "emulated" makes every page report focus, and keeps a page behind a popup rendering on Chromium (owned contexts only)
  readonly bypassCSP?: boolean | undefined              // default false; true runs what pages' Content Security Policy forbids, in every frame, for the context's life; Chromium only, Firefox and WebKit refuse it
  readonly baseURL?: Url.Url | string | undefined       // default none; relative goto URLs, and patterns not starting with * or a scheme (route, routeWebSocket with ws:/wss:, HAR url, event filters), resolve against it
  readonly eventLog?: number | undefined                // retained events per module and page, for history; default 100, 0 keeps none
  readonly downloads?: "temporary" | "deny" | { readonly directory: string } | undefined   // default "temporary": a directory made for the context and removed after it
  readonly emulation?: Emulation.Emulation | undefined  // held for the context's life: emulate(...) without a scope
  readonly permissions?: ReadonlyArray<Permission> | undefined   // granted for the context's life, every origin: grant(...) without a scope
}

// Emulation: what a declaration overrides while it lives; unset fields are untouched
interface Emulation {
  readonly extraHTTPHeaders?: Readonly<Record<string, string>> | undefined
  readonly viewport?: Viewport | undefined              // CSS pixels; deviceScaleFactor default 1, mobile default false
  readonly userAgent?: string | undefined
  readonly clientHints?: ClientHints | undefined        // platform, mobile; platformVersion, architecture, model default ""; needs userAgent; Chromium only
  readonly locale?: Locale | string | undefined         // BCP 47
  readonly timezone?: TimeZoneId | string | undefined   // an IANA name (tzdata 2026c, links too) or a UTC offset, +10:00 or GMT+10:00
  readonly geolocation?: Geolocation | "unavailable" | undefined
  readonly media?: Media | undefined                    // type, colorScheme, reducedMotion, forcedColors, contrast
  readonly network?: NetworkConditions | "offline" | undefined   // bytes per second, plus latency
  readonly cpuSlowdown?: number | undefined             // a factor; CDP only
  readonly javaScript?: "enabled" | "disabled" | undefined
  readonly touch?: boolean | undefined
}
```

- **A program's own operations are kept as the library's are.** `Operation.fn("checkout")` makes each call one operation: it reads the deadline in force once, opens a span named `checkout` (through `Browser.SpanNameGenerator` and `TracerDisabledWhen`, as every library span), and keeps a record. Every library operation inside it, and every operation of the program's, is a step of it: when the step ends, it joins the record's steps, and the record's dispatch moves as far as the step's went, a step that sent and succeeded counting as acknowledged. An event wait awaited inside it is a step too. A `Timeout` that leaves it is its own (Errors as users see them). `markSent`, `observe`, and `bound` write the record, and compile only where `Operation.Current` is provided: inside `fn` or `named`, or in a helper that says so in its requirements. A handler's decision runs as an operation of its own, under its budget, never as a step of the operation that registered it. `Browser.Operation` is something else: what `SpanNameGenerator` is given, naming a span's operation.
- **What a connection controls.** A page it created, or a page in a context it created, is controlled for its life. Any other page is observed: a launched browser's own first tab (Firefox's and stock WebKit's, and Chromium's when launched with `startupWindow: true`; a Chromium launch opens no page by default), an attached browser's tabs, and their popups. `browser.pages` lists every page, as `Page`s or observed pages, and `browser.defaultContext` has `pages`, `workers`, and `control`. `browser.contexts` lists every context, the default first: a context the connection created as its `UserContext`, any other observed, with `control`. `inspect` and `control` gain access for the caller's scope; when it closes, what they gave fails with `TargetGone{AccessReleased}`, every member alike (QUIRKS.md, Q143), the declarations made through them are removed, and the page stays open. Controlling a context controls its pages for the same scope; a page's `context`, when its context isn't controlled, refuses with `NotPermitted`. A context the connection didn't create has no dialog policy, so its dialogs wait for a handler or the user. The one exception is a launch's `defaultContext`: the launch layer applies those options to the default context for the connection's life, as `newContext` applies its own, so the startup page, where there is one, and every page opened in the default context are controlled, under the dialog policy and downloads the options give. The context stays the browser's: closing the layer releases what the options set and never removes it. Options only creating a context sets are refused before the browser starts (`clientCertificates`, `requestTiming`, and `requestSizes` as `Unsupported`, `storageStateTracking` as `InvalidInput`), except `acceptInsecureCerts`, which every launch sets for the default context alone, and `proxy`, which every launch sets as the whole browser's: Chromium's `--proxy-server` and `--proxy-bypass-list`, the Firefox session's `proxy` capability, and stock WebKit's first process's environment. A launch refuses a proxy as the backend's `newContext` does, and the default context answers the proxy's challenges with its credentials. Connecting and attaching take no such option. A launch layer's error is therefore `BrowserError | UserContextError | Deadline.Timeout`.
- **One concept, two lifetimes.** Creation options are declarations held for the context's whole life, made before its first page; `emulate` and `grant` are the same declarations, scoped. So viewport, locale, and timezone live in `Emulation`, not as separate options. `focus: "emulated"` is the focus override, which Firefox lacks; launched WebKit gives each page the system's focus, which every page keeps only on a display with no window manager, such as Xvfb, and fails with `Unsupported` where a window manager took focus from the browser's other emulated pages, in any context: creating the page, or for a popup, every operation on it but closing it and answering its dialogs.
- **What focus a page has is the backend's default.** An omitted `focus` takes the backend's default, the behavior closest to Playwright's (which makes every page focused and visible) that the browser can hold; an explicit `"emulated"` or `"system"` is strict, and fails with `Unsupported` where the backend can't hold it. A context Strider takes over rather than creates keeps the system's focus unless `focus` names `"emulated"`. Under each backend's default:

  | Backend | Default | Pages Strider creates | Focus a page has |
  | --- | --- | --- | --- |
  | Chromium | `"emulated"` | tabs | every page focused and visible, rendering behind other pages and popups |
  | Firefox | `"system"` | a window each | only the newest window, or the one `activate` brought forward; `element.focus()` in an earlier window fires no `focus` event. A page behind another still renders |
  | Stock WebKit, launched | `"system"` | a window each | the system's; under a window manager a later window takes focus, and `activate` doesn't give it back to an earlier window |

  `focus: "system"` on Chromium opens each page Strider creates as a window of its own, with the focus and visibility the browser gives it.
- **Overrides restore only what they know.** Removing one restores the previous value when it is known and access permits; precedence is page over context (CONCEPTS.md §7). A field the backend can't apply fails with `Unsupported` naming it.
- **Stock WebKit viewport confirmation.** A launched window is resized, then its CSS dimensions are checked immediately and on resize events for up to five seconds by default, capped by the operation deadline. One final measurement at the confirmation limit can still succeed; otherwise `Reason.ViewportMismatch` carries numeric `requested` and `actual` sizes. This is an observed match within a limit, not permanent support or a guarantee against later user/window-manager changes. Page creation checks inherited defaults and closes failed pages. Failed overrides restore and confirm the prior size under a detached five-second cleanup budget; a failed-change rollback failure remains visible as a defect alongside the original error. Ordinary scope release is non-failing: a confirmed gone page needs no restoration, and other release failures are logged without claiming success. Callback disposal preserves the primary result, ignores confirmed vanished windows, and logs other failures. Cleanup reserves its final second for measurement inside the shared five-second budget; genuine operation deadlines remain timeouts. Genuine operation deadlines, navigation, and protocol failures retain their own errors. Popup defaults are attempted, but no creating operation exists to report their failure: explicitly emulate the popup for confirmation.
- **Extra request headers.** `extraHTTPHeaders` applies to navigation and subresources. Names are case-insensitive; invalid names or non-string/invalid HTTP field values fail with `InvalidInput`. A registration replaces the map within its scope. Page headers merge over context headers, with page values winning. An empty page map retains context headers; removal restores the previous map. Request route overrides take precedence. Order is not guaranteed. Supported on Chromium, Firefox, and launched stock WebKit; attached stock WebKit refuses it. Unset configuration sends no header commands.
- **One `emulate` call is one registration.** Removing it, or closing its scope, removes every field it set. Each field is a capability named for it: `emulation.viewport`, `emulation.viewport.mobile`, `emulation.viewport.deviceScaleFactor` (a scale other than 1), `emulation.userAgent`, `emulation.clientHints`, `emulation.locale`, `emulation.timezone`, `emulation.geolocation`, `emulation.geolocation.unavailable`, `emulation.media`, `emulation.network.offline`, `emulation.network.throttling`, `emulation.cpuSlowdown`, `emulation.javaScript` (and `emulation.javaScript.disabled` for `"disabled"`), `emulation.touch`, `emulation.extraHTTPHeaders`, `emulation.serviceWorkers` (and `emulation.serviceWorkers.existing` wherever a worker may already be registered: at run time, or in a context not newly created), and `emulation.focus`. The call fails with `Unsupported` naming the first the backend can't apply, before anything is applied. Chromium applies every field. Firefox can't emulate media, touch, client hints, a mobile viewport, throttling, a CPU slowdown, or an unavailable position, and turns scripts off only when launched with `Firefox.LaunchOptions.allowSystemAccess`, through its own per-tab switch. WebKit sets the locale and position per context, the locale only before the context's pages exist (which `UserContext.Options.emulation` is), and can't emulate touch, client hints, throttling, a CPU slowdown, an unavailable position, or JavaScript disabled: with scripts off, stock WebKit gives the page no script context, so nothing can read or act on it. `serviceWorkers: "block"` makes `navigator.serviceWorker.register` reject with a `SecurityError` in every document loaded in scope, its frames of other origins included, and sends its requests to the network; Firefox can't send requests past a worker already registered, so it accepts it only in a new context's options; WebKit refuses it everywhere, since a popup there gets none of its context's init scripts and could register. Under `serviceWorkers: "block"`, sending requests past a worker ends when the registration is removed, but a document loaded under it keeps refusing registration until it navigates, and one already loaded when it's declared keeps registering until it navigates. Most fields reach a loaded page at once; JavaScript, touch handlers, and WebKit's `navigator.userAgent` wait for its next document. On Chromium a viewport sizes the page's screen as well (`screen.width`, `height`, `availWidth`, and `availHeight`), and a mobile one turns it by its shape, `landscape-primary` at 90 degrees when wider than tall and `portrait-primary` at 0 otherwise, firing `orientationchange` when a new viewport turns it; releasing the viewport restores the real screen. Firefox and stock WebKit leave the screen at the real one's size. Two entries say how far `userAgent` reaches workers: `emulation.userAgent.sharedWorkers`, partial on Chromium, whose shared and service workers keep the browser's own `navigator.userAgent` while their requests send the emulated one; and `emulation.userAgent.dedicatedWorkerRequests`, unsupported on Firefox, whose dedicated workers' requests send the browser's own `user-agent` header while their `navigator.userAgent` is emulated. A dedicated worker already running keeps the `navigator.userAgent` it started with, in every browser, while its languages and request headers follow a declaration added or removed.
- **Time zones are Strider's to define.** `timezone` takes a name from the IANA time zone database release Strider vendors (2026c), links such as `US/Pacific` included and matched without regard to ASCII case, or a UTC offset written `±HH:MM`, `±HHMM`, `±HH`, or `GMT±HH:MM`, up to 23:59; anything else is `InvalidInput` naming `timezone`, before a browser sees it, on every runtime alike. Each backend sends the zone in the form its browser takes: Chromium an offset as `GMT±HH:MM`, Firefox an offset as `±HH:MM` and a link as the primary name of its own country (`Asia/Calcutta` as `Asia/Kolkata`, `Iceland` as `Atlantic/Reykjavik`), since Firefox accepts only the names its `Intl.supportedValuesOf("timeZone")` lists. A zone the browser's own data lacks, such as a name newer than it, is refused as `InvalidInput` too; any other failure of the command stays a protocol failure.
- **Named devices are data.** `Device.descriptors` maps a `Device.Name` to a `Device.Descriptor`, an `Emulation` with its `viewport` (size, `deviceScaleFactor`, and `mobile`), `userAgent`, `clientHints`, and `touch`, which `newContext`, `newPage`, and `emulate` take as they are. The table is generated (`strider-codegen devices`) from Chrome DevTools' device list, vendored at a pinned commit under its BSD license, not copied from Playwright's: names are DevTools' titles (`"iPhone SE"`, `"Pixel 7"`), each with `"<title> landscape"` for its other orientation, except the three laptops and `"Nest Hub Max"`, which DevTools lists in one orientation and which have one entry under their plain title; a name outside the table is a compile error. Chrome user agents carry the pinned Chromium's reduced version (`Chrome/155.0.0.0`), so a Chromium roll regenerates them. A laptop keeps the browser's own user agent, and `touch` is set only where the device has it. A phone or tablet is mobile with touch, which Firefox and stock WebKit refuse with `Unsupported`; launched stock WebKit takes a whole-number scale only as a context is created, so `"Laptop with HiDPI screen"` (scale 2) applies on Chromium and Firefox, and on launched stock WebKit when `newContext` or `newPage` is given it, `"Laptop with touch"` on Chromium only, and `"Laptop with MDPI screen"` (scale 1) applies on every backend when given at creation (`newContext`, `newPage`, or `defaultContext`) or to a context already at scale 1, since a launched stock WebKit context created at scale 2 refuses it. A device DevTools gives user-agent client hints (its platform, platform version, architecture, and model, and whether it is mobile) carries them as `clientHints`, which Chromium sends as `userAgentMetadata` with the user agent, for pages and for service and shared workers. A page's requests then carry `Sec-CH-UA-Mobile` and `Sec-CH-UA-Platform`, and its `navigator.userAgentData` describes the device; a worker's `navigator.userAgentData` does too, but Chromium sends no `Sec-CH-UA` headers on a worker's requests, emulated or not. The brands stay the browser's own. `clientHints` without `userAgent` is `InvalidInput`, and nothing is derived from a user-agent string, so a `userAgent` alone sends no client hints on Chromium, and its `navigator.userAgentData` has no brands and an empty platform. With no user agent in force, as under a locale alone or once the last is removed, Chromium's own user agent and client hints apply. Firefox and stock WebKit refuse `emulation.clientHints`, checked after every other field, so a device keeps the refusal it had: each one with hints is mobile or has touch. A device spread with its touch and viewport overridden is refused there too, naming `emulation.clientHints`, unless `clientHints` is left out. DevTools' screen size, safe-area insets, and spanned dual-screen modes have no emulation field and are left out.
- **Grants are recomputed.** Removing one leaves the others in force: the browser can only reset a context's grants together, so the library resets them and sets what remains, grants and denials. For each permission and origin, the latest declaration in force that covers it wins, whether it names that origin or every origin: Chromium keeps a setting for one origin ahead of one for every origin, so the library works out what is in force and sends that. A context's grants, denials, and their removals run one at a time, so calls made together end in the order they took effect; waiting for another to finish counts against a call's deadline. Removing a denial restores what the rest say, or `prompt` when nothing is left; setting a permission back to `prompt` is removing what changed it. A denial names its permissions: `grant([])` grants nothing and denies nothing. A name the browser doesn't know fails with `InvalidInput` naming it, and every origin is `permissions.anyOrigin`, which Firefox lacks.
- **A proxy belongs to a new context.** HTTP proxy endpoints carry HTTP requests and HTTPS CONNECT tunnels.
  `socks5://` endpoints carry every destination on every backend, the proxy resolving names. `socks4://` resolves
  names at the proxy on Firefox and launched WebKit (SOCKS4a); Chromium refuses it with
  `Unsupported{userContexts.proxy.socks4}`. `https://` (TLS to the proxy) works on Chromium, with a certificate it
  trusts; Firefox and WebKit refuse it with `Unsupported{userContexts.proxy.https}`. SOCKS credentials fail
  `Unsupported{userContexts.proxy.socksCredentials}`, and other schemes `Unsupported{userContexts.proxy.scheme}`. URL userinfo, paths, queries,
  fragments, and non-host bypass entries fail `InvalidInput` without reflecting their text. Bypass entries are
  hostnames or IP addresses, without URL, port, wildcard, or CIDR syntax: a hostname matches itself, and
  `.example.com` matches its subdomains only. Launched WebKit's resolver matches a hostname's subdomains too, so it
  refuses the leading-dot form with `Unsupported{userContexts.proxy.bypassSuffix}`. Loopback (`localhost`, `*.localhost`, `127.0.0.1`, and `::1`) goes through the proxy unless `bypass` lists it; an attached Firefox sends it direct unless its own profile sets `network.proxy.allow_hijacking_localhost`. Omitting the proxy leaves
  system settings unchanged, but never takes a launch's `defaultContext.proxy`: Chromium and Firefox would apply it
  to every context, so a context created without a proxy is set to connect directly (`direct://` on Chromium, the
  `direct` proxy type on Firefox); each stock WebKit context is a process of its own. The context and its pages release proxy connections with their scope.
- **Proxy credentials answer proxy challenges only, once per request.** A second challenge is canceled; website
  auth routes retain their decisions. Passwords stay `Redacted` through protocol encoding and are absent from logs
  and trace exports. Firefox uses Proxy-Authenticate to identify proxy challenges and WWW-Authenticate when its
  origin challenge metadata is missing. Firefox credentials require a freshly launched browser: a proxy endpoint's
  successful context binds its credential pair (including none) for the connection's life because Firefox shares
  its auth cache across contexts. Pending creations also reserve their pair. Confirmed pre-creation rejection or
  confirmed unused setup rollback releases only that creation's share; uncertain outcomes retain it. Conflicting settings fail `Unsupported{userContexts.proxy.credentials.isolation}`, including
  after context removal; attached Firefox credentials fail `Unsupported{userContexts.proxy.credentials}`.
  Launched WebKit routes through isolated child-process environment settings and refuses credentials with
  `Unsupported{userContexts.proxy.credentials}`. An existing WebKit process cannot be reconfigured.
- **Context failures are `UserContext.UserContextError`,** with reasons `StorageState.Incompatible{partitions}` (a saved state the new context can't apply in full: nothing is applied partly), `InvalidInput`, `NotPermitted`, `Unsupported`, and `BackendFailure`.

## Pages

```ts
interface ReadonlyPage extends ObservedPage, Locator.Queries<Locator.ReadonlyLocator> {
  // queries: getByRole, getByText, getByLabel, getByPlaceholder, getByAltText, getByTitle, getByTestId, locator
  // a string matches as a case-insensitive substring unless exact: true; a RegExp is used as given
  frame(iframe: Locator.ReadonlyLocator): Locator.ReadonlyFrameLocator   // enters an iframe by its element; lazy, like any locator
  readonly anyFrame: Locator.ReadonlyAnyFrameLocator     // searches the page's document and every frame under it
  frameById(id: Target.NavigableId): Effect<Frame.ReadonlyFrame, PageError | TargetGone>   // any id in frames; InvalidInput otherwise
  // one-shot reads
  readonly viewportSize: Effect<Option<ViewportSize>, PageError> // configured CSS width/height, None when unset
  readonly title: Effect<string, PageError>
  readHtml(options?: Page.ReadHtmlOptions | undefined): Effect<string, PageError>   // the document's serialized HTML
    // { includeShadow: true } adds each open shadow root, inside its host, as declarative shadow DOM
  snapshot(options?: Snapshot.Options | undefined): Effect<Snapshot.Snapshot<Locator.ReadonlyLocator>, PageError>
    // default: the accessibility tree plus inferred interactivity, every inferred node tagged with its evidence;
    // { sources: "aria" } is the accessibility tree only, what assistive technology sees.
    // depth and interactiveOnly narrow it: size is explicit, never truncated automatically
    // each iframe's content is stitched under it; { frames: false } stops at each iframe, which has no children
  screenshot(options?: ScreenshotOptions | undefined): Effect<Uint8Array, PageError>   // default: the viewport, PNG
  pdf(options?: PdfOptions | undefined): Effect<Uint8Array, PageError>
  pdfStream(options?: PdfOptions | undefined): Stream<Uint8Array, PageError>   // chunks as pulled; one chunk on BiDi
  readonly localStorage: OriginStorage.ReadonlyOriginStorage   // the current document's origin; a Page makes them writable
  readonly sessionStorage: OriginStorage.ReadonlyOriginStorage
  evaluate<Args extends ReadonlyArray<unknown>, A>(      // the isolated world, on every page: page globals are invisible
    fn: (...args: Args) => A | Promise<A>, ...args: Args
  ): Effect<JSHandle.Serialized<A>, PageError>
  capability<H>(capability: Capability.Capability<H>): Effect<H, Capability.CapabilityError, Scope>
}

interface Page extends ReadonlyPage {
  // the queries, frame and snapshot above return Locator, FrameLocator and Snapshot<Locator>;
  // workers are BrowserWorkers, and localStorage and sessionStorage are writable OriginStorage
  readonly context: UserContext.UserContext              // fixed: a page never changes context
  screenshot(options?: ControlScreenshotOptions | undefined): Effect<Uint8Array, PageError>
    // ScreenshotOptions, animations, and mask: locators whose elements a box of maskColor (default "#FF00FF") hides;
    // caret: "hide" (default) or "initial"; style: CSS applied to every frame and open shadow root for the capture
  goto(url: Url.Url | string, options?: GotoOptions | undefined): Effect<PageNavigation.PageNavigation, PageError>
    // waitUntil default "commit"; accept: ["download", "noContent"] returns those as navigations, and by default
    // a download fails with BecameDownload, a 204 with NoContent; either way the page stays where it was;
    // referer (an absolute URL) and referrerPolicy ("no-referrer", "origin", …, the Referrer-Policy header's
    // spellings) set the request's Referer and document.referrer, whatever the page left allows; while the page's
    // extra headers set Referer they own it, and either option is InvalidInput, before anything is sent;
    // both Unsupported over BiDi and on stock WebKit
  setContent(html: string, options?: { readonly waitUntil?: PageNavigation.LoadState | undefined } | undefined): Effect<void, PageError | TargetGone | Timeout>
    // default "load"; document.open/write/close replaces the DOM, preserving URL, history and document identity
  reload(options?: ReloadOptions | undefined): Effect<PageNavigation.PageNavigation, PageError>   // waitUntil, bypassCache
  back(options?: TraverseOptions | undefined): Effect<Option<PageNavigation.PageNavigation>, PageError>   // None: no history entry
  forward(options?: TraverseOptions | undefined): Effect<Option<PageNavigation.PageNavigation>, PageError>
  evaluateInMainWorld<Args extends ReadonlyArray<unknown>, A>(   // the page's own world; needs control
    fn: (...args: Args) => A | Promise<A>, ...args: Args
  ): Effect<JSHandle.Serialized<A>, PageError>
  evaluateHandle<Args extends ReadonlyArray<unknown>, A>(   // the isolated world, like evaluate
    fn: (...args: Args) => A | Promise<A>, ...args: Args
  ): Effect<JSHandle.JSHandle<Awaited<A>>, PageError, Scope>
  evaluateHandleInMainWorld<Args extends ReadonlyArray<unknown>, A>(   // the page's own world, on every backend
    fn: (...args: Args) => A | Promise<A>, ...args: Args
  ): Effect<JSHandle.JSHandle<Awaited<A>>, PageError, Scope>
  readonly keyboard: Keyboard.Keyboard
  readonly mouse: Mouse.Mouse
  readonly clock: PageClock.PageClock
  route<E, R, P extends Route.Phase = "request">(pattern: Url.Filter, handler: Route.Handler<E, R, NoInfer<P>>, options: Route.Options<P> & { readonly phase: P }): Effect<Route.Registration, Route.RouteError | TargetGone | Timeout, Scope | R>
  route<E, R>(pattern: Url.Filter, handler: Route.Handler<E, R>, options?: Route.Options | undefined): Effect<Route.Registration, Route.RouteError | TargetGone | Timeout, Scope | R>
  route<E, R, P extends Route.Phase = "request">(pattern: Url.Filter, handler: Route.Handler<E, R, NoInfer<P> | "request">, options?: Route.Options<P> | undefined): Effect<Route.Registration, Route.RouteError | TargetGone | Timeout, Scope | R>
  routeWebSocket<E, R>(pattern: Url.Pattern | string, handler: (connection: WebSocketRoute.Connection) => Effect<void, E, R>, options: WebSocketRoute.Options): Effect<WebSocketRoute.Registration, WebSocketRoute.WebSocketRouteError | TargetGone | Timeout, Scope | R>   // before the context's routes; reaches no popup
  observeWebSockets(options: WebSocketObservation.Options): Effect<WebSocketObservation.Registration, WebSocketObservation.WebSocketObservationError | TargetGone | Timeout, Scope>   // this page's sockets, reported by a page script; reaches no popup
  addLocatorHandler<E, R>(locator: Locator.Locator, handler: (locator: Locator.Locator) => Effect<void, E, R>, options?: { readonly times?: number; readonly noWaitAfter?: boolean }): Effect<Registration, PageError | TargetGone | Timeout, Scope | R> // page-local, serial, nonrecursive; default unlimited and wait for disappearance; a noWaitAfter handler runs at most once per action attempt (an action tries again after its last check before input found the target not ready, or its input guard stopped the gesture) and once per assertion check (the check after its callback runs without it)
  exposeBinding<A extends ReadonlyArray<unknown>, B, E, R>(name: string, schemas: Binding.Schemas<A, B>, handler: Binding.Handler<A, B, E, R>): Effect<Binding.Registration, Binding.BindingError | TargetGone | Timeout, Scope | R> // window[name](...) in this page's frames
  addInitScript(script: InitScript.Source, options?: InitScript.Options | undefined): Effect<InitScript.InitScript, Declaration.DeclarationError | TargetGone | Timeout, Scope>
  addScriptTag(script: ScriptTag.Source, options?: ScriptTag.Options | undefined): Effect<JSHandle.JSHandle<HTMLScriptElement>, PageError | TargetGone | Timeout, Scope>
    // once, in the current document, from its main world: a URL's load, a classic inline script having run,
    // or an inline module accepted, not run;
    // the page's CSP applies (RefusedByPolicy), and a URL that doesn't load is ResourceFailed
  addStyleTag(style: StyleTag.Source): Effect<JSHandle.JSHandle<HTMLStyleElement | HTMLLinkElement>, PageError | TargetGone | Timeout, Scope>
    // { url }: a <link rel="stylesheet">; { source } | { path }: a <style>; returns once it has loaded
  emulate(settings: Emulation.Emulation): Effect<Declaration.Registration, Declaration.DeclarationError | TargetGone | Timeout, Scope>
  readonly activate: Effect<void, PageError | TargetGone | Timeout> // bring to front: a page in the background under system focus may render no frames to act on
  readonly collectGarbage: Effect<void, PageError | TargetGone | Timeout>
    // a full collection in every frame's heap; on Firefox, each frame calls its TestUtils global, which
    // dom.testing.testutils.enabled gives and Strider's launches set: Unsupported where a frame lacks it, the pref
    // unset or the page's script having removed it
  close(): Effect<void, PageError | TargetGone | Timeout>   // owned teardown: no beforeunload
  close(options: {
    readonly runBeforeUnload?: boolean | undefined   // @default false
    readonly reason?: string | undefined             // @default undefined
  }): Effect<void, PageError | TargetGone | Timeout>
    // the prompt is decided as any dialog is; a handler's stay fails with CloseCanceled, the page usable;
    // browsers prompt only once the user has interacted with the page; reason rides on the page's
    // PageClosed{by: "command", reason}, whose message quotes it, so an operation failing with TargetGone{PageClosed},
    // such as a pending expectation, says why
}

// PageNavigation.LoadState = "commit" | "domContentLoaded" | "load": goto, reload, back and forward resolve at commit unless waitUntil asks for more

declare const withUserGesture: <A, E, R>(self: Effect<A, E, R>) => Effect<A, E, R>   // main-world evaluation inside runs as a user gesture
declare const UserGesture: Context.Reference<boolean>

// JSHandle
type Serialized<A> =                                   // what actually arrives: defined once, next to our serializer, the same on every backend
  A extends string | number | boolean | bigint | null | undefined | Date | RegExp ? A
  : A extends ReadonlyMap<infer K, infer V> ? Map<Serialized<K>, Serialized<V>>
  : A extends ReadonlySet<infer T> ? Set<Serialized<T>>
  : A extends ReadonlyArray<infer T> ? Array<Serialized<T>>
  : A extends Node ? NotSerializable<"DOM nodes don't cross by value; use evaluateHandle">
  : A extends Function | symbol ? never
  : { [K in keyof A as A[K] extends Function | symbol ? never : K]: Serialized<A[K]> }   // class instances arrive as their data

type ScreenshotOptions = ScreenshotFormat & {
  readonly area?:                                        // default "viewport"
    | "viewport" | "fullPage" | { clip: Rect<Pixels.Css> & { scale?: number | undefined } }   // clip scale: default 1
    | { element: Locator.ReadonlyLocator } | undefined   // a clip or element is captured beyond the viewport, never by scrolling
  readonly scale?: "css" | "device" | undefined          // default "device"
  readonly omitBackground?: boolean | undefined          // default false
  readonly beyondViewport?: boolean | undefined          // default true; false cuts a clip or element to the viewport
}
type ControlScreenshotOptions = ScreenshotOptions & {   // Page.screenshot's: settings that change the page need control
  readonly animations?: "allow" | "disabled" | undefined // default "allow"
  readonly mask?: ReadonlyArray<Locator.ReadonlyLocator> | undefined   // default []
  readonly maskColor?: string | undefined                // default "#FF00FF"
  readonly caret?: "hide" | "initial" | undefined        // default "hide"
  readonly style?: string | undefined                    // default none; CSS for every frame and open shadow root
}
type ScreenshotFormat =                                  // quality exists only for JPEG and WebP
  | { readonly format?: "png" | undefined }              // default "png"
  | { readonly format: "jpeg"; readonly quality: number }
  | { readonly format: "webp"; readonly quality: number }
interface PdfOptions {                                   // Length is a value and a unit: in, cm, mm or px
  readonly paper?: "letter" | "legal" | "tabloid" | "a3" | "a4" | "a5" | { width: Length; height: Length } | undefined   // default "letter", as Chrome and BiDi
  readonly landscape?: boolean | undefined               // default false
  readonly margins?: { top?: Length; right?: Length; bottom?: Length; left?: Length } | undefined   // default none
  readonly scale?: number | undefined                    // default 1
  readonly background?: boolean | undefined              // default false
  readonly pageRanges?: string | undefined               // e.g. "1-3, 5"; default every page
  readonly preferCssPageSize?: boolean | undefined       // default false
  readonly header?: string | undefined; readonly footer?: string | undefined   // HTML templates; Unsupported on BiDi
  readonly tagged?: boolean | undefined                  // default false; Unsupported on BiDi
  readonly outline?: boolean | undefined                 // default false; needs tagged: true; Unsupported on BiDi
  readonly waitForFonts?: boolean | undefined            // default true: document.fonts.ready settles, under the deadline
}

// OriginStorage
interface ReadonlyOriginStorage {
  readonly entries: Effect<ReadonlyArray<readonly [key: string, value: string]>, OriginStorageError | TargetGone | Timeout>
  get(key: string): Effect<Option<string>, OriginStorageError | TargetGone | Timeout>
}
interface OriginStorage extends ReadonlyOriginStorage {
  set(key: string, value: string | Redacted<string>): Effect<void, OriginStorageError | TargetGone | Timeout>
  remove(key: string): Effect<void, OriginStorageError | TargetGone | Timeout>
  readonly clear: Effect<void, OriginStorageError | TargetGone | Timeout>
}
```

Notes:

- **Chromium and Firefox `page.screenshot` calls belong to one main document.** The binding starts before element or layout preparation. A committed cross-document replacement before a terminal native capture reply fails promptly with `PageError{reason: Page.CaptureInvalidated}`, whether the browser then answers with an image or an error, whose `document` and `replacement` identify both documents. A same-URL reload qualifies; hash/history changes and started-but-canceled navigations do not. Native reply receipt wins over a later replacement even if decoding finishes later; a replacement observed first wins over a late reply. An already terminal closure, crash, or deadline keeps its error. This does not cancel the browser's command, prove temporary capture settings were restored, wait for destination load, retry, or silently return replacement-document pixels. A caller can request another capture explicitly. In the pinned Chromium 155.0.8059.79 regression, an immediate second capture returned replacement-document pixels at the requested 1100×1000 viewport dimensions, without a load wait, delay, or repair; this observation is not a general completion or restoration guarantee. This guard applies to `page.screenshot`; trace screenshot collection is outside this contract. Stock WebKit, subframe-only replacement, and hangs without a committed main-document replacement keep their existing behavior.

- **Evaluated functions cross into the page.** They must be self-contained, and values travel as arguments. A `ReferenceError` from an evaluated function fails with `Reason.EvaluationThrown`, whose hint says so.
- **Injected styles belong to the document.** `addStyleTag` appends a `<style>` (from `source`, or a `path` read through the layer's `FileSystem` with a `sourceURL` comment naming it) or a `<link rel="stylesheet">` (from `url`) from the main world, through the same helper as `addScriptTag`, and returns the element on its `load`. The page's Content Security Policy applies, and only an enforced violation that is the element's own refuses it, as `RefusedByPolicy{directive}`: for a URL, one whose `blockedURI` is exactly the resolved URL as CSP reports it, with its fragment, username, and password stripped, dispatched before the element's `error`; for a `<style>`, one dispatched at the element, which settles the call itself, since Firefox fires no `error` after it. An `error` without one is `ResourceFailed{url}`, and a report-only policy refuses nothing. The element stays until the page removes it or the document is replaced, whatever becomes of its handle, and nothing exists before the call, so a page that never calls it does no added work (docs/decisions.md, "Pay for what you use").
- **One name per world.** `evaluate` always runs in the isolated world, so a helper that takes a `ReadonlyPage` behaves the same when it is given a `Page`. The main world is `evaluateInMainWorld`, only on `Page`, so it is visible at every call site that uses it. So is running as a user gesture, where the backend supports it: `page.evaluateInMainWorld(openHelp).pipe(Page.withUserGesture)`.
- **The type says what arrives.** Results cross by value, typed `Serialized<A>`. To validate a result instead of trusting the function's type, decode it: `.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Cart)))`. Handles are opt-in and scoped.
- **Evaluation goes again only when nothing ran.** A document that ends before the call is followed to the next one; one that ends during it fails the call with `TargetGone`, since the function may have run partly. A handle crosses as itself, into its own realm only, whether it is an argument or nested anywhere inside one (in an array, an object, a `Map`, or a `Set`), and one from another realm fails with `NotSerializable` at its own path; anything else crosses by value, and the first value that can't fails with `NotSerializable{path}`.
- **Reads of page storage follow access.** `localStorage` and `sessionStorage` belong to the current document's origin, and are read and written from the isolated world, which shares the page's storage. Reading needs inspect; writing needs control. A `Redacted` value is written as its value and never logged. An origin with no storage, such as an opaque one, is `BackendFailure`, and a value over the quota `InvalidInput`.
- **Chromium screenshots show a cross-site iframe as it last drew.** Chromium draws an iframe from another site in a renderer process of its own, and `Page.captureScreenshot` takes that process's last drawn frame. A change made in such an iframe just before the capture, including the capture's `style`, its masks, and its hidden caret, can be missing from the image, so a mask there is no guarantee. Strider doesn't wait for such an iframe to draw (docs/decisions.md, "No drawing wait for Chromium's cross-site iframes"). Firefox and stock WebKit capture what the iframe's document has. The capability table marks `screenshot.crossSiteFrames` partial on Chromium.
- **Chromium screenshots require a renderer layout round trip.** Every screenshot, including the viewport, reads layout metrics once, reusing them for full-page and CSS sizing. This adds renderer responsiveness and style/layout work to the prerequisites within the existing operation deadline. A paused or slow renderer can exhaust it before screenshot dispatch; the public timeout phase remains `dispatchedUnconfirmed`, since the operation marks dispatch before adapter preparation. Interruption stops waiting and prevents later screenshot dispatch, but does not cancel commands already sent. The read synchronizes with tracked navigation processing; it does not wait for load or an earlier screenshot, and another navigation can intervene. Observed events are drained and the document binding checked before dispatch. No new deadline, retry, or delay is introduced. Per-action and polled trace screenshots share this metrics read and its renderer/layout cost, without the document binding of `page.screenshot`.
- **Chromium screencast acquisition shares the renderer layout read.** Before starting a screencast, Chromium reads layout metrics once to order acquisition after tracked navigation processing, because `frameNavigated` can precede browser-side frame activation. The read adds renderer responsiveness and style/layout work within acquisition's existing deadline; its error can surface before start, and a slow or paused renderer can exhaust the budget. Timeout hints remain conservatively `dispatchedUnconfirmed` even when start was never sent. Interruption prevents a late metrics reply from starting acquisition; the frame subscription belongs to the caller's scope. The read grants no activation lease across another navigation or detach, and adds no load wait, retry, or delay. On Chromium, `Trace.record(page, { screencast: "native" })` acquires the same capability and shares this read under the trace's detached acquisition budget. Trace recording ignores acquisition errors and does not retry that page, so a failed acquisition, including a renderer paused past the budget, can leave it without frames for the rest of the trace. Ignoring acquisition errors and omitting those frames is existing trace behavior.

- **Chromium screencasts share a session-wide stream.** Each acquisition reserves a consumer before its metrics read; a confirmed stream is reused without another native start. If an earlier owned start remains unconfirmed, Chromium's specific “Screencast is already active” reply can confirm joining that stream; other errors retain their mapping. Acquisition failure or caller scope closure releases that reservation. Closing the scope also interrupts an unfinished acquisition, including metrics or transport writing, before cleanup can be overtaken by a later start write. Scope closure and late successful starts cannot send stop while another consumer is acquiring or live. The last release stops a stream known to have started. An abandoned start releases its reservation promptly and immediately supplies uncertain-start cleanup evidence, unless a stop has already been attempted since that start; there is no grace interval or wait for its reply. Cleanup runs when no consumer remains, including when the start never replies. A success arriving during or after that cleanup can require another stop, still only when no consumer remains; it cannot confirm sharing if a stop was dispatched since that start. A known rejected start needs no stop; a rejection arriving after abandonment adds no cleanup, though uncertainty may already have caused a stop. Ended sessions receive no further stops. A new start waits for an in-flight stop exchange within its own acquisition deadline. Cleanup has a fresh one-second browser-clock budget covering the transport write and reply, independent of acquisition's deadline; rejection or missing confirmation is ignored. Transport work must honor interruption for that budget to bound waiting, and missing confirmation cannot prove that the remote stream ended. The session dispatches frames to its consumers and acknowledges each native frame once after all have taken it or released their scopes. A slow consumer backpressures frame delivery, and joining an idle confirmed stream replays the latest image without another acknowledgement.
- **Replacing HTML.** `setContent` writes through the browser's parser in the current main-world realm. It keeps the
  URL, history entry, document identity, and globals; replaces the DOM and its listeners; and executes scripts and
  loads resources under the document's origin and security policy. Relative URLs use the document's base URL,
  including any `base` element supplied. The default `waitUntil: "load"` waits for resources and child frames;
  `"domContentLoaded"` waits for parsing and deferred scripts, and `"commit"` only writes and closes. No navigation
  result or new document id is created. The HTML write waits for exclusive page input access before removing
  listeners; resource-readiness waiting does not hold that access. One operation deadline bounds replacement and readiness. Where the backend reports `document.open()`
  (Chromium's `Page.documentOpened`), readiness is the replaced document's as the browser reports it, so it is
  reached with JavaScript disabled, and navigation during the wait ends it. Firefox and stock WebKit don't report
  it, so readiness comes from a temporary listener Strider registers and awaits from its own isolated world, which
  the browser calls with JavaScript disabled too (Firefox launched with `allowSystemAccess`); stock WebKit, which makes
  no isolated worlds, registers it from the page's own, where `emulation.javaScript.disabled` is unsupported. Its cleanup runs with a separate one-second budget, failures recorded in diagnostics.
  Interruption or timeout ends the wait without rolling back the DOM or stopping started scripts/requests.
  Navigation during replacement can end its realm with `TargetGone`. Concurrent replacements follow
  browser behavior; on stock WebKit, page scripts can tamper with the main-world document methods.
  Earlier resource requests can continue delaying load after replacement; parsing readiness does not wait for them.
- **Configured viewport.** `viewportSize` is a read available with inspect access, returning the effective width and height in CSS pixels or `None` when this connection has no viewport declaration. Page declarations override context declarations, which override browser declarations; the most recent at the same scope wins, and release restores the next value. It reads the existing declaration registry without browser commands. It does not measure window size, document layout, or settings from other clients; a closed page fails with `TargetGone`.
- **Captures map onto every backend's options.** An `Element` area is the element's box in the document, its frame's included, measured now and widened to the smallest rectangle of whole CSS pixels that holds it to within a thousandth of a pixel (floor of the left and top, ceiling of the right and bottom, each edge first moved a thousandth of a pixel inward so a rounding error doesn't add a pixel, and at least one pixel on each side, so a positive side shorter than that keeps the pixel it starts in), so every backend captures the same pixels and an element with fractional edges keeps its last row and column; a clip is captured as given. A capture never waits for a match, so a locator that matches nothing is `Locator.NoMatch`, one that matches several is `StrictViolation`, a stale ref is `InvalidInput`, and so is an element with no width or height, naming `area`, as a clip without a positive width and height is, on every backend and whatever `beyondViewport` is. WebKit's inspector captures PNG only, so a JPEG or WebP there is that PNG re-encoded in the page's main world by WebKit's own encoder (`createImageBitmap` and `OffscreenCanvas`), which fetches nothing, so the page's Content-Security-Policy doesn't block it, through the library's helper, which took those built-ins from the page when it installed, so a page that replaced them before then can change the image; the PNG moves into the page in parts and the image back out, which a large capture pays for in time, and a WebKit build whose encoder lacks the format writes PNG in its place, which is refused as `Unsupported` (`screenshot.format`); `scale: "css"` is `Unsupported` on WebKit, which captures device pixels only (`screenshot.cssScale`), and on Firefox it gives `browsingContext.captureScreenshot` the area's CSS size as `imageSize`, so Firefox paints the area scaled down to one image pixel per CSS pixel, a clip's sides truncated to whole CSS pixels, as on Chromium, and a nonempty intersection at least one CSS pixel per side, moved inward at the area's edge; Firefox only scales a capture down, so at a device pixel ratio below 1 it is `Unsupported` there too, and `screenshot.cssScale` is partial on Firefox; `omitBackground` is `Unsupported` on Firefox (`screenshot.omitBackground`), headers, footers, `preferCssPageSize`, tagged PDFs, and outlines too (`pdf.headerFooter`, `pdf.preferCssPageSize`, `pdf.tagged`, `pdf.outline`), and WebKit has no PDF (`pdf`). An outline is built from a PDF's tags, so `outline` without `tagged` is `InvalidInput`. Firefox can't capture an image wider or taller than 65535 pixels, so a larger area there is `InvalidInput` naming `area`, with Firefox's message; Chromium and WebKit capture it. Before printing, a PDF waits under its deadline until the page's fonts have finished loading, loaded or failed (`document.fonts.ready`; a page without `document.fonts`, or whose `document.fonts` throws, prints without the wait). `waitForFonts: false` skips that wait, not the browser's own: Firefox's print waits for a font still loading regardless. `pdfStream` prints under the deadline and reads Chromium's chunks (`IO.read`) as the stream is pulled, closing the browser's handle when it ends, fails, or is interrupted; BiDi prints the document whole, so its stream is one chunk. `animations: "disabled"` changes the page, so it needs control access (`Page.screenshot`, not `ReadonlyPage`'s). It runs in the page, in every frame and open shadow root, so every backend has it: an animation that ends is finished, firing `transitionend` or `animationend`, and the capture waits one animation frame for their handlers; an infinite one is cancelled for the capture and played again after it, however the capture ends; one that starts meanwhile, or that a handler plays again, or in a frame or shadow root a handler adds, is stopped too, a frame at a time until a frame's walk finds nothing playing and no new shadow root, within the capture's deadline, and the capture then waits, within its deadline, until the browser has reported a document for each frame the stopped documents count: each child frame whose document is cross-origin, and each same-origin one with animations in it or in a frame under it (a frame still loading shows its initial `about:blank`, which has none, so it never holds the capture); one at a playback rate of 0 is left as it is. Playing them again is best effort: it can add up to 5 seconds after the capture (every document's resumption runs at once), and one that fails leaves that document's animations stopped. Overlapping captures share a document's stopped animations, and the last to finish plays them again. `readHtml` is the document's child nodes in order: the doctype, any comment or processing instruction outside the root, and the root's `outerHTML`; with `includeShadow`, each open shadow root is serialized inside its host as a `<template shadowrootmode="open">` before the host's children, and a closed one, out of the page's scripts' reach, stays out.
- **A capture can stay inside the viewport, and a clip can scale.** `beyondViewport: false` cuts a clip or an element area to the part the viewport shows, once for every backend, from the main document's visual viewport (its scroll position and size, scrollbars excluded) read when the area is measured, so each adapter still takes a clip in page coordinates; the image covers the visible part alone. An area wholly out of view fails with `InvalidInput` naming `area`, and `"fullPage"` with `false` fails with `InvalidInput` naming `beyondViewport`, since a capture doesn't resize the viewport, as Puppeteer's does; on `"viewport"` it changes nothing. A clip's `scale`, a positive, finite number (anything else is `InvalidInput` naming `area`), multiplies the image's pixels after `scale: "css"` or `"device"` sets them: Chromium multiplies the native clip's scale, and Firefox and WebKit, whose clips have no scale, refuse one other than 1 with `Unsupported` (`screenshot.clipScale`) rather than resample the image.
- **Masks are drawn in the page, so they need control.** `mask` is on `Page.screenshot` only: each locator's frame document draws a box of `maskColor` over every element it matches, in document coordinates, so the viewport, a full page and an element capture all cover it, under a closed shadow root host apart from the overlays' that locators, snapshots, `readHtml` and hit tests leave out. A locator that matches nothing hides nothing, since a mask isn't a target, and one of another page is a defect. A `maskColor` that isn't a CSS color fails with `InvalidInput` naming `maskColor` before any box is drawn. The boxes are drawn after an element area is measured, and each document that may have drawn is owned before its request is sent; however the capture ends, each capture removes only its own, from each document concurrently, waiting up to 5 seconds for each: a document that doesn't answer keeps its boxes, and the capture's image or error stays as it is. Until then a headed browser shows them, the page's scripts can observe them, and the top layer (an open `<dialog>` or popover) paints over them. `ReadonlyPage.screenshot` doesn't take `mask`, `caret`, or `style`, since inspecting doesn't change what a page shows, with one exception: every capture, a readonly one too, hides the caret with a stylesheet adopted for its length. The same mechanism carries `caret` and `style`, also `Page.screenshot`'s only: each capture adopts one stylesheet into every document of the page and each open shadow root (an adopted stylesheet adds no node, so `readHtml` and queries don't see it), holding `caret-color: transparent !important` for every element unless `caret` is `"initial"`, and the caller's `style`. It is applied before an element area is measured and masks are drawn, since a style can move them, and it shares the masks' ownership and 5-second release. It reaches the documents and open shadow roots there are when the capture starts, not a shadow root attached during it, whose elements still inherit the hidden caret unless the root sets its own `caret-color`. A focused element whose own `!important` caret color, inline or from a stronger rule, outranks the stylesheet gets `caret-color: transparent !important` in its inline style, as does each such element focused while the capture runs, in the document or a shadow root, again on every focus in case the page changed its inline color; each one's exact value, priority, and `style` attribute are put back when the last capture of the page that hides the caret releases, so overlapping captures share the override, and an element removed meanwhile is put back too; no other element is touched. Unlike the mask boxes, the stylesheet applies to the top layer too. The caret is hidden by default, as Playwright does, so two captures of a focused field agree: Chromium paints the caret into a capture, Firefox and WebKit don't. Because a `ReadonlyPage` handle is the same capture, its screenshots hide the caret too; only `Page.screenshot` can opt out.
- **Navigation resolves at commit.** That is when a navigation has succeeded. Waiting for `domContentLoaded` or `load` is an extra wait you ask for with `waitUntil`, and the span records which state was waited for.
- **Page failures are `Page.PageError`.** It covers navigation (`NavigationFailed{netError}`, `NavigationCanceled{why}`, `NavigationSuperseded{by}`, `BecameDownload`, `NoContent`, all declared in `PageNavigation`), evaluation (`EvaluationThrown`, `NotSerializable`), reads and captures (`CaptureInvalidated{document, replacement}` on Chromium and Firefox `page.screenshot`; a capture's element: `Locator.NoMatch` or `StrictViolation`), setup (`InitializationFailed{step}`), a refused close (`CloseCanceled`), and the shared `InvalidInput`, `NotPermitted`, `Unsupported`, and `BackendFailure`. `operation` names the call.
- **Declarations are scoped registrations.** `route`, `addInitScript`, `emulate`, `grant`, `deny`, `Dialog.handle`, `FileChooser.handle`, and `clock.install` are removed when the caller's scope closes, and fail with `Declaration.DeclarationError` (`TimingUnsupported`, `Conflict{with}`, `DependencyReleased`, and the shared reasons). In `@effect/vitest`'s `it.effect` that scope is already present; elsewhere, use `Effect.scoped`.
- **Bindings are declarations too.** `exposeBinding` puts `window[name](...)` in the main world of a page's documents, or of every page in a context, open ones included and before each later document's own scripts. A call's arguments and its answer cross by value as `evaluateInMainWorld`'s do, decoded and encoded by the binding's `arguments` and `result` schemas, and the handler gets the calling page and frame (`Binding.Source`). A handler failure rejects the page's promise with its message; a defect rejects it with a fixed one. A document holds at most 4096 waiting calls per binding, and the name must be ASCII letters, digits, `_` or `$`, not starting with a digit (`/^[A-Za-z_$][\w$]*$/`). On WebKit, a context binding reaches a new popup as soon as it can rather than before its first script. Removal deletes the function and rejects the calls still waiting. A name the page or its context already exposes (two pages may each expose the same name) fails with `Binding.BindingError` (`NameTaken`). As with WebSocket routing, nothing is installed in a context that exposes nothing (`docs/decisions.md`, "Pay for what you use").
- **Init scripts in workers.** `workers: true` also runs a main-world script in the scope's dedicated workers started from then on, before their own script, and it may come `after` only scripts that do too. `clock.install(mode, { workers: true })` does the same for the clock, whose operations then reach the current workers as they reach documents. Firefox can't: WebDriver BiDi's preload scripts run in documents only (`initScripts.workers`). On Chromium a worker that gets them pauses before its first script, where its global is whole (QUIRKS.md, Q187).
- **Init scripts keep one order everywhere:** the context's before the page's, then the order they were added in. `after` states a dependency, in force and of equal or broader scope, and a script runs only if each one it comes after ran in that document without throwing; a dependency removed stops its dependents. A script runs as its document starts, before `document.documentElement` exists, in every frame, cross-site ones included; added to a loaded page, it runs from the next document. On Firefox, a same-origin iframe's or popup's first document keeps the window of its initial `about:blank`, and WebDriver BiDi runs preload scripts only in a new window, so the script runs only in that blank document: what it put on `window` carries over, but the loaded document gets no run of its own (`initScripts.reusedWindow`: partial). One that throws is the page's `UncaughtException`. `world: "isolated"` is one isolated world of the caller's, apart from the engine's and the page's, where `page.evaluate` will run; WebKit has none for init scripts. On Firefox a `{ source }` or `{ path }` script runs inside a function, so its top-level declarations aren't globals; a function's are its own on every backend, since it runs as a call.

## Locators, actions, and actionability

`nth(index)` selects a match counting from 0. Negative indexes and indexes at or past the number of matches
select nothing; strict reads fail with `NoMatch` and actions wait for a match until their deadline. `first`
and `last` select the first and last match separately, and select nothing when the list is empty. Errors and
traces preserve the selection as written: `nth(0)`, `nth(-1)`, `first`, or `last`.

Pressed, expanded, and selected share readers between role filters and snapshots. ARIA keywords are ASCII case-insensitive, without trimming. Pressed is supported on buttons: absent or invalid values match false, and mixed matches neither boolean. Selected is supported on gridcell, option, row, tab, rowheader, columnheader, and treeitem: absent or invalid values match false. Expanded is supported only on expansion roles: absent matches neither boolean, and every present value other than true matches false. Native option.selected takes precedence over aria-selected; native details.open takes precedence over aria-expanded. Snapshots emit these positive markers only for exactly true, and `pressed=mixed` for a mixed pressed button, ignoring attributes on unsupported roles. Native details is an exception: open details emits expanded even with its ordinary group role, but group expanded filters still fail as invalid selectors. No expansion state is inferred for summary. These are Strider query and snapshot policies, not promises to reproduce browser accessibility trees; native precedence can differ from browser accessibility state.

Checked state uses the native checked property for checkbox and radio inputs. ARIA roles `checkbox`, `radio`, `switch`, `menuitemcheckbox`, `menuitemradio`, `option`, and `treeitem` use `aria-checked`. ARIA keywords `true`, `false`, `mixed`, and `undefined` are recognized ASCII case-insensitively, without trimming. `mixed` is false on radio, menuitemradio, and switch; on checkbox, menuitemcheckbox, option, and treeitem it matches neither boolean filter and reads false for boolean reads and actions. Absent, empty, undefined, and unrecognized values read false on all seven roles, so `check` on an option or treeitem without `aria-checked` clicks it and then requires `aria-checked="true"`, failing with `StateUnchanged` when the page doesn't set it. Snapshots emit checked for boolean true and `checked=mixed` for mixed. Native indeterminate inputs match neither boolean filter; reads retain native checked, while snapshots mark them `checked=mixed` instead of checked. Ordinary native options read unchecked unless they have a checked token. `aria-selected` and native option selection remain independent.

```ts
interface ReadonlyLocator extends Queries<ReadonlyLocator>, Pipeable, Equal.Equal, Inspectable {
  // queries are relative to this locator
  locator(other: ReadonlyLocator): ReadonlyLocator       // other's query inside each match; its nth counts per match
  within(other: ReadonlyLocator): ReadonlyLocator        // other.locator(this)
  readonly page: Page.ReadonlyPage                       // the page it was built from, the same object; Page on Locator
  readonly normalize: Effect<ReadonlyLocator, LocatorError>  // an ordinary locator for the one match, generated in its page
  frame(iframe: ReadonlyLocator): ReadonlyFrameLocator
  filter(options: FilterOptions): ReadonlyLocator        // has, hasNot (RelativeLocator), hasText, hasNotText, visible
  and(other: ReadonlyLocator): ReadonlyLocator
  or(other: ReadonlyLocator): ReadonlyLocator
  nth(index: number): ReadonlyLocator
  readonly first: ReadonlyLocator                        // pure derivations are plain properties
  readonly last: ReadonlyLocator
  describe(label: string): ReadonlyLocator               // used in errors and traces
  readonly description: Option<string>                   // describe's label on this locator; derived ones have none
  // one-shot reads: no waiting, no retry; strict, so exactly one match (count and all excepted)
  readonly count: Effect<number, LocatorError>
  readonly readText: Effect<string, LocatorError>        // the engine's text, which getByText matches; not innerText
  readonly readInnerText: Effect<string, LocatorError>   // an HTML element's innerText, as laid out; else WrongElement
  readonly readValue: Effect<string, LocatorError>       // an input's, a textarea's or a select's; else WrongElement
  readonly readHtml: Effect<string, LocatorError>        // outerHTML
  readonly isVisible: Effect<boolean, LocatorError>
  // Same Editable predicate as actions/expectations; unsupported kinds return false. Strict, immediate read.
  readonly isEditable: Effect<boolean, LocatorError>
  readonly isEnabled: Effect<boolean, LocatorError>
  readonly isChecked: Effect<boolean, LocatorError>      // a checkbox's, a radio's or an ARIA checkable's; else WrongElement
  readonly all: Effect<ReadonlyArray<ReadonlyLocator>, LocatorError>   // pinned to the current nth matches
  readAttribute(name: string): Effect<Option<string>, LocatorError>
  readonly boundingBox: Effect<Option<Locator.BoundingBox>, LocatorError> // main-frame viewport CSS pixels
  snapshot(options?: Snapshot.Options | undefined): Effect<Snapshot.Snapshot<ReadonlyLocator>, LocatorError>   // this element's subtree
  evaluate<Args extends ReadonlyArray<unknown>, B>(      // the isolated world, with the element first; strict: exactly one match
    fn: (element: Element, ...args: Args) => B | Promise<B>, ...args: Args
  ): Effect<JSHandle.Serialized<B>, LocatorError>
  evaluateAll<Args extends ReadonlyArray<unknown>, B>(   // one current match-set snapshot, including an empty array
    fn: (elements: Array<Element>, ...args: Args) => B | Promise<B>, ...args: Args
  ): Effect<JSHandle.Serialized<B>, LocatorError>

}

`evaluateAll` resolves membership once and transfers node bindings into the caller's isolated world. It never
waits for matches and never requires uniqueness. No array handle survives the call. Resolution and callback
dispatch are separate: DOM changes may occur between them, and the snapshot's nodes may be detached. The callback's
synchronous code runs in one JavaScript turn; an async callback may observe DOM changes across awaits. Arguments
and results use evaluation's by-value serialization. Inspect access, isolated-world capability refusals and the
operation deadline apply as for `evaluate`; a timeout after dispatch cannot cancel JavaScript already running.


interface Locator extends ReadonlyLocator {             // queries, chainers and first/last return Locator
  evaluateHandle<Args extends ReadonlyArray<unknown>, B>(   // evaluate's resolution, the result as a scoped handle
    fn: (element: Element, ...args: Args) => B | Promise<B>, ...args: Args
  ): Effect<JSHandle.JSHandle<Awaited<B>>, LocatorError, Scope>
  click(options?: ClickOptions | undefined): Effect<void, LocatorError>
  dblclick(options?: DblclickOptions | undefined): Effect<void, LocatorError>
  tap(options?: PointerOptions | undefined): Effect<void, LocatorError>              // touch
  hover(options?: PointerOptions | undefined): Effect<void, LocatorError>
  check(options?: PointerOptions | undefined): Effect<void, LocatorError>            // confirms it became checked
  uncheck(options?: PointerOptions | undefined): Effect<void, LocatorError>
  focus(options?: ActionOptions | undefined): Effect<void, LocatorError>
  selectText(options?: ActionOptions | undefined): Effect<void, LocatorError>
  blur(options?: ActionOptions | undefined): Effect<void, LocatorError>
  clear(options?: ActionOptions | undefined): Effect<void, LocatorError>
  scrollIntoView(options?: ActionOptions | undefined): Effect<void, LocatorError>    // the toolkit's scroll
  fill(value: string | Redacted<string>, options?: ActionOptions | undefined): Effect<void, LocatorError>
  press(key: Keyboard.Key | string, options?: PressOptions | undefined): Effect<void, LocatorError>   // modifiers
  pressSequentially(text: string | Redacted<string>, options?: TypeOptions | undefined): Effect<void, LocatorError>   // delay default 0
  dispatchEvent(type: string, options?: DispatchEventOptions | undefined): Effect<void, LocatorError> // untrusted native event; explicit eventClass (default Event), init by value
  selectOption(choice: SelectOption | ReadonlyArray<SelectOption>, options?: ActionOptions | undefined): Effect<ReadonlyArray<string>, LocatorError>   // { value } | { label } | { index }: exactly one, always stated; succeeds with the values of the chosen options selected after it, in document order
  setInputFiles(files: FileInput.FileInput | ReadonlyArray<FileInput.FileInput>, options?: ActionOptions | undefined): Effect<void, LocatorError>
  dragTo(target: ReadonlyLocator, options?: DragOptions | undefined): Effect<void, LocatorError>
  drop(payload: DropPayload, options?: DropOptions | undefined): Effect<void, LocatorError>   // { files?, data? }; options add position; a refused drop is DropRefused
}

interface ActionOptions {                                // readiness actions take these
  readonly checks?: Checks | undefined                   // overrides for the action's documented checks
  readonly trial?: boolean | undefined                   // run every check, dispatch nothing; default false
}
interface DispatchEventOptions {
  readonly trial?: boolean | undefined // resolve the target, dispatch nothing; default false
  readonly eventClass?: "Event" | "CustomEvent" | "MouseEvent" | "KeyboardEvent" | "PointerEvent" | "FocusEvent" | "WheelEvent" | "InputEvent" | "DragEvent" | "TouchEvent" | "DeviceOrientationEvent" | "DeviceMotionEvent" | undefined // default Event; stock WebKit has no DeviceOrientationEvent or DeviceMotionEvent (Unsupported)
  readonly init?: Readonly<Record<string, unknown>> | undefined // by value; bubbles/cancelable/composed default true
}
interface Checks {                                       // stable: default frames per backend, shown in spans and errors
  readonly rendered?: boolean | undefined                 // default true for pointer actions, false otherwise
  readonly visible?: boolean | undefined; readonly enabled?: boolean | undefined; readonly editable?: boolean | undefined
  readonly notInert?: boolean | undefined; readonly inViewport?: boolean | undefined; readonly receivesPointer?: boolean | undefined
  readonly stable?: boolean | { readonly frames: number } | undefined
}
interface PointerOptions extends ActionOptions {
  readonly position?: Mouse.Point | undefined            // CSS pixels from the element's padding box; default the first reachable fragment centre (viewport and parent-frame clipped; first geometric centre when receivesPointer is disabled)
  readonly modifiers?: ReadonlyArray<Keyboard.Modifier> | undefined
}
interface DblclickOptions extends PointerOptions {
  readonly button?: Mouse.Button | undefined             // default "left"; "back" and "forward" need input.sideButtons
  readonly steps?: number | undefined                    // moves from the pointer's position before the press; default 1
}
interface ClickOptions extends DblclickOptions {
  readonly clickCount?: number | undefined               // presses in a row, the n-th counting n; default 1
}

// FileInput: the brand is required, so paths can't be confused
declare const local: (path: FilePath.Local | string) => FileInput   // native path when launched; caller contents uploaded when attached
declare const remote: (path: FilePath.Remote) => FileInput          // already on the browser's host (BiDi input.setFiles semantics)
declare const bytes: (name: FileName | string, mimeType: MimeType | string, data: Uint8Array) => FileInput

// Locator.relative: only valid inside filter({ has })
declare const relative: Queries<RelativeLocator>
page.getByRole("row").filter({ has: Locator.relative.getByRole("button", { name: "Delete" }) })

// Locator.xpath: an XPath expression for locator(selector: string | XPath); a string is always CSS
declare const xpath: (expression: string) => XPath
page.locator(Locator.xpath("//li[normalize-space()='Two'] | //li[@id='three']"))   // from the document
page.locator("ul").locator(Locator.xpath("//li"))     // chained: a leading "/" reads as "./", inside each match
page.locator("ul").locator(Locator.xpath(".//a | .//b"))   // only the start is rewritten: "//a | //b" would search the document for b
item.locator(Locator.xpath(".."))                     // other axes reach where XPath says
row.filter({ has: Locator.relative.locator(Locator.xpath("./td[2][.='Paid']")) })
```

An XPath locator runs `document.evaluate` as an ordered node snapshot and keeps only its element nodes, in
document order, so text and attribute nodes are skipped and a union matches both sides. From a page, or after
`frame()`, the context node is the document; chained, it is each match so far, and an expression that starts with
`/` is evaluated from it (`//li` as `.//li`). Only the start is rewritten, as Playwright does: in `//a | //b` the
second branch searches the whole document, so a scoped union is written `.//a | .//b`, and a bare `/` is the root
of the element's tree. XPath doesn't cross into a shadow root, though chained from an element inside one it
searches that shadow tree. There is no namespace resolver: unprefixed names match HTML elements and a prefix is
invalid. A malformed expression, a prefix, or a result that isn't a node set (`count(//li)`) fails with
`InvalidInput` (`expected: "an XPath expression"`) when the locator is used, without waiting, even under a scope
that matches nothing: each resolve checks the expression as written from a detached element. It is a query step of the engine already in
each page, so a page that never uses one does no XPath work. Errors and traces describe it as
`locator(Locator.xpath("…"))`.

`fill` requires a string (also inside `Redacted`); other runtime values fail with `InvalidInput` before browser dispatch.
For number inputs, it accepts empty clearing or a finite HTML floating-point string: optional minus, digits with an
optional fractional part (or a leading decimal point and digits), and an optional exponent (`1e2`). Whitespace,
a leading plus, a trailing decimal point, hexadecimal, and non-finite values fail with `InvalidInput` before focus,
selection, or mutation. The input's min, max, and step do not restrict fill. Redacted values never appear in
diagnostics.

In a design-mode document, filling a non-input target first blurs a different active input or textarea, including
one inside open shadow roots, then resolves the target and checks its readiness again before selecting its contents.
Blur handlers can therefore replace the target or make the action wait. If refocusing prevents preparation until
the deadline, the timeout reports focus preparation in its history. Firefox cannot focus an input inside a top-level design-mode
document, so filling that input is unsupported; text intended for it can reach the document body instead.
Strider does not change design mode or synthesize input to work around this browser limitation.

`selectText` waits for one visible match, follows labels and their noninteractive descendants to the associated
control, and attempts to focus the target. Descendants of buttons and button, checkbox, or radio roles target
that interactive ancestor. Inputs and textareas use native `select()`; other elements use a DOM range over their
contents. Number inputs support selection; inputs without selectable text, such as checkboxes, can succeed
without selecting text. Native behavior depends on the browser and input type; Strider does not emulate selection.
It requires owned access, works inside frames, and makes no enabled, editable, inert, viewport, stability, or pointer checks. Native focus may scroll.
Multiple matches fail with `StrictViolation`. Missing or hidden matches wait under the current deadline.
Visibility is checked on the matched element before label retargeting. `trial: true` leaves focus and selection
unchanged; `checks: { visible: false }` bypasses visibility. There is no blanket force.
Focus or selection handlers can change the resulting selection. The action does not insert text or emit input/change events.

- **How a locator finds elements** is CONCEPTS.md §8, Queries: one engine of ours, in each document's utility world, the same on every backend. Text is text content with whitespace collapsed, never `innerText`; `getByText` finds the smallest element that says it, the locator's own element included when it is chained, while the other queries search inside it; `getByRole` uses the explicit or HTML-AAM implicit role and the accname 1.2 name. Presentation roles are cancelled by focusability or applicable global ARIA attributes, falling back to the implicit role rather than another role token. Required structural children inherit the exact `none` or `presentation` token, except when their own explicit non-presentational role or conflict restores semantics. Ordinary descendants and nested lists/tables keep their roles. Tabindex conflicts follow HTML integer parsing (ASCII whitespace, optional sign, leading digits, trailing text ignored): `0.5` and `2abc` make an otherwise enabled element focusable, while non-ASCII leading whitespace does not. This differs from pinned Playwright’s JavaScript number conversion for `2abc` and non-ASCII whitespace.
- **Actionability is the CONCEPTS.md §8 predicate set**, evaluated together in the target document per attempt, with frame bounds read from each parent document. Except for `dispatchEvent`, an attempt checks in the page for up to a second, waiting for rendering according to its checks and retrying at each animation frame; when the checks pass, the action takes the page's input permit, checks once more, and dispatches (CONCEPTS.md §5, Actions). At the deadline it fails with `Timeout{phase}`, `waitingForCondition`, or `resolving` when nothing ever matched, whose hint explains the last reason: "Another element covers the element's action point: div.toast "Saved"". Each action documents its checks:
  - `click`, `dblclick`, `tap`, `check`, `uncheck`, `dragTo`: rendered, visible, stable, enabled, notInert, inViewport (scrolling into view), receivesPointer; a drag's target is checked rendered, visible, enabled, notInert, and inViewport, with receivesPointer disabled (its default is the first geometric fragment centre, even when covered); `drop`: visible, enabled, notInert, and inViewport (scrolling into view);
  - `hover`: rendered, visible, stable, enabled, notInert, inViewport, receivesPointer;
  - `fill`, `clear`: visible, enabled, editable, notInert;
  - `focus`, `press`, `pressSequentially`: notInert; `selectText`: visible; `scrollIntoView`: stable;
  - `selectOption`: visible, enabled (the select and every option a choice matches, or its optgroup, though a select without `multiple` selects only the first); `setInputFiles`, `dispatchEvent`: none.

  An action needs its element reachable; visible means a person can see it. Actions accept an element with `opacity: 0` on itself or any ancestor. For that element, `isVisible` returns false, `Expect.toBeVisible` waits, and `filter({ visible: true })` excludes that element; `filter({ visible: false })` includes it. Opacity alone does not make an action wait for a fade-in.

  An action's `visible` check requires CSS visibility, content visibility, and a nonempty box. An element with `display: contents` has no box, so it needs a visible child element or visible text instead. Pointer actions require their action point to receive the pointer, so a covering element blocks them. Enabled is read on the target and on its control: an element inside a `button`, `[role=button]`, `[role=checkbox]`, or `[role=radio]`, other than an input, textarea, select, or editable content, is enabled only when it and that nearest control both are, found through assigned slots and shadow roots, so a click on a span inside a disabled button waits with `Disabled`; `isEnabled`, `toBeEnabled`, and `toBeDisabled` read it the same way. `aria-disabled="true"` disables only an element whose role supports it (the ARIA widget roles, `application`, `group`, and their subclasses), set on the element or an ancestor; a nearer `aria-disabled="false"` doesn't re-enable it, and a heading or plain text inside a wrapper with `aria-disabled` stays enabled. Non-pointer actions accept transparency without a pointer hit test: `fill` and `clear` require enabled, editable, and not inert; `focus`, `press`, and `pressSequentially` require not inert; `selectOption` requires enabled, every option a choice matches included; `scrollIntoView` requires stability. Without `visible`, `focus`, `press`, and `pressSequentially` act on an element with no size, such as an empty `tabindex` element, and `scrollIntoView` scrolls to an element with `visibility: hidden` or no height; `scrollIntoView` still waits, whatever its checks, with `NotVisible` while the element has no layout box, as under `display: none` on it or an ancestor. A `display: contents` element has no box of its own and passes when content it shows has one, an element with a box or non-blank text, but the action doesn't scroll to that content. `setInputFiles` and `dispatchEvent` run no readiness checks.

  `rendered` defaults to true for `click`, `dblclick`, `tap`, `hover`, `dragTo` (both endpoints), `check`, and `uncheck`: pointer routing uses what the browser last drew. It defaults to false for `fill`, `clear`, `blur`, `focus`, `press`, `pressSequentially`, `selectText`, `selectOption`, `setInputFiles`, `drop`, and `scrollIntoView`. When enabled without stability, the first check waits for a drawn frame; stability independently samples the current rectangle across its requested rendering updates. Disabling `rendered` skips the initial frame wait, including the check under the input permit, but retains current-layout checks and frame waits while the target is not ready. Such actions never report the no-frame hint. A server-rendered input can be filled before hydration resets its value; wait for application readiness or enable `checks: { rendered: true }` for that call. A frame is not proof of hydration. On Chromium, pointer input into a cross-site frame is sent to that frame, not hit-tested from the page, so with `receivesPointer: false` a click reaches the frame's element even where an element of its parent covers it.

  Every action except `dispatchEvent` takes `checks` to override individual checks, recorded in its span; there is no blanket `force`. Default pointer points use client rectangles clipped to the viewport and every parent frame, in document order. With `receivesPointer` enabled, the first centre that hit-tests to the target or its descendant and to its iframe in every parent document is selected; for a target inside a `button`, `[role=button]`, `a`, or `[role=link]`, other than an `input`, `textarea`, `select`, or editable element, a hit anywhere in the nearest one, found through shadow roots and slots, counts, since the browser hands it a click on a `pointer-events: none` target; a covered first line can therefore give way to a later line. Only these centres are probed, rather than every exposed pixel. If no centre hits locally, the first geometric centre retains the local `Covered` result. If every locally reachable centre is covered in a parent, the first parent `Covered` result is retained. Each check obtains fresh candidates, including under the input permit. With `receivesPointer` disabled, the first geometric centre is used without probing coverage. Explicit offsets are never replaced by another fragment. With `inViewport` enabled, no geometrically remaining rectangle, or a target wholly clipped by an ancestor scroller, triggers scrolling and another check. Each document checks its own targets and routed iframes. Native intersections distinguish scroll-container clipping from non-scrollable clipping, independently of pointer coverage. A target in view that the pointer check finds covered, as by a fixed header the page was scrolled under, is scrolled with the next alignment of the cycle `end`, `center`, `start`, on both axes and instantly whatever the page's `scroll-behavior`, and checked again; the cycle's place carries across the action's rounds, and a cover that no alignment escapes fails with `Covered` at the deadline. An element of a parent document covering an iframe doesn't scroll anything. Already exposed fragment centres need no asynchronous observation. After any observation, the target is resolved again and all readiness conditions are checked together before proceeding; an observation never authorizes a replacement node. Disabling `receivesPointer` does not disable the scrolling for clipping, and disabling `inViewport` prevents both kinds. Disabling checks does not create a default point when none is visible: the action waits and eventually fails with `Timeout`. Explicit `position` and `targetPosition` remain padding-box offsets.
- **What each action sends.** Pointer actions are gestures built from the page's input state (CONCEPTS.md §5): `click` a move (`steps` moves from the pointer's position), then `clickCount` presses and releases, the n-th with a click count of n; `dblclick` two clicks, the second with a click count of 2; `tap` a touch start and end, with no touch emulation; `hover` a move; `dragTo` a press, `steps` moves with the button held, and the release on the target. `drop` sends no input: the page dispatches untrusted `dragenter` and `dragover` at the element's point, with one `DataTransfer` holding the files, then the data entries, and then `drop` if a `dragover` handler canceled, or else `dragleave` and a failure with `DropRefused`. Its files are read by the library (`FileInput.local` through the captured `FileSystem` and `Path`, launched or attached) and built in the page in chunks; `FileInput.remote` and an empty payload are `InvalidInput` before any event, and a document without the native `DataTransfer` and `DragEvent` constructors is `Unsupported{capability: "dom.eventConstructor"}`. `check` and `uncheck` send nothing when the element is already in that state, and otherwise click and read the state again, failing with `StateUnchanged` when the click didn't change it. Unchecking a checked native radio fails with `WrongElement` before input, including in a trial; check another radio in the group instead. Already-unchecked native radios remain no-ops, and page-managed ARIA radios can be unchecked. For a label or an ordinary descendant of its nearest DOM label, these actions use the selected element's own checked state first, then the label's associated control. They click the selected element and interpret `position` relative to it. When input is needed, Enabled must hold for both the selected target and its checked-state source, using native disabled, fieldset and ARIA-disabled semantics. A disabled source waits with Disabled evidence and times out without dispatch if it stays disabled; `checks.enabled: false` skips this check. The source is resolved again on each readiness pass, including under the input permit. Already-correct state still succeeds without input, and trial checks readiness without input. Association follows DOM parents without crossing a shadow root and uses only that label's control, never the ancestor label's own ARIA state. Descendant fallback checks both the DOM ancestor chain and the path through assigned slots and shadow hosts, stopping before the associated DOM label. Slot-added controls can be inspected only in open shadow roots. A control inside a closed shadow root can receive input before the action fails with `StateUnchanged`. Slot traversal adds refusals without choosing another label or skipping DOM guards; interactive ancestors above the associated label are outside this guard. It refuses buttons, inputs, selects, textareas, details, summaries, frames, embeds, objects, links with href (including SVG links with namespaced xlink:href), images with usemap, audio/video with controls, ARIA widget roles (button, checkbox, combobox, grid, gridcell, link, listbox, menu, menubar, menuitem, menuitemcheckbox, menuitemradio, option, radio, radiogroup, scrollbar, searchbox, separator, slider, spinbutton, switch, tab, tablist, textbox, tree, treegrid, and treeitem) and editable content, even when the associated state already matches. Refusal or a missing/non-checkable association is `WrongElement` before input. This does not change `isChecked` or checked expectations. `fill` focuses the element and selects its contents from the utility world, then inserts the value as text (`""` deletes it); an input whose value isn't typed (`date`, `color`, `range`, and their kin) has it set there, with `input` and `change`, and equivalent browser serialization (such as lowercase color hex or omitted zero seconds) is accepted. A malformed value, or a range value changed by clamping or rounding, is `InvalidInput` without changing the live value or sending those events. Validation runs before and after focus; changes made by a focus handler remain on refusal. In a design-mode document, fill guards native insertion against focus or selection leaving the target, including focus moving to an ancestor document from an iframe. It checks again only when native input was cancelled before any keyboard or input event was allowed; otherwise it fails without replaying input that may already have changed the page. On failure or interruption, later input waits until removal of the native insertion guards is confirmed. A cleanup failure warns and keeps page input blocked; close the page before sending more input. `press` and `pressSequentially` focus the element, then send keys. `blur` removes focus from exactly one match without visibility, enabled, or inert checks by default, sending no keyboard or pointer input; unfocused targets are unchanged and native focus events are preserved. Events follow the browser's native behavior. In stock WebKitGTK's MiniBrowser, when the page doesn't have focus (`document.hasFocus()` is false), the element gets `focusout` but no `blur` event. `focus`, `blur`, `scrollIntoView`, and `selectOption` act from the utility world, `selectOption` with `input` and `change` as a user's choice would, since a select's popup isn't something input can drive headless; it waits until each choice matches an option and, unless `checks.enabled` is false, until no matched option is disabled or in a disabled `optgroup`, even those a select without `multiple` won't select, since it selects only the first match. `setInputFiles` takes the element by value and hands its node to the backend. An element of the wrong kind fails at once, with `WrongElement` or `NotEditable`. A launched browser's local folder selects the files under it, with their paths from the folder, only where `upload.folders` is supported (Chromium); Firefox's WebDriver BiDi and stock WebKit's Automation take files only, so there a folder, local or remote, through an input or a file chooser, is `Unsupported` before the input changes. A local folder is recognized through the captured `FileSystem`, and without it by the adapter: Firefox's refusal of `input.setFiles`, or the launched stock WebKit host's own look at the path. On Chromium, which answers before it has listed a folder, the call returns once the input's `input`, `change`, or `cancel` event has run its page listeners, seen by a capture listener on the window in Strider's isolated world, installed before the page's scripts; a file chooser's handler applies the files within its own deadline. Chromium fires `input` and `change` once it has listed the folder, even for the files the input already held, and `cancel` only when it declines to list it. Where a page listener can run first and stop the event, the call fails with `Deadline.Timeout` at its deadline although the input holds the files: a `cancel` from an input in a shadow tree, stopped on the input's root, since `cancel` and `change` don't leave the tree and only `input` does; any of the three from an input under a closed shadow root, which hides the input from the window's view of the event, stopped on the input's root; a document open before Strider attached, or replaced by `document.open()`, whose page added its listener first; and a page or frame that refused that setup script.
- **The first trusted event is guarded** (CONCEPTS.md §8). The page can change between the checks and the input: a toast appears over the button. Just before a pointer gesture is sent, under the input permit, the engine arms capture-phase listeners for its pointer, mouse, touch, and click events; if the first lands outside the element that must receive the pointer, as the paragraph above defines it (the target's nearest enclosing `button`, `[role=button]`, `a`, or `[role=link]`, found through shadow roots and slots, or else the target; an `input`, `textarea`, `select`, or editable target itself), it and the rest of the gesture are stopped before the page's handlers see them, and the action checks again, its history saying `Covered` and its span recording the attempt. The guard belongs to the `receivesPointer` check: an action that disables it arms no guard, and its gesture lands on whatever covers the element. `hover` is unguarded: hover effects are what it is for.
- **A synthetic HTML drag.** `dragTo(target, { html: "synthetic" })` has the page dispatch an HTML drag's events from the isolated world, sharing one `DataTransfer`: `dragstart` and `drag` on the element, `dragenter` and `dragover` at the target's point, `drop` there when a `dragover` handler accepted it or else `dragleave`, and `dragend`. The events are untrusted, which the option's name says, and it works on every backend; the element and the target must be in one document (`InvalidInput` otherwise), and a document without the native `DataTransfer` and `DragEvent` constructors fails with `Unsupported{capability: "dom.eventConstructor"}` before any event. Chromium and WebKit ignore the `dropEffect` set on such a `DataTransfer`, so `dragend` sees `"none"` there (Q186). `"native"` is the default, and its `Unsupported` names `"synthetic"`.
- **Modifiers are keys, and a capability.** An action's `modifiers` are pressed before its gesture and released after, in one dispatch, as well as set on the events. WebKit's pointer events can't carry them, so a pointer action with modifiers fails there with `Unsupported{capability: "input.pointerModifiers"}` before anything is sent. An HTML drag (`draggable="true"` on the element or an ancestor) needs `input.dragAndDrop`: Chromium finishes it, by intercepting the drag and dropping it with drag events; Firefox starts a drag and never drops it, and stock WebKit starts one that its Automation's mouse can't move, since WebKitGTK hands it to GTK's drag and drop, so there `dragTo` fails with `Unsupported`. On Chromium, a native HTML drag between a page and a cross-site iframe is incomplete. The document it leaves fires no `dragleave` or `dragend`. From the page into the iframe, the drag doesn't start with one move (the default `steps`), since the held move goes to the iframe rather than the page that got the press; with more, the iframe fires no `dragenter`, `dragover`, or `drop`. From the iframe onto the page, one move drops, but with more the page fires none of the three. Chromium's drag events go to the frame under each point, and nothing enters the drag into a frame it moves into or leaves the frame it moved out of. Pointer events, and HTML drags within one document, are unaffected.
- **Locator failures are `Locator.LocatorError`,** for actions and reads alike, with `operation` and `locator` naming what was attempted. Its own reasons are `StrictViolation{count, candidates, suggestions}`, `NoMatch` (a read, which never waits, found nothing), `WrongElement{expected, element}`, `StateUnchanged{expected}` (`check` or `uncheck` clicked and the state stayed), `StaleRef{why}`, `NotEditable{element}`, `FileUnreadable{path}`, and `DropRefused` (no `dragover` handler accepted a `drop`); the shared ones are `InvalidInput`, `EvaluationThrown`, `NotSerializable`, `NotPermitted`, `Unsupported`, and `BackendFailure`.
- **Strictness.** An action needs exactly one match, and ambiguity fails immediately with `StrictViolation`. There is no retry window. Strictness counts every match, hidden ones included, and the hint says when narrowing would fix it, e.g. "1 of 2 matches is visible; add `.filter({ visible: true })`". If duplicates are expected to be transient (a fading toast), say so in the code: `yield* toast.pipe(Expect.toHaveCount(0))` before acting.
- **`has:` takes only a `RelativeLocator`.** That makes Playwright's silent "page-rooted locator inside `has`" mismatch a type error.
- **Once only.** An action dispatches at most once per call. If a later step fails after input may have reached the page, the error carries that evidence and the action is never replayed. The exception is input a guard stopped before its native mutation: an intercepted pointer gesture, or design-mode fill whose insertion was cancelled before any text was inserted.
- **Bounding boxes describe browser rects.** `boundingBox` reads the browser's own axis-aligned border rect in main-frame viewport CSS pixels, composed through child frames including their borders and padding. Scrolling can make coordinates negative. It returns `None` for elements without layout boxes (`display: none`, `display: contents`), but retains hidden, transparent, and zero-size boxes. It never scrolls, focuses, or waits for visibility. Target transforms, motion paths, and camera clipping follow the browser's `getBoundingClientRect`; this is not an original-corner or painted-pixel hull. Reliable native frame point conversion includes transformed frame planes on Chromium and WebKit. Firefox frame rect composition supports positive axis-aligned scaling, CSS zoom, and translation; rotation, skew, reflection, 3D, perspective, and motion paths on frame ancestors fail with descriptive typed `Unsupported`. Browser defaults are unchanged and no launch profile or preference is required. Geometry runs only for this read.
- **Reads are strict and immediate.** A read needs exactly one match: several fail with `StrictViolation`, as an action does, and none fails at once with `NoMatch`, since a read never waits. `readText` is the engine's text, the whitespace-collapsed text content `getByText` matches, so a locator found by a text reads that text back. `readInnerText` is the browser's `innerText`, as it is, neither trimmed nor collapsed: it depends on layout and styles, so engines can differ, and only an HTML element has it, so an SVG or MathML element fails with `WrongElement`, as `readValue` of a `div` does. `count` and `all` take any number of matches.

## Keyboard, mouse, frames, and handles

```ts
// Keyboard: keys to whatever has focus; input to one page is serialized
interface Keyboard {
  press(key: Key | string, options?: PressOptions | undefined): Effect<void, KeyboardError>   // modifiers
  pressSequentially(text: string | Redacted<string>, options?: TypeOptions | undefined): Effect<void, KeyboardError>   // delay default 0
  insertText(text: string | Redacted<string>): Effect<void, KeyboardError>   // no key events, as an input method
  hold(key: Key | string): Effect<HeldKey, KeyboardError, Scope>
}
// Mouse: coordinates, for canvas-like UIs; CSS pixels from the viewport's top left
interface Mouse {
  readonly position: Effect<Point>                       // mutable state, so read through an Effect
  move(to: Point, options?: MoveOptions | undefined): Effect<void, MouseError>   // steps default 1
  click(at: Point, options?: ClickOptions | undefined): Effect<void, MouseError>   // button, clickCount, steps, modifiers; no actionability: there is no element
  hold(button: Button): Effect<HeldButton, MouseError, Scope>
  wheel(delta: Point): Effect<void, MouseError>
}
interface HeldKey { readonly release: Effect<void> }     // idempotent; the scope's finalizer becomes a no-op (HeldButton likewise)

// Locator
interface ReadonlyFrameLocator extends Queries<ReadonlyLocator> {   // an iframe's document, entered by its element; lazy like any locator
  readonly owner: ReadonlyLocator                        // the iframe element
  locator(other: ReadonlyLocator): ReadonlyLocator       // other's query in the iframe's document
  frame(iframe: ReadonlyLocator): ReadonlyFrameLocator
  readonly anyFrame: ReadonlyAnyFrameLocator             // searches this frame's document and the frames under it
  readonly resolve: Effect<Frame.ReadonlyFrame, LocatorError | TargetGone | Timeout>   // the frame the iframe holds now
}                                                        // FrameLocator: the same queries returning Locator, and
                                                         // addScriptTag and addStyleTag, as Page's, in the frame's
                                                         // current document, and resolve giving a Frame
interface ReadonlyAnyFrameLocator extends Queries<ReadonlyLocator> {   // the one document of a search a chain matches in
  locator(other: ReadonlyLocator): ReadonlyLocator       // other's query in that document
  frame(iframe: ReadonlyLocator): ReadonlyFrameLocator   // an iframe built from this search
}                                                        // AnyFrameLocator: the same, returning Locator and FrameLocator

// Frame
interface ObservedFrame {                                // one frame by its identity: kept through its own navigations,
  readonly id: Target.NavigableId                        // ended when it detaches; the page's own id for its top frame
  readonly page: Page.ObservedPage
  readonly status: Watchable<Status>                     // Attached { url, document: Option<DocumentStatus> } | Detached;
}                                                        // waiting on it is the frame's load-state wait
interface ReadonlyFrame extends ObservedFrame {          // no queries: a frame by id may have no iframe a locator reaches
  evaluate<Args, A>(fn, ...args): Effect<Serialized<A>, FrameError | TargetGone | Timeout>   // isolated world
}
interface Frame extends ReadonlyFrame {
  goto(url: string, options?: Page.GotoOptions): Effect<PageNavigation, FrameError | TargetGone | Timeout>
  evaluateInMainWorld<Args, A>(fn, ...args): Effect<Serialized<A>, FrameError | TargetGone | Timeout>
  evaluateHandle<Args, A>(fn, ...args): Effect<JSHandle<Awaited<A>>, FrameError | TargetGone | Timeout, Scope>
}                                                        // stock WebKit: a child frame's goto waits for "commit" only

// JSHandle
interface JSHandle<A = unknown> extends Pipeable, Inspectable {   // a value in one realm, owned by the scope that acquired it
  readonly realm: Target.RealmId                         // fixed: a handle never moves between realms
  evaluate<Args extends ReadonlyArray<unknown>, B>(fn: (value: A, ...args: Args) => B | Promise<B>, ...args: Args):
    Effect<Serialized<B>, JSHandleError>
  evaluateHandle<Args extends ReadonlyArray<unknown>, B>(fn: (value: A, ...args: Args) => B | Promise<B>, ...args: Args):
    Effect<JSHandle<Awaited<B>>, JSHandleError, Scope>
  readonly properties: Effect<ReadonlyMap<string, JSHandle>, JSHandleError, Scope>   // own enumerable, each getter once
  readonly read: Effect<Serialized<A>, JSHandleError>    // the value itself, by value
  readonly release: Effect<void>                         // early release; idempotent
  toString(): string                                     // realm and a preview from the call that made it
}
```

- **Held input is scoped.** `hold` acquires a key or button and releases it when `release` runs or its scope closes, and on interruption, in reverse order (CONCEPTS.md §5). A failed step never leaves Shift held down. Later gestures carry what is held: a click while Shift is held is a Shift-click, and moves while a button is held are a drag. A release that fails on a live page leaves its input state unknown, so the next gesture on the page fails with `BackendFailure` rather than acting with a key that may still be down.
- **Keys are UI Events `key` values:** `"Enter"`, `"a"`, `"ArrowDown"`, `"Shift"`. Named keys come from a table of ours, and characters from a layout, `UserContext.Options.keyboardLayout` (`Keyboard.Layout`: `us`, the default, `uk`, `de`, `fr`, `es`, `it`), generated from Unicode CLDR's Windows layouts: a character is typed by the layout's key, with Shift or AltGr held as it says (AltGr as a key, `AltGraph`, never a modifier flag), one only a dead key reaches as the dead key then its other key, and one the layout lacks, such as `é` on `us`, as a key that types it. Firefox sends each character as its value, so the page sees the layout's `key` but a US `code` and no AltGr or dead-key presses (`input.keyboardLayout`, `partial`; QUIRKS.md, Q189); WebKit's key events don't carry the modifiers held (Q188). A key's UI Events `code` names its place instead (docs/decisions.md): `ShiftRight` and the other right-hand modifiers, `Numpad0`–`Numpad9`, `NumpadAdd`, `NumpadEnter` and the rest of the keypad, typed with Num Lock on, so `Numpad1` types `1`, every code a layout types on (`KeyW`, `Digit1`, `BracketLeft`), whose `key` is what the context's layout types there (`z` for `KeyW` on `fr`, its Shift character with Shift held), and the audio and media keys (`AudioVolumeMute`, `MediaPlayPause`), whose `key` is their code. Bare `Shift`, `Control`, `Alt`, and `Meta` are the left-hand keys, the same press as `ShiftLeft` and the rest. Each key event carries its `location`; CDP places a keypad key with `isKeypad`, WebDriver BiDi sends its own keys for the right-hand modifiers and the keypad (WebDriver's own key table places the keypad's Enter at the left, so Firefox reports location 1 for it), and stock WebKit's Automation its `ShiftRight` and `NumberPad` keys. What a backend can't send is refused with `Unsupported` before anything is sent: the media keys off Chromium (`input.mediaKeys`), and, where `input.keyboardLayout` isn't `supported`, a code whose character, with the Shift held or asked for, a US keyboard has elsewhere (`KeyQ` on `fr`, `Digit2` with Shift on `de`), checked against the input state under the input permit in `press`, `Locator.press`, and `hold` alike, and, on stock WebKit, `NumpadEnter`; and where `input.modifierSides` is unsupported (Firefox, whose actions track a held key by its value, and stock WebKit, which sends no event for the second side), a modifier's one side while its other is held. `hold` turns its key with a held Shift as `press` does, and releases the key it held. Modifiers are an option, `press("a", { modifiers: ["Control"] })`, never a `"Control+A"` syntax. `insertText` inserts without key events on every backend, in the focused element of whichever frame holds the focus, and so does `fill`, except that `fill("")` presses Delete: the page gets a cancelable `beforeinput` and then `input`, and a canceled `beforeinput` inserts nothing. CDP inserts with `Input.insertText`. WebDriver BiDi has no command for it and stock WebKit's Automation inserts only by key, so on Firefox and stock WebKit the engine inserts with the page's editing command, `execCommand("insertText")`, the one `Document.prototype` had when the engine installed. Firefox's command fires no `beforeinput`, so there the engine dispatches it first, untrusted, which Firefox's `input.insertText` capability, `partial`, says.
- **The mouse acts by coordinates, and checks nothing.** `move` goes from the pointer's position in `steps` moves, `click` takes `clickCount`, `steps`, and `modifiers`, the buttons are left, right, middle, back, and forward (the last two `MouseEvent.button` 3 and 4, refused without `input.sideButtons`; Chromium goes back or forward in history on them unless the page cancels `mouseup`), `wheel` scrolls at the pointer, and `position` reads where the page's input state says the pointer is.
- **Each input module has its own error,** `Keyboard.KeyboardError` and `Mouse.MouseError`, with the shared reasons: an unknown key is `InvalidInput`, and a modifier on WebKit's pointer is `Unsupported`.
- **Frames are entered, not held.** A frame locator re-resolves its iframe element on every attempt, like any locator; the frame tree as state is `page.frames`. A frame's `name` is what the browser reports each time the frame navigates: its iframe's `name` attribute, or its `id` where it has none; Chromium reports the frame's `window.name` instead once the frame has set it and navigated, and gives a cross-site frame no `id` fallback, while stock WebKit keeps the element's name. It is `None` for a frame the browser reports no name for, for the page itself on every browser, and for every frame on Firefox, whose WebDriver BiDi reports no frame names.
- **A frame is a boundary in a locator's steps.** `page.frame(iframe)` takes any locator of the page for the iframe, one in a frame included; `frameLocator.frame(iframe)` takes one built from that frame locator; `locator.frame(iframe)` takes one built from that locator, or applies the iframe's query under it. The iframe must be the one match, an iframe, or the operation says so (`StrictViolation`, `WrongElement`); a frame not there yet is an element not there yet, waited for by actions and expectations and `NoMatch` for a read. `and` and `or` take locators in the same frame.
- **A locator can run inside another.** `locator.locator(other)` runs `other`'s steps from each of this locator's matches, so `nth`, `first` and `last` in them count within each match, and gives each element once, in document order; `frameLocator.locator(other)` runs them in the iframe's document. `within(other)` is `other.locator(this)`. `other` is built from the page or from the same frame: the frames it shares with this locator are left out, so `frame.locator("div").locator(frame.locator("input"))` finds the inputs in the frame's divs. One in another frame, from another page, or a snapshot's ref, which names one element wherever it is, is a defect. `page` is the page handle the locator was built from, the same object, at its access: a `ReadonlyPage` from a read-only page's locator, and the snapshot's page for a ref. `anyFrame.locator(other)` takes the same locators, in the one document of the search.
- **`normalize` names the one match with the queries a person would write.** It resolves the locator now, strictly and without waiting (`NoMatch`, `StrictViolation`, `StaleRef` for a ref the page no longer holds), and the engine in the element's document returns the first of these that matches that element alone there: `getByTestId` (the context's attribute), `getByRole` with the accessible name, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, `getByText` for text of up to 80 characters, each exact, then CSS from the element's id or `name` attribute, then its tag and `nth`; an element none of these finds alone fails with `WrongElement`. Each iframe or frame on the way is named the same way in the document that holds it, innermost first, through the runtime's frame tree, so cross-origin frames and framesets work the same, and the parts are joined by `frame`. This is how a snapshot's ref becomes a locator that can survive a re-render: nothing is stored in the snapshot. A locator that falls back to a position names whatever is in that place later, not the element.
- **A search across frames is opt-in, and strict across them.** `page.anyFrame` searches the page's document and every frame under it, at any depth; `frameLocator.anyFrame` searches that frame's document and the frames under it, not its parents. Its type, `Locator.AnyFrameLocator`, has a frame locator's queries and `frame(iframe)`, for an iframe built from the same search; the entered frame's subframes aren't searched unless `anyFrame` is added again. It has no `owner` and no `addScriptTag`, since there's no single iframe or document. Each part of a chain up to the next frame boundary is tested in every document of the search, so a chain never matches across a boundary. One document with matches goes on with the usual strictness inside it; none is a frame not there yet (`NoMatch` for a read, `count` 0, waited for by actions and expectations); more than one fails every operation, `count` and `all` included, with `StrictViolation`, whose hint names how many frames matched. A frame with no document yet matches nothing and doesn't hold the search up. `and` and `or` take operands built from the same search; `filter({ has })` takes a relative locator, as anywhere. A snapshot's ref taken under a search goes to the document that gave it. Before input, each iframe on the way is checked to still hold the frame the route entered; when one doesn't, as when a sibling before it was removed, the round discards the position and coverage it read through that iframe, doesn't use them for input, and goes again. The check is made when the round reads the frames' geometry, not when the input arrives: a page that moves its iframes after it can still have the input land in another frame.
- **DOM event dispatch.** `dispatchEvent` polls every 50 milliseconds for one attached match, is strict, shares the action deadline and input permit, and dispatches at most once. `eventClass` explicitly selects Event (default), CustomEvent, MouseEvent, KeyboardEvent, PointerEvent, FocusEvent, WheelEvent, InputEvent, DragEvent, TouchEvent, DeviceOrientationEvent, or DeviceMotionEvent; it never infers a class from the event name. `init` crosses by value under evaluation serialization rules, except that a handle from the realm the event is constructed in, a node handle included, crosses as itself anywhere in it; a DOM node itself can't cross. Bubbles, cancelable, and composed default to true, and initialization can override them. Missing native constructors fail with `Unsupported`, rejected constructor initialization with `InvalidInput`, and unserializable initialization with `NotSerializable`; no constructor is emulated. Stock WebKit (WebKitGTK, built without device orientation) has no DeviceOrientationEvent or DeviceMotionEvent, so selecting either there fails with `Unsupported`. The target document constructs the event in an isolated world where available, otherwise in its main world. No focus, scrolling, or trusted input is sent; listener cancellation succeeds. A trial waits and checks but does not construct or dispatch. A timeout after sending retains uncertain dispatch diagnostics and never retries.

- **Actions in frames.** Except for `dispatchEvent`, an action scrolls each iframe on its way into view, since Chromium renders nothing in a cross-site frame outside the viewport, and its point must reach the iframe in each parent document as well as the element in its own; a covered iframe is `Covered{by}`, waited out without scrolling.
- **Handles end with their realm.** Using a handle after its realm ends fails with `TargetGone{RealmDestroyed}`, and using one after `release` is a defect. A scope's handles in a realm are one object group, released together in one command as the scope closes (`Runtime.releaseObjectGroup`; one `script.disown` on BiDi); `release` releases one (Q132, Q185). A primitive's handle holds the value itself.

## Expectations

```ts
// Expect
// no extra arguments: the matcher itself is the function
//   locator.pipe(Expect.toBeVisible)   or   Expect.toBeVisible(locator)
declare const toBeVisible: Matcher<Locator.ReadonlyLocator>   // Matcher<S> = (subject: S) => Effect<void, ExpectationFailed | TargetGone | Timeout>
declare const toBeAttached: Matcher<Locator.ReadonlyLocator> // exactly one match, including hidden elements
declare const toBeDetached: Matcher<Locator.ReadonlyLocator> // zero matches; multiple matches retry
// toBeHidden (passes when the element is missing), toBeEnabled, toBeDisabled, toBeFocused, toBeEditable, toBeEmpty (raw input/textarea value, otherwise trimmed textContent)
// with arguments: dual
//   locator.pipe(Expect.toHaveText("1 item"))   or   Expect.toHaveText(locator, "1 item")
declare const toBeChecked: DualMatcher<Locator.ReadonlyLocator, [options?: CheckedOptions | undefined]> // default: checked
type CheckedOptions = { readonly checked?: boolean | undefined; readonly indeterminate?: false | undefined } | { readonly checked?: undefined; readonly indeterminate: true } // indeterminate: the mixed state; checked and unchecked read what isChecked reads
declare const toBeInViewport: DualMatcher<Locator.ReadonlyLocator, [options?: { ratio?: number; inViewport?: boolean }]> // defaults: ratio 0, inViewport true
declare const toHaveText: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp | ReadonlyArray<string | RegExp>, options?: TextOptions | undefined]>
declare const toHaveAccessibleName: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp, options?: { readonly ignoreCase?: boolean | undefined } | undefined]>
declare const toHaveAccessibleDescription: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp, options?: { readonly ignoreCase?: boolean | undefined; readonly not?: boolean | undefined } | undefined]>
declare const toHaveAccessibleErrorMessage: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp, options?: { readonly ignoreCase?: boolean | undefined; readonly not?: boolean | undefined } | undefined]>
declare const toHaveClass: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp | ReadonlyArray<string | RegExp>]>
declare const toContainClass: DualMatcher<Locator.ReadonlyLocator, [expected: string | ReadonlyArray<string>]>
declare const toContainText: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp | ReadonlyArray<string | RegExp>, options?: TextOptions | undefined]>
interface TextOptions { readonly ignoreCase?: boolean | undefined; readonly useInnerText?: boolean | undefined }
declare const toHaveValue: DualMatcher<Locator.ReadonlyLocator, [expected: string | RegExp]>
declare const toHaveValues: DualMatcher<Locator.ReadonlyLocator, [expected: ReadonlyArray<string | RegExp>]>
declare const toHaveRole: DualMatcher<Locator.ReadonlyLocator, [expected: string]>
declare const toHaveCSS: DualMatcher<Locator.ReadonlyLocator, [name: string, expected: string | RegExp, options?: { readonly not?: boolean | undefined; readonly pseudo?: "before" | "after" | undefined } | undefined]>
declare const toHaveJSProperty: DualMatcher<Locator.Locator, [path: string, expected: unknown, options?: { readonly not?: boolean | undefined } | undefined]>   // reads a dotted path in the page's main world, compared by deep equality; a full Locator, since the page's getters run
declare const toHaveAttribute: DualMatcher<Locator.ReadonlyLocator, [name: string, expected?: string | RegExp | undefined, options?: { readonly ignoreCase?: boolean | undefined } | undefined]>
declare const toHaveCount: DualMatcher<Locator.ReadonlyLocator, [count: number]>
declare const toMatchAria: DualMatcher<Locator.ReadonlyLocator | Page.ReadonlyPage, [pattern: AriaPattern.AriaPattern, options?: { readonly not?: boolean | undefined } | undefined]>   // a page is matched from its document node; not waits for no match
declare const toHaveURL: DualMatcher<Page.ReadonlyPage, [expected: string | RegExp, options?: { readonly ignoreCase?: boolean | undefined; readonly waitUntil?: PageNavigation.LoadState | undefined } | undefined]>   // waitUntil: "commit" unless set
declare const toHaveTitle: DualMatcher<Page.ReadonlyPage, [expected: string | RegExp]>
// a page function on the one match, run in the caller's isolated world; Unsupported on stock WebKit
//   locator.pipe(Expect.toSatisfy((element, name) => element.hasAttribute(name), "open"))
declare const toSatisfy: {
  <Args extends ReadonlyArray<unknown>>(fn: (element: Element, ...args: Args) => boolean | Promise<boolean>, ...args: Args): (locator: Locator.ReadonlyLocator) => Effect<void, ExpectationFailed | LocatorError | TargetGone | Timeout>
  <Args extends ReadonlyArray<unknown>>(locator: Locator.ReadonlyLocator, fn: (element: Element, ...args: Args) => boolean | Promise<boolean>, ...args: Args): Effect<void, ExpectationFailed | LocatorError | TargetGone | Timeout>
}
// the general form: a subject and a condition
//   a Watchable is re-checked on each change; any other Effect is re-run as withChecks sets (default: every 100 ms)
declare const that: <A, E, R>(subject: Effect<A, E, R>, condition: Condition.Condition<A>) => Effect<void, E | ExpectationFailed | TargetGone | Timeout, R>
// when a subject with no change signal is checked again: a page's frames, its DOM mutations, or an interval
type Checks =
  | { _tag: "AnimationFrame"; page: Page.ReadonlyPage }
  | { _tag: "Mutation"; page: Page.ReadonlyPage }
  | { _tag: "Interval"; interval: Duration.Input }
declare const Checks: {
  animationFrame: (page: Page.ReadonlyPage) => Checks
  mutation: (page: Page.ReadonlyPage) => Checks
  interval: (interval: Duration.Input) => Checks   // positive and finite, or ExpectError{InvalidInput} when run
}
declare const withChecks: Dual<Checks>   // the one way to set it; default Checks.interval("100 millis"); adds ExpectError to the error channel

// Condition
declare const make: <A>(description: string, predicate: Predicate<A>) => Condition<A>   // the description appears in ExpectationFailed
declare const not: <A>(condition: Condition<A>) => Condition<A>   // the wait is for the negation, and it passes when the element is missing
declare const and: <A>(...conditions: ReadonlyArray<Condition<A>>) => Condition<A>   // evaluated against one observation
declare const because: { (why: string): <A>(condition: Condition<A>) => Condition<A>; <A>(condition: Condition<A>, why: string): Condition<A> }
// a Condition is Pipeable: condition.pipe(Condition.because("…"))

// AriaPattern: matched against snapshot({ sources: "aria" }); how children match is always stated
declare const node: (role: AriaRole.AriaRole, name: string | RegExp, children: Children, options?: NodeOptions | undefined) => AriaPattern   // "" means no accessible name
// NodeOptions: { level, checked, pressed, expanded, selected, disabled, invalid, focused }; an omitted one isn't
// compared, false requires its absence, and checked and pressed also take "mixed"
declare const text: (value: string | RegExp) => AriaPattern
declare const exactly: (...children: ReadonlyArray<AriaPattern>) => Children     // these children, in this order, and no others
declare const including: (...children: ReadonlyArray<AriaPattern>) => Children   // these children in this order; others may come between
declare const anywhere: (children: Children) => AriaPattern                      // the node, or any node beneath it, has these children
declare const unchecked: Children                                                // children are not compared
```

- **Role expectations.** `locator.pipe(Expect.toHaveRole("button"))` compares the computed explicit or implicit ARIA role as an exact, case-sensitive string, without following the role hierarchy. Plain elements such as `div` retain the shared engine’s HTML-AAM `generic` role, where Playwright reports no role. Presentation conflicts and required-child inheritance are shared with role locators and snapshots. Hidden elements are included. Missing or multiple matches retry until the deadline; failure observations contain `{ matches: number }`, or the role string for one match (empty when it has no role).

- **How expectations evaluate.** An expectation checks once immediately, then again each time something its subject depends on changes. There is no backoff, because backoff adds more lag the longer a test waits (rule 23). Everything runs on the browser's clock, within the deadline (`Deadline.within` adjusts it). Where the change signal comes from depends on the subject:
  - **A locator's expectation waits in the page.** One round is one engine request: it checks, and if the condition doesn't hold, checks again on each mutation of the document (children, attributes, text), each `input`, `change`, `focusin`, and `focusout` event, and each animation frame, answering when the condition holds or after a second. L1 sends rounds until the deadline. No change is missed between checks, and there is no polling cadence; a page that renders no frames and changes nothing is checked again at the next round.
  - **`toHaveJSProperty`** is the one locator expectation that doesn't: assigning a property is no change the page reports, so it reads the property in the page's main world again as `Expect.withChecks` sets (every 100 ms unless set), which sets how often a getter of the page's on the path runs.
  - **A `Watchable`** (`toHaveURL` on `page.url`, `Expect.that` on any `Watchable`) is checked again on each change. `toHaveURL` with `waitUntil` `"domContentLoaded"` or `"load"` passes once the URL matches and the page's current document has reached that readiness, as `goto`'s `waitUntil` reads it; it watches the page's status, which holds the URL and the document's readiness together, so a document that replaces another starts again at `loading`, and its observations are `{ url, readiness }`. While locator handlers are registered, the page's own check reads `document.readyState` and checks again on `readystatechange` too. `"commit"`, the default, checks the URL alone.
  - **Any other effect,** given to `Expect.that`, is run again as `Expect.withChecks` sets: after the page's next animation frame (`Checks.animationFrame(page)`), after its next DOM mutation and only then (`Checks.mutation(page)`), or once an interval has passed (`Checks.interval`, 100 ms unless set). A wait on a page's frames or mutations is armed before each check, so a change during one wakes the next at once; each wait is capped by the time left, so a page that renders no frames fails at the deadline. Each check is a round trip, so a state that appears and disappears between two checks isn't seen. It runs under the expectation's deadline, and a check still running at the deadline, or failing with it, is a check that didn't finish: the expectation fails with `ExpectationFailed`, not the subject's `Timeout`.

  `toHaveAccessibleName` retries the one match's computed accessible name (excluding hidden elements, including hidden referenced labels). Strings match the whole name with whitespace normalized; regular expressions test the computed name. Its optional `ignoreCase` overrides the regular expression flag, while omission preserves it; a string's case is folded with `toLowerCase`, regardless of the browser's locale. Roles that prohibit naming have empty names in both this matcher and role-locator filtering, though an implicit `generic` role, such as a bare `a`'s, a `div`'s, or that of an element with an unknown role token, takes its `aria-label`, `aria-labelledby`, or `title` and only an explicit `role="generic"` prohibits one; their label/content contributions to other elements are preserved, and explicit nameable roles override implicit roles. Missing or multiple matches retry with match-count evidence; name mismatches report the observed name.
  `toHaveAccessibleDescription` and `toHaveAccessibleErrorMessage` compare the same way, with the same `ignoreCase`. The description is the first source that applies, even when its text is empty: the elements `aria-describedby` references, when at least one of its IDs resolves; `aria-description`, when present; a table's caption or a button, submit, or reset input's `value`, when that isn't the element's name; a `summary` element's content, when `aria-label` or `aria-labelledby` gave the name; and a `title` that isn't the element's name. A hidden element's is empty. The error message is the text of the elements `aria-errormessage` references while the element is invalid, by an `aria-invalid` other than blank or exactly `false` in any ASCII case, or by failed native constraint validation; otherwise it's empty. Hidden referenced elements contribute to both. Their `not` negates only the comparison, as `toHaveCSS`'s does, so exactly one match is still required. Neither is computed unless the matcher runs.

  `toBeVisible` passes when exactly one element matches and is visible; no match, several, or a hidden one are observations it keeps re-checking, and its failure reports the last one and the history. `toHaveText` with a string matches the whole engine text exactly, with a `RegExp` tests it, and with a list matches each match in order, and their count. `toContainText` with a list needs its entries contained in a subsequence of the matches, in order, each in a later match than the entry before; an empty list passes only when nothing matches. `ignoreCase` on `toHaveText`, `toContainText`, `toHaveAttribute`'s value, and `toHaveURL` compares strings without case, folded with `toLowerCase` regardless of the browser's locale, and overrides a regular expression's `i` flag, as `toHaveAccessibleName`'s does, in both of `toHaveURL`'s checks, the watcher of `page.url` and the page's own while locator handlers are registered. `useInnerText` on `toHaveText` and `toContainText` reads an HTML element's `innerText`, collapsed as the engine's text is, and the text content of any other element, such as an SVG one; it is the one place an expectation reads layout, so engines can differ. `toHaveClass` compares the complete class string without whitespace normalization; arrays require equal counts and compare each element in locator order. `toContainClass` splits each entry on ASCII whitespace into class names and passes when the element's `classList` holds every one, in any order, whole and case-sensitive; an empty string passes for any one element. Other whitespace, such as U+00A0, belongs to a name, as it does in the `class` attribute, so every class an element has can be named; Playwright splits on JavaScript's `\s` instead. A list requires as many matches as entries, each holding its entry's names, in locator order. Failures report the observed class strings. Missing class attributes are empty strings. Scalar expectations retry zero or multiple matches and report their counts; arrays can match an empty selection. `toBeFocused` passes for the active element of the element's own document or shadow root: the focused element and each shadow host above it, open or closed, whether or not the window has system focus; its failure reports the deepest active element reachable through open shadow roots.
  `toBeInViewport` uses native intersection observations, including ancestor clipping, without scrolling. Its default `ratio: 0` requires a strictly positive intersection; a threshold passes when the ratio exceeds `ratio - 1e-9`. Opacity and occlusion do not affect the ratio. `inViewport: false` inverts that condition and passes for a missing element. Multiple matches retry with count evidence; one match reports `{ matches: 1, ratio }`, or `{ matches: 1 }` when the first check answers before the browser has measured the element, in which case the ratio is reported as soon as it is measured. Observers and pending frames belong to one requesting round and are released on success, timeout, or interruption, following [Pay for what you use](docs/decisions.md#pay-for-what-you-use). No observer is installed for other operations.
- **Page-function expectations.** `Expect.toSatisfy(fn, ...args)` passes when `fn` returns `true`, or a promise of `true`, on the locator's one match. Each check finds the match again and calls `fn` in the caller's isolated world of its document, as `locator.evaluate` does, with the arguments crossing as they do there; it never runs in the engine's world. Between checks the engine watches for the change signals a locator's round rechecks on (a mutation, an `input`, `change`, `focusin` or `focusout` event, or an animation frame), from a watch armed before each check: when the result isn't `true`, it checks again at once if a signal came while the function ran, and otherwise at the next signal or after a second. So a check follows every change signal, and each check reads the page as it is then: a state that comes and goes between two checks isn't seen. Registered locator handlers run before each check, and on each change signal while the function is pending, as in the other locator expectations' rounds, a `noWaitAfter` handler at most once per check; a handler still running when the function answers finishes first, and then the answer counts, with no second check. A handler's own `Timeout` or `TargetGone` is the expectation's. Each watch the engine arms is released when the expectation ends, however it ends. No match and several are observations with `{ matches: number }`, and with no match the failure has `nearest` and `suggestions`; the function's own result is the observation otherwise. A throw or rejection fails at once with the `LocatorError` `evaluate` gives (`EvaluationThrown`); the check is not retried. A backend without isolated worlds (stock WebKit) fails it at once with `Unsupported`. There is no `Effect` form: a check the program computes is `Expect.that`'s, and a second form would overlap it ([Page-function expectations](docs/decisions.md#page-function-expectations)). Locators found by a function, and predicates as source text, aren't built.
- **Accumulating failures is Effect's job.** To check several things and report every failure, use `Effect.validate` or `Effect.all(…, { mode: "result" })`; there is no separate soft-expectation mechanism.
- **What failure contains.** `Expect.ExpectationFailed{subject, condition, last, history, elapsed, checks, nearest, suggestions, handlerFailure?, handlerTrigger?}`. `handlerFailure` is set when a locator handler's callback failed with a typed error while the expectation waited; its `error` is the callback's original error, unserialized. A callback's own `Timeout` or `TargetGone` is not wrapped: a callback that sets a deadline shorter than the expectation's and runs out of it ends the expectation with that `Timeout`. When the expectation's own deadline passes while it waits for the handlers, for another handler or for a callback that runs under that deadline, the expectation fails with `ExpectationFailed` and the observations made so far, as when the deadline passes between checks. When the deadline ended a wait for a handler's trigger to be hidden after its callback returned, `handlerTrigger` names that trigger's locator and the message says so; it is kept with the expectation, so it stays when that was the handler's last invocation or the handler was removed during the wait, and no failure the deadline didn't cause sets it. `checks` counts the checks and names what triggered them. `history` contains observed values and diagnostic error entries, with timestamps and consecutive repeats dropped; `last` is its final entry. For locator expectations, the first round returns its observation without waiting for changes; later rounds may wait. Page values must reach Strider before the deadline. If neither a page value nor a diagnostic error is recorded, `history` is empty and `last` is `Option.none()`. A value evaluated in the page but received after the deadline does not update the failure. For `Expect.that` on an effect, `last` is the last value a check returned, and no check starts once the deadline has passed; only when no check returned a value does a check still running at the deadline record `{ error: "a check was still running at the deadline" }`. When nothing matched, `nearest` is the accessibility text of what the longest matching prefix of the locator's steps found, two levels deep, and `suggestions` are locators for elements under it with the role the last step asks for and a close name: one that contains it, is contained in it, or is within two edits, ignoring case. Expectations about absence and counts, and `toHaveTitle`, have neither. `checks.triggeredBy` says `change` for rounds that re-checked in the page or on a `Watchable`'s change, and `interval` for an effect run again.

## State and events

Two kinds of things change over time, and they get different types on purpose. RxJS draws the same line (`BehaviorSubject` vs hot `Subject`), and so does the industry's move to signals for state and streams for events.

| | State | Events |
|---|---|---|
| Examples | page status and URL, frame tree, download progress, page lists, capabilities | responses, requests, navigations, popups, dialogs, downloads, console messages |
| Type | `Watchable.Watchable<A>` | a module per event type (`Download`, `NetworkResponse`, …) |
| Late subscriber gets | the current value, so nothing that matters is missed | nothing from before it subscribed; what already happened is a separate read of a bounded log |
| Slow consumer gets | the latest value (conflated) | every match, losslessly, up to a bound (`EventOverflow`) |

```ts
// Watchable
interface Watchable<A> extends Effect<A> {               // yield* reads the current value
  readonly changes: Stream<A>                            // current value first, then each distinct change; ends after the terminal state
  waitFor<B extends A>(refinement: Refinement<A, B>): Effect<B, Timeout | TargetGone | Watchable.Ended>   // level-triggered, under the deadline; Ended: settled on a value that doesn't satisfy it
  waitFor(predicate: Predicate<A>): Effect<A, Timeout | TargetGone | Watchable.Ended>
  map<B>(f: (a: A) => B): Watchable<B>                   // derived from the same source, so never glitchy
}

// every event module has these three verbs; T: targets, A: the event, F: the module's Filter
declare const next: <PE = never, PR = never>(target: T, filter?: F, where?: Subscription.Where<A, PE, PR>) =>   // subscribed when this returns; its value is the wait
  Effect<Effect<A, PE | TargetGone | Timeout>, Subscription.SubscriptionError, Scope | PR>   // run the wait for the first match, latched
declare const stream: <PE = never, PR = never>(target: T, filter?: F, where?: Subscription.Where<A, PE, PR>) =>   // every match from now on
  Effect<Stream<A, PE | EventOverflow | TargetGone>, Subscription.SubscriptionError, Scope | PR>
declare const history: (target: T, filter?: F) =>   // every retained match; a read, so no where
  Effect<Subscription.History<A>, Subscription.SubscriptionError>   // its filter is checked as next's is

// Subscription
type Where<A, PE, PR> = (event: A) => Effect<boolean, PE, PR>   // a caller predicate, after the declarative filter
interface History<A> {
  readonly entries: ReadonlyArray<A>                     // oldest first
  readonly dropped: number                               // matches the cap discarded, so a truncated log doesn't look complete
}
declare const History: <S extends Schema.Top>(entry: S) => Schema.Struct<…>   // the schema of a data event's history, for export

// in use: call sites 2–5, 13 and 15
```

| Module | Emits | Filter | Targets |
|---|---|---|---|
| `PageNavigation` | `PageNavigation`, naming its `page` and `frame` | `url`, `frames` (`"main"`, or `"all"` for its frames' too); `next` also takes `waitUntil` | any page or context |
| `PageLifecycle` | `PageLifecycle`: `FrameAdded`, `FrameRemoved`, `DomContentLoaded`, `Loaded`, `Closed`, each naming its `page` and `frame` | `events`, `frames` (`"main"`, or `"all"` for its frames' loads too) | any page or context; a context's stream has each page's `Closed` before it ends |
| `Popup` | `Page` from a `Page`, otherwise `ObservedPage` | `url` | any page |
| `NetworkRequest` | `NetworkRequest` | `url`, `method`, `resourceType`; `next` requires `url` | any page or context |
| `NetworkRequestEnd` | `NetworkRequest.End`: `Finished`, or `Failed` with its `NetworkRequest.Failure`: each hop's end the browser reports; an HTTP error finishes, except that Chromium fails a document's request whose response has an error status and an empty body with `net::ERR_HTTP_RESPONSE_CODE_FAILURE`, though its navigation commits with that response; and a request in flight when its owner closes reports none | `NetworkRequest`'s, and `end` (`"finished"`, `"failed"`); `next` requires `url` | any page or context |
| `NetworkResponse` | `NetworkResponse`, `CapturedResponse<B>` given a `body` decoder, or `StreamedResponse` given `body: "stream"` | `url`, `method`, `status`; `next` requires `url`. `body` (any decoder of an `HttpIncomingMessage`, such as `HttpIncomingMessage.schemaBodyJson(Cart)`, or `"stream"`) needs inspect, applies to `next` and `stream`, and types their `where` | any page or context |
| `ConsoleMessage` | `ConsoleMessage`, whose `source` is `Page` with the `method` it called (`ConsoleMessage.Method`, the Console Standard's names: `warn`, `trace`, `group`, `timeEnd`, …) for the page's `console` calls (`console.method`: partial on every backend, where a browser sends two methods alike or none: Chromium's `timeLog` reads as `log`, stock WebKit's as `timeEnd` and its `count` as `debug`, Firefox sends nothing for `groupEnd` or `clear`, and a missing timer or counter reads as `warn` on Chromium, as a missing counter does on stock WebKit; `ConsoleMessage.Method` gives the rest) or `Browser` with a `category` (`network`, `security`, …, `other`) for the browser's own (`console.source`: CDP; stock WebKit partial; Unsupported on BiDi, where every message is `Page`), whose `stackTrace` is the stack it was written from (`ConsoleMessage.StackFrame`: function name, URL, which is none for evaluated code that names no source URL, 1-based line and column, 0 where the browser doesn't know one, and script id, which is none on BiDi: `console.scriptIds`), with `location` its top frame's or, with no stack, the line the browser names, whose `frame` is the `NavigableId` of the frame whose document wrote it, none for a worker's (`console.frame`: Unsupported on stock WebKit, whose console messages name no frame, so `frame` is always none there; partial on BiDi, where Firefox sends a dedicated worker's messages as its owner frame's, so that frame's messages name none while the worker runs), and whose `timestamp` is the browser's wall-clock time when it logged it, a `DateTime.Utc` to the millisecond, beside `at`, Strider's monotonic instant of receipt; its `text` renders objects as previews of their values (`[1, 2, 3] {a: 1} Window`). `nextCall` and `streamCalls` give `ConsoleMessage.Call`, the message with its arguments as handles the subscription's scope owns, which only a page or context with such a subscription keeps (`console.arguments`: CDP and stock WebKit; partial on BiDi, by value as serialized at the call) | `level`, `text` | any page or context; `nextCall` and `streamCalls` a controlled one (`Page`, `UserContext`), since their handles evaluate in the main world |
| `UncaughtException` | `UncaughtException`: thrown errors and unhandled rejections; `kind` is `"unknown"` where the browser can't tell them apart (Firefox); `stackTrace` as a console message's, and `location` its top frame's or, with no frames, as for a script that doesn't parse, the script position the browser reports (`exceptions.location`: partial on BiDi, where a syntax error has none) | `message` | any page or context |
| `Dialog` | `Dialog` | `kind` | any page; `Dialog.handle` needs `Page` |
| `FileChooser` | `FileChooser`: data (`Single` or `Multiple`); `FileChooser.handle` gets it as `Pending` | `multiple` | `Page` |
| `Download` | `Download` | `url` | `Page` or `UserContext` |
| `AutoResolution` | `AutoResolution`: an obligation decided by a default policy | `subject` | `Page` or `UserContext` |
| `DialogClose` | `DialogClose`: a dialog that closed, its `Dialog` (the same `id` as its opening's), its `outcome` as the browser reported it (`Accepted` with the prompt's `text`, `Dismissed`, or `Unknown` where the backend reports a close but not how, as stock WebKit does for a dialog Strider didn't answer), and who decided it (`decidedBy`: `Handler`, `Policy{policy}`, or `Outside`); a dialog open when its page closes or crashes reports none | `kind`, `decidedBy` | any page or context |
| `BrowserWorker` | `BrowserWorker` from a `Page` or `UserContext` (it can `evaluate` and `evaluateHandle`, which need control: workers have no isolated world), otherwise `ObservedBrowserWorker` | `url`, `kind`: a page's are dedicated; `shared` and `service` need `workers.shared` and `workers.service` (CDP) | any page or context |
| `NetworkConnection` | `NetworkConnection`: a WebSocket or EventSource, whose `frames` subscribe from now on and whose `closed` gives how it ended, `NetworkConnectionFailed` with the browser's message for a socket that failed, such as a refused handshake, and `NetworkConnectionClosed` for one that closed without an error; a page, context or browser that ends first gives its own reason, even after an error (`networkConnections`: CDP; stock WebKit without EventSource; Unsupported on BiDi). While `observeWebSockets` is in place on a page or its context, a page script also reports the page's WebSockets, on every backend (`networkConnections.script`, partial): only sockets opened after it through the constructor it replaced, no saved constructors, `WebSocketStream`, shared or service workers, or sockets a route mocks; frames are the messages the page sends and receives, not wire frames, one over 1 MiB is `Omitted { size }`, a failed handshake has a fixed message, and a socket's messages past 256, or 4 MiB, not yet taken fail its `frames` with `EventOverflow`; past 1024 socket creations, opens, errors and closes not yet taken in one document, the script reports nothing more of it, and the `NetworkConnection` subscriptions on its page or context whose `kind` and `observedBy` allow a script's WebSocket, whatever their `url`, fail with `EventOverflow`, as do those made later, until the document ends; past 4096 of the registration's reports waiting, the document of a report refused is treated the same way, until it ends or the registration is removed, and removing it ends its open connections with `NetworkConnectionUnobserved`. BiDi then accepts the subscription, and its refusal without one names `observeWebSockets`; on CDP and stock WebKit a watched socket is reported twice, by the browser and by the script. Each connection's `observedBy` (`"browser"` or `"script"`) says which reported it, and the filter's `observedBy` takes one; `"browser"` is `Unsupported` on BiDi even while a script reports | `url`, `kind`, `observedBy` | any page or context |

Each module has the most specific accurate name, with a prefix only where a bare name would clash with the fetch `Request`/`Response` or DOM `Navigation` globals. `ConsoleMessage` avoids Effect's `Console`, and `UncaughtException` avoids `Page.PageError` and the `*Error` suffix our failures use.

**Events:**
- **Filters are data; `where` is a function.** The filter is applied before buffering, so unrelated traffic can't overflow a subscription. `where` runs after it, in the subscriber, never on the ingestion path. It is a separate trailing argument because TypeScript can't type a callback from a sibling property of the same object: as its own argument, `where` gets the decoded body type from `body`. The sketch found this.
- **Subscribe, act, collect.** `next` and `stream` are subscribed by the time their effect returns, so code order is subscription order, and one action can have several outcomes. A subscription that can't be set up fails `next` or `stream` itself with `Subscription.SubscriptionError`, before any event. A subscription made too late is diagnosed: its `Timeout` names the match that arrived just before it subscribed.
- **How events are delivered.** The model's fold publishes each event to a channel per kind and target, which logs it and offers it to every subscription whose filter it matches, each into a buffer of its own, never blocking the fold. A subscription sees every event published after it registered and none before, even one whose details arrive later, such as a popup's URL. A `stream` buffers at most `Subscription.Capacity` events (1,000 unless set with `Subscription.withCapacity`) for a consumer that falls behind, and then fails with `EventOverflow`, alone; `next` keeps what arrives until its first match or its deadline. A `next` that times out does so in the phase `waitingForEvent`, and its hint says what it waited for, with what its filter asked and whether a `where` predicate also had to accept it: 'waited for a request whose URL matches "**/foo.css"'. Every event module's `next` describes its filter this way. When an event its filter accepts came before it subscribed, the hint goes on to name it: "waited for a popup; a popup came 12 ms before Popup.next subscribed; call Popup.next before the action that causes it". With a `where`, the hint can't tell whether the predicate would have accepted that event, since it doesn't run the predicate at the deadline, so it says so: "a popup the filter accepted, which the predicate wasn't checked against, came 12 ms before Popup.next subscribed; if it was the one waited for, call Popup.next before the action that causes it".
- **Every event is attributed to a page and its context.** Facts name a frame, a realm, or a request's initiator, so the model keeps which page and context each belongs to: a frame's requests and console reach its page, a dedicated worker's its page, and a shared or service worker's only its context. An event whose page and context are unknown reaches no subscription, and the backend's capability limitations say which.
- **Delivering can take an effect.** A response with a `body` is delivered once its body has loaded and been decoded, and `PageNavigation.next` with `waitUntil` once its document has loaded; the work runs in the subscriber, as `where` does, and its failure fails the wait or the stream.
- **What a backend can't report is a capability.** A filter that asks for events the backend can't report (`NetworkConnection` on BiDi, `kind: "eventSource"` on WebKit, shared and service workers where the backend can't say whose they are), and a subscription to events it reports none of (`Popup` where it can't say which page opened a page, `Download` and `FileChooser` where it reports none: stock WebKit), fails `next`, `stream`, and `history` with `SubscriptionError{Unsupported}`, naming the capability; an unfiltered subscription gets what the backend reports, and the capability's limitations say what that leaves out.
- **`history` looks back.** It answers questions you couldn't ask in advance (debugging, failure reports, agents, the CLI, a popup's first requests) and never subscribes or waits, so it can't catch what an action causes; that is why there is no `last`. Its filter is checked as `next`'s is: one that doesn't compile, or that the backend can't apply, fails with `SubscriptionError` rather than answering an empty history.
  - The log is capped by `UserContext.Options.eventLog`, so a missing entry proves nothing unless `dropped` is 0. `dropped` counts every event of the kind the log discarded for its target, because which of them a later filter would have matched can't be known: it is an upper bound on the matches lost. Complete records come from a `stream` opened at the start, or from `Har.record`.
  - Entries never decay: metadata is copied, without bodies, and handles live as long as their owner.
  - The history of a data event encodes with `Subscription.History(NetworkRequest.NetworkRequest)`, for the CLI and test artifacts.
  - To wait for something that may already have happened, use `Expect.that` on `history`.
  - `ConsoleMessage` and `UncaughtException` read the current document's alone: their `history` takes `{ sinceNavigation: true }`, which keeps only the entries folded after their page's main frame last committed a new document (a same-document navigation doesn't count), each measured against its own page on a context and kept when it belongs to no page, as a service worker's does; `dropped` is then 0 when everything dropped came before that navigation. Their `clearHistory(target)` empties that target's log and resets `dropped`, and nothing else: a page's clear leaves its context's log, and subscriptions and trace recordings keep their own queues. Both logs are Strider's, so neither sends anything to the browser.
- **Events report; handlers decide.** Obligations are decided only by scoped handlers: `page.route`, `Dialog.handle`, and `FileChooser.handle`. A dialog blocks its page, so the click that opens one doesn't finish until it is decided, and the handler is registered first.
- **Events reveal resources; they don't acquire them.** `Popup.next` and `Popup.history` return the same handle, owned by the scope that acquired its opener; the `Scope` on `next` and `stream` holds only the subscription. Popups of owned pages are owned, and popups of attached pages stay open.
- **A popup is reported when it appears.** Every browser reports a popup before it loads, as `about:blank` (or Chromium's `""`), and the URL it was opened for with its first navigation. So the event comes at once, with its `Page`, and a handler or a route registered on it then is in place for its first document. A `url` filter matches the URL of the first navigation, and a popup that never navigates matches no pattern. A popup whose opener the backend didn't name reaches no page's subscriptions; it is still in its context's `pages`, which hands out the same `Page`.
- **A popup names its opener.** `Popup.opener(page)` gives the page that opened it, the same page the context's `pages` gives, as an observed page even when asked from a `Page`: a popup taken over with `control` can have an opener the caller doesn't control, and a caller who owns the opener already holds it. It gives `Option.none()` for a page no page opened and once the opener closed, and still gives a crashed opener, whose `closed` gives `PageCrashed`. Pages an attached browser already had name their opener in whatever order it lists them. A backend that can't name an opener fails it with `Unsupported` rather than answer `none`.
- **The opener keeps rendering under the default.** On Chromium, whose contexts emulate focus by default, an opener stays focused and visible behind its popup, and an action on it needs no `activate`. Firefox opens a popup as a window of its own, so its opener keeps rendering. Under `focus: "system"` on Chromium a popup opens as a tab over its opener, which headless Chromium then renders no frames for, so an action on the opener waits for frames that don't come and times out with `NoRenderingOpportunity`, whose hint names `page.activate` and `newContext({ focus: "emulated" })`. The library doesn't activate pages behind the caller's back (rule 23).
- **`next` hands out the wait, an `Effect`.** Running `next` subscribes; running its value, the wait, gives the first match: `const popup = yield* popups`. The wait is latched, so running it again gives the same result, and it is all a caller ever does with it, which is why it isn't a `Deferred` (revision 5.23 handed out a `ReadonlyDeferred`, proposed upstream; the proposal is withdrawn). Effect has the same shape in `Effect.cached`. Interrupting a wait interrupts that consumer only; an unfinished subscription remains live within its acquiring scope. The scope is an upper lifetime bound: completion releases the subscription and its buffered entries earlier, while the latched result remains available. Closing the acquiring scope interrupts an unfinished wait.
- **A wait's deadline is set where the wait starts.** Its timer comes from the deadline in force at `next`, so the budget is stated where the wait begins: `Download.next(page).pipe(Deadline.within("2 minutes"))`. Time spent in your own steps before you run the wait counts against it. A wait always ends: in the match, in `TargetGone` as soon as the owner ends, or in `Timeout`, which fails it rather than interrupting it, because interruption means the caller cancelled.
- **The first terminal outcome wins.** A match completes only after delivery and its `where` predicate, if any, have finished successfully. Publishing an event only queues it: a queued console event followed by scope closure is interrupted without running delivery or a predicate on close. The first completed match, delivery/predicate error, registration-deadline `Timeout`, target end, or acquiring-scope cancellation is latched and cannot be replaced. Normal and abnormal target end fail every unfinished wait with `TargetGone` independently of worker progress, including while a response body is decoding or a navigation/predicate is pending. Registering against an already-ended target returns a wait already failed with `TargetGone`; registration's own error channel remains `SubscriptionError`. A completed result or earlier error, timeout, or scope interruption survives a later target end. Closing a scope never drains queued events or starts new delivery/predicate work; cooperative interruption cannot forcibly stop a user effect that is already uninterruptible. Terminal notification does not wait for that work, but acquiring-scope release still waits for the running delivery or predicate to exit before releasing caller resources it can use.
- **Results outlive the subscription.** A captured response body is owned bytes, so it survives the subscription and even the page closing.
- **A textual body is the browser's text on Firefox and WebKit.** Both hand over a textual response's body decoded, so bytes that aren't valid text in its encoding aren't returned, or recorded in a HAR or trace, exactly; `network.responseBody.textBytes` is supported on Chromium only.
- **Event streams end** normally when their owner ends normally or the acquiring scope closes. They fail with `TargetGone` on an abnormal end, and with `EventOverflow` past their bound, so both are in every event stream's error type.

**State:**
- **Watching gives you the present, not the past.** `changes` starts with the current value and conflates, so intermediate stages can be skipped. To see transitions from the beginning, subscribe before the cause, or fork the consumer right after you get the handle.
- **Waits are level-triggered.** `waitFor` checks the current value and then the changes, so skipped stages don't matter.
- **The terminal state is data.** `changes` emits the terminal state (`Closed{reason}`, `Completed`, …) last and then ends. It doesn't fail, because the union already says why it ended.
- **Only state the model folds from protocol events is watchable.** Reads that need a round trip (DOM reads, `title`) stay plain `Effect`s rather than hiding a poll. An event log is not state: its changes are just the events again, and a level-triggered wait on it would match old events.

## Network

`NetworkRequest.failure(target, request): Effect<Option<NetworkRequest.Failure>, NetworkRequest.RequestError>`
reads an original request observation immediately from the existing bounded hop index. `None` means pending or
successfully finished, including HTTP error statuses and redirect hops. On Chromium, a document's request whose
response has an error status and an empty body is `Some(net::ERR_HTTP_RESPONSE_CODE_FAILURE)`, though its navigation
commits with that response. `Some` preserves `errorText` and
`canceled: Option<boolean>`: Chromium and WebKit report a cancellation flag; BiDi leaves it unknown. Text alone
does not establish cancellation. One failure isn't the browser's: Chromium reports no end for a document's request
that the next navigation cut off before it finished loading, so Strider fails it as that navigation commits, with
`net::ERR_ABORTED` and `canceled` `Some(true)`. Unknown, copied/decoded, evicted, or foreign requests are `RequestUnavailable`.
Owner or connection loss takes precedence even over a completed failure; save a returned value for later use.
The read adds no retention or instrumentation and follows [Pay for what you use](docs/decisions.md#pay-for-what-you-use).

```ts
// Route
type Phase = "request" | "response" | "auth"
type Handler<E, R, P extends Phase = "request"> = (intercepted: Intercepted<P>) => Effect<Decision<P>, E, R>   // E is logged; the default applies
interface Decision<in P extends Phase> {}                // valid at the phases P: one valid at more is accepted where fewer are asked for
type Intercepted<P extends Phase = Phase> = {
  readonly request: RequestPhase
  readonly response: ResponsePhase
  readonly auth: AuthPhase
}[P]
interface Paused {
  readonly request: NetworkRequest.NetworkRequest        // as paused, with the routes above's fallthroughWith changes; NetworkRequest.toHttpClientRequest for HttpClient
  readonly requestBody: Effect<Option<Uint8Array>, RouteError | TargetGone | Timeout>   // the body as sent, or as the routes above changed it; on every backend
}
interface RequestPhase extends Paused { readonly phase: "request" }
interface ResponsePhase extends Paused {
  readonly phase: "response"
  readonly response: NetworkResponse.NetworkResponse     // fixed: status and headers
  readonly responseBody: Effect<Uint8Array, RouteError | TargetGone | Timeout>   // interception.responseBody: CDP only
}
interface AuthPhase extends Paused { readonly phase: "auth"; readonly challenge: { origin: string; scheme: string; realm: string } }
declare const continue: Effect<Decision<Phase>>                  // at auth: the page gets the challenge's response
declare const fallthrough: Effect<Decision<Phase>>               // the next matching route, or the default
declare const fallthroughWith: (change: (request: HttpClientRequest) => HttpClientRequest) => Effect<Decision<"request">>   // the next matching route, or the default, sees the changed request
declare const continueWith: {
  (change: (request: HttpClientRequest) => HttpClientRequest): Effect<Decision<"request">>   // only what changed is sent
  (change: ResponseChange): Effect<Decision<"response">>         // interception.responseHeaders: CDP and BiDi
}
interface ResponseChange {
  readonly status?: number | undefined                   // with its standard phrase; default the server's
  readonly headers?: Headers.Input | undefined           // replace the server's whole; default the server's
}
declare const fulfill: (response: HttpServerResponse) => Effect<Decision<"request" | "response">>   // HttpServerResponse.json, .text, .uint8Array, .stream, .file; any status from 100 to 599, with its statusText, default the standard phrase or "Unknown"
declare const abort: (reason?: AbortReason | undefined) => Effect<Decision<"request" | "response">>   // default "failed"; another reason is CDP's
declare const provideCredentials: (credentials: { username: string; password: Redacted<string> }) => Effect<Decision<"auth">>
declare const fromHar: (path: FilePath.Local | string, options?: { readonly notFound?: "abort" | "fallthrough" | undefined } | undefined) =>
  Effect<Handler<never, never, "request">, Har.HarError, FileSystem>   // reads the HAR now; default notFound "abort"
// HAR recording: Recordings, below

yield* page.route("https://app.example.com/api/user", () => Route.fulfill(HttpServerResponse.jsonUnsafe({ name: "Ada" })))
yield* page.route("https://app.example.com/api/**", () => Route.continueWith(HttpClientRequest.setHeader("x-test", "1")))
yield* page.route("https://app.example.com/api/slow", (intercepted) =>   // what the server sent, patched (CDP)
  Effect.flatMap(intercepted.responseBody, (body) =>
    Route.fulfill(HttpServerResponse.uint8Array(body, { status: intercepted.response.status, headers: intercepted.response.headers }))),
  { phase: "response" })
```

- **Requests and responses are events of their page and context.** A request is published per hop when it is sent, and a response when it arrives; `NetworkRequest.toHttpClientRequest` turns a captured request into Effect's `HttpClientRequest`, redacted headers still redacted.
- **A request names its frame.** `NetworkRequest.frame(request)` is the frame a request came from: its document's, or for a dedicated worker's request the frame whose document started the worker, which a `Worker` initiator's `navigable` names. Chromium names it from the worker target's parent frame; Firefox and WebKit attribute a dedicated worker's requests to that frame's document. Shared and service workers' requests, and unattributed ones, have none. Stock WebKit reports a service worker's script download on the main frame of the page that registers it; Strider reports it in that page's context alone, with no frame. A HAR's `pageref` and `_frameref` are this frame.
- **A request says how it started.** A request's `cause` is `Parser`, where the document's markup named the resource, with the document's URL and the 1-based line and column; `Script`, with the stack it was started from, innermost first, as `ConsoleMessage.StackFrame`s; `Preflight`, a CORS preflight; or `Other`, which is also any type the browser reports beyond these, such as Chromium's `preload`. It is `None` only where the browser reported nothing, as for a request a route paused on Chromium before its `Network.requestWillBeSent`, since `Fetch.requestPaused` carries no initiator. `requests.cause` is supported on CDP; partial on BiDi, where Firefox reports every initiator as `other`; and partial on stock WebKit, which gives a parser cause no column, reports no preflight, and puts the native function a script called, such as `fetch`, first in its stack. A HAR has no initiator: Playwright's writes none.
- **Native request sizes.** `Browser.newContext({ requestSizes: true })` enables `NetworkRequest.sizes(target, request)`, an immediate immutable `Sizes` Schema snapshot with seven `Option<number>` byte counts. The default is false and retains no size state. `requestHeadersSize` and `requestBodySize` count native sent bytes. `responseHeadersSize` counts received headers; `responseBodySize` the body as sent, content-coded, without its transfer framing (HTTP/1.1 chunks, HTTP/2 and HTTP/3 frames); `responseBodyEncodedSize` content-encoded entity bytes without framing; `responseBodyDecodedSize` entity bytes after decoding; `responseTransferSize` the received HTTP response total, framing included, excluding the request and TCP/TLS overhead. Final body/transfer counts appear only after successful completion. None means unavailable or ambiguous, never an estimated zero. Reads use the same original-request identity, live-owner checks, and 1000-hop bound as timing; disabled collection refuses with `sizesNotEnabled`. Sizes are independent of timing/body capture. Cache, revalidation, routed responses, and uncollected workers can leave fields unavailable; Chromium and stock WebKit redirect totals are unavailable. Sums/differences require valid same-hop native accounting. Stock WebKit counts a received body only with its framing, so its received `Content-Encoding` and `Transfer-Encoding` headers and its native protocol select the body's count: the decoded size where the response has no content coding, on any protocol; where it has one, the received body over HTTP/1.x without chunking, and None when chunked or over HTTP/2 or HTTP/3. Chromium counts received headers only over HTTP/1.x, as the bytes received when its response arrives, and the rest of its total, framing included, is the body; so its body follows the same rule, a content-coded one counted as the total less its headers. After an interim 103 response, Chromium's header count includes that response's header block too, so the body, the total less the headers, stays exact. No sizes come from serialized headers, Content-Length, or body downloads. A saved snapshot outlives its observation.

| Native size field | Chromium | Firefox | Stock WebKit |
| --- | --- | --- | --- |
| Request headers/body | None | None | Native sent bytes |
| Response headers | Received headers over HTTP/1.x, with any interim 103 response's; else None | Native headers | Native headers |
| Response body | Decoded size where not content-coded; total less headers where content-coded over HTTP/1.x unchunked; else None | Native encoded size | Decoded size where not content-coded; received body where content-coded over HTTP/1.x unchunked; else None |
| Encoded entity | None | Native encoded size | None |
| Decoded entity | Native decoded chunks | None (browser reports zero for nonempty bodies) | Native decoded size |
| Response total | Native total | Native total | Native headers plus received body, framing included |

Native header accounting can differ between protocols. Unknown fields remain `None` even after completion.

- **Redirect neighbors reuse bounded evidence.** `NetworkRequest.redirects(target)` opens scoped access with immediate `from(request)` and `to(request)` effects returning `Option<NetworkRequest>`. They require original snapshots belonging to that page or context. The existing connection-wide index keeps at most 1000 hops, evicting completed hops oldest first, then unfinished hops. No tracking, listener, or protocol command is added, following [Pay for what you use](docs/decisions.md#pay-for-what-you-use). Observed links are authoritative, including Chromium's canceled successor attempt on manual fetch. `None` requires terminal proof: the first predecessor, a failed hop, a completed non-redirect response, or an already-retained committed navigation outcome naming this exact response hop (including a 302 without Location). The navigation proof uses the page's bounded `eventLog`; an absent outcome in disabled or incomplete history fails as unavailable evidence, preserving history loss as an error. `RequestError` distinguishes `RedirectUnknown` (`inFlight` or `completedRedirect`) from `RedirectUnavailable` (`evicted`, `foreignTarget`, `unavailable` snapshot/response evidence, `released`, `targetClosed`). Firefox reports redirect completion before its successor and exposes no fetch redirect mode; Firefox and WebKit manual fetches can remain unknown. One-step recovery `Effect.catchReason("RequestError", "RedirectUnknown", () => Effect.succeedNone)` treats only uncertainty as no successor seen, preserving ownership, retention, and lifetime errors. Neither method waits.

- **Native request timings.** `Browser.newContext({ requestTiming: true })` enables `NetworkRequest.timing(target, request)`, an immediate immutable Schema snapshot. The default is false, with no timing collection or retained phase data. `startTime` is optional epoch milliseconds; phase values are optional millisecond offsets from that hop's native baseline. Missing values prove neither completion nor failure. `responseEnd` is successful-transfer-only; failed bodies preserve earlier phases with no successful end. Redirect completion may be bounded by the next request observation. Header boundaries differ by backend. `requestStart` can describe browser-reported cache access as well as request sending; cache reuse can omit a second observable request entirely, and source labels alone do not prove whether the server was contacted. CDP uses native requestTime, BiDi each hop's requestTime, stock WebKit fetchStart; unknown origins leave dependent fields unavailable. Stock WebKit redirect origins and ambiguous zero phases, cache phases without native evidence, uncollected worker timings, and TLS timing are unavailable. Reads require the original retained request instance and live runtime, page/context, and frame/worker owners; copied, decoded, evicted, or foreign observations refuse with `NetworkRequest.RequestError` / `RequestUnavailable`. The existing 1000-hop bound governs timing retention, and owner teardown clears phase data. A saved Timing outlives that live observation. This optional native read does not change HAR's library-clock timings.
- **The end of a request.** `NetworkRequestEnd.next`, `stream`, and `history` deliver each hop's end the browser reports, to the request's page and context, as a `NetworkRequest.End`: `Finished`, whatever its HTTP status and for each redirect hop on its own, or `Failed` with the `NetworkRequest.Failure` that `NetworkRequest.failure` reads. `request` is the original observation, so the other request reads accept it. A hop the bounded index forgets, or one in flight when its owner or the browser connection goes, reports no end: losing an owner is not a network failure. Events come from facts the fold already folds, with no protocol subscription, and are kept only in the target's event log ([Pay for what you use](docs/decisions.md#pay-for-what-you-use)). `NetworkRequest.end(target, request)` retains one observed hop in the caller's scope, as `NetworkRequest.response` does, and returns a wait for its end. Acquiring needs the hop still in the bounded index, which drops completed hops first, or a hop the browser hasn't reported yet: on Chromium a route handler's request can reach its handler before its request event, and acquiring it holds the hop from the moment that event comes, while the wait first waits for it under the deadline in force. Once acquired, an ended hop's end stays readable through the wait, at once, and an unfinished one is waited for under the deadline in force. It fails with `ResponseUnavailable`: `evicted` when the index drops the hop before it ends, `foreignTarget`, `released`, and `targetClosed`.
- **The response to an observed request.** `NetworkRequest.response(target, request)` explicitly retains one already-observed hop in the caller's scope and returns its response wait. It uses the existing bounded index (1000 hops) at acquisition, or, for a route handler's request Chromium hasn't reported yet, holds the hop from the moment its request event comes, the wait first waiting for that event under its deadline; it checks the page or context owns the hop, and enables no instrumentation or body collection. The wait returns an already-arrived response or waits under its current operation deadline; a hop ending without a response returns `Option.none`. Redirect hops resolve separately. `RequestError` with reason `ResponseUnavailable` distinguishes `evicted`, `foreignTarget`, `released`, and `targetClosed`. Closing the acquiring scope clears the reference and wakes waits; eviction of an in-flight hop is unavailable. Bodies still require a separate response-body subscription before the request.
- **A header field sent more than once.** A request's and a response's `headerFields` list the header fields in the order and grouping the browser reports, names in the case reported, a value the browser joined with a newline split into a field per line; `headers` is the same fields as one value per lower-cased name, the repeats joined in order, `Set-Cookie`'s with a newline, since its values can hold commas, and every other name's with `, `. Chromium's `ExtraInfo` gives a key per case a name was sent in, its values joined with a newline and the keys sorted, so a response's order as received is read back from its header text over HTTP/1 only, and stays Chromium's over HTTP/2 and later. Firefox and WebKit can report a field sent more than once as one value already joined with `, `, which stays one field; WebKit's `Set-Cookie` is split back at each `, ` a `name=` follows. A HAR lists `headerFields` and reads its cookies from them. A route fulfilling several cookies sends them on WebKit as one value joined with `, `, which it accepts, where a newline in a value would make it refuse the response; the adapters for Chromium and Firefox send each as a header of its own.
- **The headers a request was sent with.** A request event's `headers` are what its event gives, which on Chromium and WebKit leave out what the network adds, `Cookie` among them (QUIRKS.md, Q158, Q181). `NetworkRequest.headersSent(target, request)` waits, within the operation's budget, until the headers as sent can be attributed to that hop. Chromium may need response or redirect information even after request `ExtraInfo` arrives; WebKit waits for the response, and Firefox, whose request event leaves out `Priority`, for the response or the failure. In a request-phase route handler, awaiting `headersSent` before continuing the request waits until the deadline on every backend, since the request isn't sent. On Chromium, awaiting `headersSent` before letting the same request's response proceed waits until the deadline: let the response proceed first, or read the immediate, possibly incomplete `request.headers`. A request that finishes, fails, is canceled, or loses its page settles the wait promptly with its available sent headers, falling back to its event's headers when none were reported; a request the model no longer keeps also gives its event's headers. The fallback can omit network additions such as `Cookie`. Stock WebKit reports no `Cookie` either way (`network.headersSent`, `partial`; Q226).
- **Bodies are collected for a subscription, not always.** `NetworkResponse.next` and `stream` with a `body` declare collection for their page or context in the subscription's scope before they return, up to `NetworkResponse.BodyLimit` (10 MiB; Effect's `HttpIncomingMessage.MaxBodySize` is a separate setting, for what this program reads). The response is delivered once its hop has ended and its bytes were read and decoded. A redirect hop has no body (`BodyUnavailable{redirect}`, without asking the browser), nor does a hop over the limit (`overLimit`), one the browser no longer has (`evicted`), or one that failed after its response started (`failed`). A body that hasn't finished by the deadline, such as an event stream's, times out `next`, with a hint saying the response matched, and fails a `stream` with `BodyUnavailable{streaming}` after `Deadline.DefaultBudget`; a response whose content type is `text/event-stream` is `BodyUnavailable{streaming}` at once (QUIRKS.md, Q40). A body that isn't what it was read as, `json` of one that isn't JSON, is `MalformedBody{expected}` (Q64). With `body: "stream"`, the response is delivered when it arrives, before any byte, and its `body` is a `Stream` of byte chunks, read while the subscription's scope is open: the bytes received so far, then each chunk, ending when the hop ends. It fails with the same `BodyUnavailable` reasons, and with `released` when read after the subscription's scope closes or its borrowed access is released, or under way when either happens; no deadline bounds it, and ending it early stops reading. Chromium reports chunks (`network.bodyChunks`, partial), from a buffer in the page's renderer: where a decoded subscription or a recording also keeps the page's bodies, in the browser process so they outlast a navigation, that buffer is off and the body comes whole at its end. Firefox and stock WebKit report none, and give the whole body as one chunk once the hop ends. A streamed body read after its page navigated away is still there on Firefox; Chromium and stock WebKit no longer have it (`evicted`).
- **Request bodies are opt-in too.** `NetworkRequest.next` and `stream` accept a `body` decoder of Effect's `HttpIncomingMessage<RequestError>` with inspect access. Collection is declared before returning, scoped to the target page or context, with `NetworkRequest.BodyLimit` (10 MiB) enforced separately for every subscriber. Capture runs without waiting for a response; streams start capture before consumption. `CapturedRequest<B>.body` is `Option<B>`: a native no-payload indication is `None`, while unavailable data is `BodyUnavailable` and incomplete or over-limit data is `BodyTruncated`, inside `RequestError`. Decoding uses `text`, `arrayBuffer`, `json`, schema decoders, or `urlParamsBody`, which preserves duplicate keys. Decoder results are owned and outlive the page. Text honors the charset with UTF-8 fallback and replacement decoding. Stock WebKit supplies nonempty reported text, refuses empty or missing reports whose completeness is unknown, refuses original-byte reads, and refuses multipart reports whose completeness it cannot establish; Chromium's multipart fallback can omit files and is refused too. Firefox conflates empty payloads with absence, and cannot independently address redirected bodies. Redirect races fail rather than returning another hop's data. Plain subscriptions and history collect no bodies, following [Pay for what you use](docs/decisions.md#pay-for-what-you-use).
- **Requests and responses are Effect's HTTP types.** A fulfilled response is an `HttpServerResponse` and a request change is an `HttpClientRequest` transform, so everything `effect/http` offers for building them applies. What each backend can change differs (CDP: URL, method, headers, and body; BiDi adds cookies), and a change it can't apply fails with `Unsupported` naming the field rather than being dropped. Effect marks its HTTP modules unstable, so `Route` can change when they do.

```ts
// Declaration
interface Registration { readonly remove: Effect<void> }          // idempotent; the scope's finalizer becomes a no-op
interface HandlerRegistration extends Registration { readonly handled: Watchable<number> }
// Route
interface Registration extends Declaration.Registration { readonly hits: Watchable<number> }
// InitScript
interface InitScript extends Declaration.Registration { readonly id: Id }   // also usable in { after: [...] }
```

- **The handler's return type is the obligation.** A handler that fails, interrupts itself, runs out of its `Deadline.DefaultBudget` (as read at `route`), or returns a decision the backend can't apply gets the default decision, `continue`; its failure is logged at Effect's `References.UnhandledLogLevel`, unless it interrupted itself, which logs nothing, and the decision is published as an `AutoResolution{PausedRequest}` (`policy: Default`; QUIRKS.md, Q105) on the page and its context, as it is when every matching route falls through. A handler interrupted because its route's scope closed falls through to the routes below instead, with nothing logged (Order, below). A paused request is never left hanging, and one no route matches continues at once. At an authentication challenge the default is the challenge's response, never the browser's own prompt, which waits forever on headless Firefox. A context the library creates with `cancelChallenges` has its challenges paused, so a challenge no route matches gets that response too, and `goto` commits at the server's `401`: every challenge on Firefox, a document's on Chromium, where a `fetch`'s or a subresource's still waits on the prompt, and none on WebKit, which refuses the option (`network.challenges`). It defaults to on for Firefox, where pausing challenges pauses nothing else, and off for Chromium, where it pauses every document and keeps request interception on, which slows every request; there an unanswered navigation fails with `net::ERR_INVALID_AUTH_CREDENTIALS`, as Chromium's own handling does headless (QUIRKS.md, Q252, Q254, and Q255).
- **When a route takes effect.** A route is in force for requests that start after its declaration returns. On Chromium, a request already underway without response interception may not pick up a later response route, even if its headers have not arrived. A response that does pause selects the current routes by precedence. On Chromium, a route added while a dialog is open, on a page with no route yet, can miss the request the page's script starts as that dialog returns, such as a `fetch` right after `alert`; requests that start later are routed.
- **Routes and the cache.** While a request or response route is in force for a page, the requests of its documents, frames, and dedicated workers bypass the browser's HTTP cache, so a request a route continues reaches the server. Removing the last such route turns the cache back on; an auth route leaves it alone. Exceptions: on Chromium, the setting is confirmed before the declaration returns except while a navigation is under way in the page or a dialog is open on it, when it is sent before and the page has it from the dialog's close, or shortly after the new document commits, so that document's earliest requests may still be answered from the cache (a route added before navigating avoids it); on Firefox, a dedicated worker's requests still use the cache, and a popup another context opens while a context's route is in force may send its first requests past the cache.
- **Order.** Routes compose by precedence: the page's before its context's, then the most recent first; `fallthrough` asks the next. `fallthroughWith(change)` asks the next with the request changed, as `continueWith`'s change does: the routes below see the changed URL, method, headers, and body, and are matched against the changed URL, so a new URL can reach another route; each change applies on top of the ones before. `continue`, and the default when no route is left or a route fails, send every change made, `continueWith` its own on top, and `fulfill` and `abort` leave them unsent. Only what differs from the request the browser paused is sent. A change can't set or remove a header the browser owns, the Fetch standard's forbidden request headers (`Cookie`, `Origin`, `Host`, `Referer`, `Content-Length`, `Trailer`, any `Sec-` or `Proxy-` header, and the rest), as a page's script can't: the request keeps the browser's value, and a continued request sends the context's cookies as they are when it goes, so a cookie set through `page.context.cookies` while the route ran is sent. On Firefox, a request whose headers a change alters sends the cookies Firefox chose when it paused instead: Firefox attaches none of its store's to the headers a continue gives, so the adapter puts back the paused request's own `Cookie`, which keeps Firefox's choice by credentials mode, `SameSite`, and partition. A new URL with another scheme than the request's is never sent, on any backend: `continue`, `continueWith`, and the default log why and continue the request unchanged, though the routes below a `fallthroughWith` still see it and can fulfill or abort it. Firefox sends a new URL only for a navigation that keeps its scheme and host, and refuses any other, so the request continues unchanged (`interception.continueUrl`). A request header change carries across the request's redirects: each later hop gets the names set and removed, applied to the headers the browser gives that hop, so the headers the route didn't change follow the browser's own redirect rules (a POST a 303 turns into a GET drops its body's headers, unless the route set one itself). A route that matches a later hop sees it with the change, and its own change, measured from what it saw, goes on top. While a page has a request carrying a change, it pauses every request; the change ends when the request finishes or fails, when the page closes, or when Strider's bounded request history lets the request go. On Firefox, a 301, 302, 303, 307 or 308 with a `Location` that a fetch completes without following (`redirect: "manual"`) can't be told from a redirect it follows, so the page keeps pausing until it closes or the history lets that request go. `hits` counts the requests a route was asked about. `options.times` bounds a route to its first n requests, whatever it decides for them, `fallthrough` and a failed handler included: each request claims a use before the handler runs, so requests paused at once never run it more than n times, and one that finds none left falls through at once. The route then removes itself, once the last request it handled is decided, so the handler isn't interrupted and its intercept outlasts the decision. `remove` works the same way: the route matches no new request at once, a handler already running finishes within its budget and its decision applies, `fallthrough` included, and the intercept goes once those requests are decided. Closing the route's scope interrupts a handler still running instead, and its request falls through to the routes below, with nothing logged. A `times` that isn't a positive integer fails `route` with `InvalidInput`. A route matches its pattern itself, with `Url.Pattern`'s rules; the browser is asked to pause what covers it: a glob as it is, an exact URL as the browser writes it (`http://h` as `http://h/`), and a `URLPattern` as its fixed prefix, up to its first variable part (QUIRKS.md, Q106). A pattern may also be a `RegExp`, tested against the whole URL with its `g` and `y` flags dropped, or a `URLPattern` object, which keeps its `ignoreCase` (`Url.Filter`); either works when made in another realm, such as a `node:vm` context, and neither is joined to a `baseURL`. The browser can read neither, so such a route pauses every request (`*`) while it is registered and decides in Node: each request waits for that round trip, matched or not.
- **Route decisions are Effects.** A one-line handler returns `Route.abort()` directly. A generator ends with `return yield* Route.abort()` after its other work. Handlers always return Effects, and each resulting decision remains restricted to its valid phases.
- **A response can be changed without its body.** `Route.continueWith({ status, headers })` at the response phase sends the server's response on with its status or headers replaced and its body as it came, on CDP and BiDi; Firefox can't fulfill there, and this is what it can do (Q93). WebKit can't do either without reading the body, which it can't (`interception.responseHeaders`).
- **Replaying a HAR is a route.** `Route.fromHar(path)` reads a HAR, or a zip such as `Har.record`'s `content: "attach"` writes, told apart by its signature, and makes a handler: `page.route("**/api/**", yield* Route.fromHar("api.har"))`. A zip's HAR is its one entry named `*.har` in any case (`har.har` in Strider's export, `Recording.HAR` in another tool's); a zip with none, or more than one, is `InvalidInput`, naming what it holds, rather than one picked. A plain HAR's `_file` bodies are read beside it, relative to its directory, as the handler is made; one outside that directory, by its name or by a symbolic link, is `InvalidInput`, and one that can't be read `ReadFailed`; the files are checked as they are when the handler is made, not guarded against a change to the directory while they are read. An entry matches by method and URL, and by body where both have one, which the export writes with `include: ["requestBodies"]`: byte for byte, except that two `multipart/form-data` bodies are compared with each one's own boundary delimiters (`--` and the boundary, at the body's start or after a CRLF) removed, so their fields' and files' bytes still match exactly (the entry's from its `Content-Type` request header, else `postData.mimeType`), as a browser picks a fresh boundary for each submission; among those, the one whose recorded request headers the request sent most of (names in any case, values exact; a header the request didn't send matches nothing) wins, and of those the latest. Its response is fulfilled as recorded, a redirect as a redirect (which WebKit doesn't follow, Q90), with its body decoded and the headers that described the encoding, and a redacted `Set-Cookie`, left out; an entry that failed without a response fails the request. A request nothing matches is aborted unless `notFound: "fallthrough"`. The file is read once, as the handler is made, so a missing or malformed one fails `fromHar` with `HarError{ReadFailed}` or `InvalidInput`, not each request.
- **A route has one phase.** `"request"` unless `options.phase` says `"response"`, when the server's status and headers are in (and on Chromium its body), or `"auth"`, at a challenge. The phase types what the handler is given and may return: `provideCredentials` is no decision for a request-phase route. A handler declared for more phases is accepted wherever those phases include every selected phase. The handler does not select the phase through inference. Response-only handlers must pass `{ phase: "response" }`, and authentication handlers must pass `{ phase: "auth" }`, including calls with explicit type arguments. If options may omit the phase, the handler must also accept request-phase input and return a request-compatible decision; union phases require compatibility with every possible phase. Narrow optional or union options before registering a handler specific to one phase.
- **What the backends do differs, and is said.** Chromium shows a route the CORS preflight of a cross-origin request, an `OPTIONS` request, which Firefox and WebKit don't; a fulfilled cross-origin response needs CORS headers on all three. WebKit pauses only a redirect's first hop, so a continue's header change reaches only that hop, and doesn't follow a redirect a route fulfills; it has no authentication phase. Firefox can't fulfill at the response phase or send a request other than a navigation to a new URL, nor a navigation to another scheme or host, and reports one failure for every abort reason, as WebKit does. WebKit ignores the charset in a fulfilled response's `Content-Type`, and gives one with none the type `text/plain`. Capability entries name each: `interception.responseBody`, `interception.responseFulfill`, `interception.fulfillCharset`, `interception.continueUrl`, `interception.abortReason`, `interception.redirects`, `interception.responseHeaders`, and `network.challenges`.
- **No second HTTP client.** A route has no `fetch` that performs the request outside the browser, as Playwright's `route.fetch` does: its cookies, proxy, TLS, cache, and service workers wouldn't be the browser's. A handler that wants that says so with `NetworkRequest.toHttpClientRequest(intercepted.request)`, its own `HttpClient`, and `Route.fulfill(HttpServerResponse.fromClientResponse(response))`.

## Dialogs, downloads, storage, permissions

```ts
// Dialog
const Dialog = Schema.Union([                         // what events report: data, so a dialog's history encodes
  Schema.TaggedStruct("Alert", { id: PromptId, message: Schema.String }),   // id: what Page.Status shows as prompt.id
  Schema.TaggedStruct("Confirm", { id: PromptId, message: Schema.String }),
  Schema.TaggedStruct("Prompt", { id: PromptId, message: Schema.String, defaultValue: Schema.String }),
  Schema.TaggedStruct("BeforeUnload", { id: PromptId, message: Schema.String }),   // the browser's text: empty on Chromium, a fixed text on Firefox
  Schema.TaggedStruct("Unknown", { id: PromptId, message: Schema.String })   // a browser that doesn't say which kind: stock WebKit
])
type Pending =                                         // what a handler decides: each shape offers only the decisions valid for it
  | Alert & { readonly accept: Effect<Decision> }
  | Confirm & { readonly accept: Effect<Decision>; readonly dismiss: Effect<Decision> }
  | Prompt & { readonly accept: Effect<Decision>; respond(text: string): Effect<Decision>; readonly dismiss: Effect<Decision> }   // accept answers with defaultValue
  | BeforeUnload & { readonly leave: Effect<Decision>; readonly stay: Effect<Decision> }
  | Unknown & { readonly accept: Effect<Decision>; respond(text: string): Effect<Decision>; readonly dismiss: Effect<Decision> }   // accept: as OK would; respond, refused unless it was a prompt, leaves it to the policy
declare const handle: <E, R>(page: Page.Page, handler: (dialog: Pending) => Effect<Decision, E, R>) =>
  Effect<Declaration.HandlerRegistration, Declaration.DeclarationError | TargetGone, Scope | R>   // Unsupported where nothing would ask it
// ready-made handlers; match on _tag for anything finer
declare const acceptAll: (dialog: Pending) => Effect<Decision>    // Alert/Confirm/Prompt/Unknown: accept; BeforeUnload: leave
declare const dismissAll: (dialog: Pending) => Effect<Decision>   // Alert: accept; Confirm/Prompt/Unknown: dismiss; BeforeUnload: stay

// FileChooser
const FileChooser = Schema.Union([Schema.TaggedStruct("Single", {}), Schema.TaggedStruct("Multiple", {})])   // what events report: data
type Pending =                                         // what a handler decides; doesn't pause the page; Cancel when no handler decides
  | { readonly _tag: "Single"; select(file: FileInput.FileInput): Effect<Decision>; readonly cancel: Effect<Decision> }
  | { readonly _tag: "Multiple"; select(files: ReadonlyArray<FileInput.FileInput>): Effect<Decision>; readonly cancel: Effect<Decision> }
declare const handle: <E, R>(page: Page.Page, handler: (chooser: Pending) => Effect<Decision, E, R>) =>
  Effect<Declaration.HandlerRegistration, Declaration.DeclarationError | TargetGone, Scope | R>   // Unsupported where nothing would ask it
declare const choose: (files: FileInput.FileInput | ReadonlyArray<FileInput.FileInput>) =>
  (chooser: Pending) => Effect<Decision, FileChooserError>   // [] clears the input; fails with InvalidInput on a Single chooser given several files, so Cancel applies

// Download
interface Download extends Pipeable, Inspectable {
  readonly id: Id
  readonly url: Url.Url                                  // fixed when the download begins
  readonly suggestedFilename: FileInput.FileName         // fixed when the download begins
  readonly status: Watchable.Watchable<Status>           // InProgress{received, total} | Completed | Canceled | Failed{reason}
  readonly finished: Effect<void, DownloadError | TargetGone | Timeout>   // status.waitFor(terminal), under the deadline
  readonly stream: Stream<Uint8Array, DownloadError | TargetGone | Timeout>   // the bytes, once it completes
  saveAs(path: FilePath.Local | string): Effect<void, DownloadError | TargetGone | Timeout>   // always a local path; waits for completion, under the deadline
  readonly page: Page.ObservedPage                       // the page it came from: the Page where the program controls it
  readonly path: Effect<FilePath.Local, DownloadError | TargetGone | Timeout>   // where the browser wrote it; waits for completion, under the deadline
  readonly delete: Effect<void, DownloadError | TargetGone | Timeout>   // removes the file once it ends; again does nothing; then path, saveAs, stream fail DownloadDeleted
  readonly cancel: Effect<void, DownloadError | Timeout>   // Unsupported on Firefox unless launched with allowSystemAccess
  // by default the file is in a temporary directory its context owns, removed when the context closes; a { directory } of the caller's keeps it until delete; saveAs copies it out first
}

// CookieJar: context.cookies
interface CookieJar {
  readonly list: Effect<ReadonlyArray<Cookie>, CookieJarError | TargetGone | Timeout>         // every cookie in the context
  listFor(url: Url.Url | string): Effect<ReadonlyArray<Cookie>, CookieJarError | TargetGone | Timeout>   // what a request to url would send
  set(cookie: Input): Effect<void, CookieJarError | TargetGone | Timeout>                     // a change, not a declaration: a scope doesn't undo it
  remove(match: Match): Effect<void, CookieJarError | TargetGone | Timeout>                   // by name, domain, path (each exact or a RegExp) and partitionKey; each defaults to any, so {} removes every cookie
  readonly clear: Effect<void, CookieJarError | TargetGone | Timeout>
}
// to effect/http's Cookie, unredacting the value explicitly; fails InvalidCookieName for a name outside the HTTP token grammar, such as "" or cart[item]
declare const toCookie: (cookie: Cookie) => Result<Cookies.Cookie, Cookies.CookiesError>
class Cookie extends Schema.Class<Cookie>("@usestrider/browser/CookieJar/Cookie")({   // Effect's cookie attributes plus what only browsers store
  name: Name, value: Schema.Redacted(Schema.String),     // values are classified
  domain: Domain, path: Schema.String,
  expires: Schema.Option(Schema.DateTimeUtc),            // None: a session cookie
  httpOnly: Schema.Boolean, secure: Schema.Boolean,
  sameSite: Schema.Option(Schema.Literals(["strict", "lax", "none"])),   // None: the cookie didn't say, and the browsers' defaults differ
  partitionKey: PartitionKey,                            // Partitioned only where the backend reports it: CDP (cookies.partitioned.reported)
  priority: Schema.Option(Schema.Literals(["low", "medium", "high"]))   // Chromium's alone
}) {}
interface Input {
  readonly name: Name | string
  readonly value: string | Redacted<string>
  readonly scope: { url: Url.Url | string } | { domain: Domain | string; path: string }   // which one is always stated
  readonly expires?: DateTime.DateTime.Input | undefined   // default: a session cookie
  readonly httpOnly?: boolean | undefined; readonly secure?: boolean | undefined   // default false, but secure is true for an https Url scope
  readonly sameSite?: "strict" | "lax" | "none" | undefined   // default: unset, so the browser's own default applies; "none" on a cookie that isn't Secure is InvalidInput
  readonly partitionKey?: PartitionKey | undefined       // default Unpartitioned
}

// StorageState: cookies, localStorage, IndexedDB, and origin-private files, per partition
class StorageState extends Schema.Class<StorageState>("@usestrider/browser/StorageState")({
  cookies: Schema.Array(CookieJar.Cookie),
  origins: Schema.Array(OriginState)                     // origin, partition and its top-level origin, localStorage, IndexedDB, opfs?; values and file bytes Redacted
}) {}
declare const Json: Schema.Codec<StorageState, string>   // Schema.fromJsonString(Schema.toCodecJson(StorageState)): encode to save, decode to load
```

- **Decisions are Effects.** Return a pending dialog or file chooser decision directly from a handler. After other work in a generator, end with `return yield* dialog.accept` or `return yield* chooser.cancel`; running a decision produces the value the handler returns, and the handler machinery sends it to the browser.
- **A dialog event is data; a handler gets the decisions.** `Dialog.next`, `stream`, and `history` report a `Dialog`, which observing doesn't decide; a handler receives it as `Pending`, with the decisions its kind offers.
- **Which handler decides.** The page's latest `Dialog.handle` still in its scope, chosen when the dialog opens; removing it leaves later dialogs to the one before. It has `Deadline.DefaultBudget`, as read at `handle`, per dialog. A handler that fails, is interrupted, or runs out of time leaves the dialog to the policy, and its failure is logged at Effect's `References.UnhandledLogLevel`. The decision is delivered by a resolver in the model's scope, apart from the handler's fiber, so a late handler can't contradict it. `handled` counts what a registration decided.
- **Default dialog policy.** It is explicit and has no delay. A context's `dialogs` option (`"dismiss"`, the default for owned contexts; `"accept"`; or `"leaveOpen"`) decides immediately when no handler claims a dialog. `beforeunload` is accepted under `"dismiss"`, so closing never hangs. On attached pages there is no default unless the caller sets one. Every automatic decision is an `AutoResolution` event on the page and its context (`decision: "dismiss"`, `policy: ContextOption{ name: "dialogs", value: "dismiss" }`) and is recorded on the operation that was running.
- **Every close is reported, with who decided.** `DialogClose` reports each dialog the browser closes, on its page and its context, naming the handler, the policy (as its `AutoResolution` does), or `Outside` for one decided outside Strider, such as by the user or another connection under `"leaveOpen"`. Who decides is recorded before the decision is sent, since Chromium and Firefox can report the close before they answer the command that caused it.
- **Waiting on a dialog.** An operation blocked by a dialog that a handler or the policy is resolving waits within its deadline, normally just a round trip. Under `"leaveOpen"` it fails immediately with a hint naming the dialog: the shared reason `PromptBlocking{kind, text}`, in `LocatorError` and `PageError`. That includes the click that opened it, whose dispatch `MayHaveBeenSent`, and an expectation on the page fails at once too. What blocks differs by browser: Chromium and WebKit block every evaluation while a dialog is open and Firefox doesn't, and on all three the input that opens a dialog returns only once it is decided; failing on every backend keeps one rule.
- **A file chooser is data; a handler's argument adds the decisions,** as for dialogs. Every page of a context the library creates has its choosers reported and decided, so none is shown. A chooser is a file input's: a picker no input backs, such as `showOpenFilePicker()`'s, is never reported, and on Chromium the page's call is rejected with an `AbortError`. A reported chooser is decided this way: the page's latest `FileChooser.handle` decides, with `Deadline.DefaultBudget` as read at `handle`, and otherwise the chooser is canceled and reported as an `AutoResolution` (`policy: 'fileChoosers: "cancel"'`, the one policy). On Firefox and launched stock WebKit the input gets a `cancel` event as the chooser opens, before any decision, and the files a handler chooses still arrive after it; their `fileChooser` capability is `partial`. `FileInput.local` uses native paths for browsers Strider launched. Absolute paths need no caller services; relative paths require the captured Effect `Path` service. Launched Local and Remote paths may be combined. A launcher container or wrapper with a different filesystem must use `FileInput.bytes` instead. Attached Local files require captured Effect `FileSystem` and `Path` services and transfer caller contents in sequential acknowledged 64 KiB chunks. They preserve basenames, available open-file stat modification times, and extension-inferred MIME, with `application/octet-stream` as fallback. Missing stat times and Bytes use page-side creation time. Locator read failures remain `FileUnreadable`; chooser failures are reported and cancel the chooser. Attached Local and Bytes may be combined and use this collector transfer, as do all-Bytes selections larger than 64 KiB in total. All-Bytes selections with a combined raw size of at most 64 KiB, including empty selections, instead send the complete encoded contents in one evaluation call that constructs and assigns the Files. This library-owned call reuses the engine utility world, or the page world on stock WebKit. Native paths cannot be mixed with transferred files; refusal precedes selection changes. The collector transfer scope closes opened files and discards the collector on every exit; transfer consumes the original operation or handler deadline, including time already spent in the user handler. Selection changes and `input`/`change` events occur only after all data arrives and final live-input validation succeeds; a single input refuses several transferred files with `InvalidInput`. An empty selection clears through page-side construction, including previously transferred files. Transferred chooser files and empty selections need an identified input or fail with `Unsupported`. A chooser given no files clears its input, as `setInputFiles([])` does; cancelling keeps the input's files, and a single chooser given several files is canceled with `InvalidInput`. A decision the backend refuses, such as files for an input outside the document where `fileChooser.detachedInput` is `unsupported`, cancels the chooser, which is reported as an `AutoResolution`. There is no library size cap; chunking bounds caller/wire overhead, while browser file storage remains proportional to the files and browser resource limits apply. Launched stock WebKit uses upload-time creation timestamps instead of disk modification times; attached transfers preserve available stat times. Stock WebKit's native upload currently appends paths on multiple inputs rather than replacing existing files; this is a known native-path limitation.
- **Downloads go where the context says.** Left to themselves, one browser cancels downloads and two save them into the user's home, so a context the library creates decides: by default (`downloads: "temporary"`) into a temporary directory made before it and removed after it, recorded on its span; `"deny"` allows none; `{ directory }` names one the caller owns, which is never removed; a relative one is resolved against the program's working directory with Effect's `Path`, and is `InvalidInput` without it. A route can also abort a download's request. Every browser writes into a partial file and renames it when done, so `path`, `saveAs`, and `stream` wait for completion, under the deadline in force. `delete` ends a file's life early, in either kind of directory, and a `saveAs` already copying finishes first; after it, `path`, `saveAs`, and `stream` fail `DownloadDeleted`. A temporary directory's close still removes the files not deleted; a caller's directory keeps them, and `path` still names them after the context closes. Progress is reported on CDP only (`downloads.progress`), and a download in progress when its context closes ends `Canceled`, whatever the backend says after. WebDriver BiDi has no command to cancel a download, so `cancel` is `Unsupported` on Firefox (`downloads.cancel`) unless the launch names `Firefox.LaunchOptions.allowSystemAccess`: then Strider finds the download in Firefox's own download list by its page, URL, start time, and the folder the context set, and discards it with its partial file, and BiDi reports it ended `Canceled`. When that doesn't pick out exactly one download, as in a context whose downloads go where Firefox chooses, `cancel` fails with `BackendFailure` and cancels nothing.
- **Cookies are a change, not a declaration.** `set` and `remove` act once, like a click; a scope closing doesn't undo them. Reading cookies needs a controlled context, as reading storage state does.
- **What the jar says.** `listFor(url)` filters the context's cookies as a top-level request to the URL would send them: by domain, path, `Secure`, and expiry, and a partitioned cookie only in its own top-level site. A `Url` scope sets a cookie for the URL's host and RFC 6265's default path, and makes it `Secure` when the URL is `https:` and `secure` is left out, so a `SameSite=None` cookie for an https URL is kept; `secure: false` keeps it from being `Secure`. A name may be empty, and a browser sends that cookie as its value alone; Firefox's BiDi refuses one, so `set` is `Unsupported` there (`cookies.nameless`), and a cookie whose name and value are both empty is `InvalidInput`, since browsers ignore it. So is a `sameSite: "none"` cookie that isn't `Secure`, which every browser refuses: Chromium and WebKit would report it set and store nothing, and Firefox would reject it. `remove` reads the jar and deletes each cookie that matches, in its own partition: Chromium's and WebKit's by setting it again, with its value, and an expiry in the past, which every browser removes; Firefox's with `storage.deleteCookies` by name, domain, and path, in the cookie's partition, or in every partition for a cookie listed without one; and `Browser.layerTest`'s outright, whatever its clock says. A string domain matches the domain with or without its leading dot, and a pattern is tested against the name, domain, or path as stored, with no state carried between cookies by a `g` or `y` flag. A partitioned cookie is `Unsupported` where the backend can't set one (`cookies.partitioned`: WebKit), and so is a `remove` that gives a `partitionKey`, even `Unpartitioned`. Firefox sets and removes a cookie in its top-level site's partition, but its list says of no cookie which partition it is in, and its list of one partition holds the top-level site's own unpartitioned cookies too. So there a listed cookie is `Unpartitioned`, and `remove` with `Unpartitioned`, or with a `Partitioned` key when a matching cookie may be the top-level site's own (its domain shares its last two labels with the site's), is `Unsupported` (`cookies.partitioned.reported`). A `remove` with no `partitionKey` removes each match in every partition. Firefox's partitions have no cross-site ancestor, so a `crossSiteAncestor` of `true` is `Unsupported` there (`cookies.partitioned.crossSiteAncestor`), in `set`, `remove`, and a storage state alike, where it fails a new context with `Incompatible`. A `Partitioned` key's `crossSiteAncestor` defaults to `false` (`None` reads as `false`) in `set` and `remove` alike, so one key sets and removes the same partition.
- **Storage state is the context's cookies and every origin it has seen.** `exportStorageState` reads, for every origin a document of the context committed at, in its pages and frames, open or since gone, and every origin a state imported into it held, that origin's `localStorage` and IndexedDB, each database with its version and each store with its key path, auto-increment, indexes, and records. A cross-site frame's origin is its page's top-level site's partition, and says so. On Chromium and Firefox, which key a frame's storage by whether a frame above it is cross-site (`storageState.partitioned.crossSiteAncestor`), so is a frame on the top-level site below a cross-site one: it is exported as the top-level site's partition with `crossSiteAncestor` true, read below the frames it was seen under, and restored from a frame below a frame on another site; `setStorageState` accepts such a same-site partition only with `crossSiteAncestor` true. Stock WebKit keys that frame's storage as the top-level origin's own, so there a state with a same-site partition below a cross-site ancestor fails `newContext` and `setStorageState` with `Incompatible{partitions}` before anything changes. An origin with a document open is read from it; one with none, from a page of the context whose documents a route of the library's fulfills, at the origin or in a frame of a page at its top-level origin, closed before the export returns. An origin that holds no `localStorage`, IndexedDB, or private files is left out. A context the connection creates records its origins from its creation; a context it controls later, such as an observed one, from when control begins, starting with the documents and frames it has open then, until the last control of it ends. Records are kept in a JSON-safe encoding of the library's, which keeps a `Date`, `Map`, `Set`, `ArrayBuffer`, or typed array; one it can't encode, such as a `Blob`, fails the export with `Unsupported`, naming its database and store. Where the origin has a private file system with entries, it carries them too (`opfs`), always, as it does IndexedDB: a flat list sorted by path, each a `Directory` (an empty one kept) or a `File` with its `Redacted` bytes, which `Json` writes as base64. A file a worker holds open through a sync access handle is read as it stands; one the page can't read fails the export with `BackendFailure`, naming its path, rather than being left out. Stock WebKit's MiniBrowser has no private file system (`storageState.opfs` is `unsupported`), so a state with files refuses there with `Unsupported` before a context is created or replaced, rather than dropping them. Only a secure context has a private file system, so a state with files for an origin that isn't potentially trustworthy (HTTPS, or HTTP on a loopback host: `localhost`, `*.localhost`, either with a trailing dot, `127.0.0.0/8`, or `[::1]`), or a partitioned origin whose top-level origin isn't, refuses the same way, with the same capability, on every backend. `UserContext.Options.storageState` sets the cookies before the context's first page, then writes each origin's storage from a page of the context whose documents a route of the library's fulfills, from a frame of a page at the top-level site where it is partitioned; that page is closed before the context is returned. A partitioned cookie the backend can't set fails the context with `Incompatible{partitions}` before it is created, and a cookie with an empty name where the backend can't set one (`cookies.nameless`: Firefox) fails it with `Unsupported`, as `setStorageState` does before it changes anything. A `SameSite=None` cookie that isn't `Secure`, which every browser refuses, fails either with `InvalidInput` the same way, on every backend. A partitioned origin records the top-level origin it was read under (`topLevelOrigin`), and is restored under a page there: stock WebKit keys a frame's storage by that origin, port included, where Chromium and Firefox key it by the site (QUIRKS.md, Q232). A state saved without one is restored at its site's default port.
- **Existing-context replacement is opt-in.** A context created with `storageStateTracking: true` may have its storage replaced. Its recorded origins, as every context's, include their ancestor origins, imported state, frames, and closed pages. `setStorageState(state)` clears cookies, localStorage, IndexedDB, and available origin-private files in incoming and historical partitions, then restores the supplied state. It preserves existing pages and URLs. Untracked contexts, concurrent replacements, acquired virtual authenticators, and unreproducible incoming partition metadata refuse before mutation. Release storage handles and stop page/worker writers first: failures and cancellation can leave partial changes, with no rollback, and pending IndexedDB deletions may complete later. HTTP cache, existing-page sessionStorage, and service-worker registrations are unchanged. This contract is deliberately not full Playwright equivalence.
- **Storage state is a Schema, and saving it is explicit.** `context.exportStorageState` returns the full restorable state with every secret `Redacted`, so logging it shows nothing. Writing it somewhere is a visible step through the codec: `Schema.encodeEffect(StorageState.Json)(state)` writes the secrets out in full, because that is the point of saving them, and `Schema.decodeEffect(StorageState.Json)` reads them back, validating either way. The codec is built with `Schema.toCodecJson` for that reason: Effect's default JSON encoding writes a `Redacted` as `"<redacted>"`, which is what the CLI's `--json`, MCP results, and logs should show, and would empty a saved file of its secrets. A runtime test pins the difference. Diagnostic JSON of a context never contains secrets.

## Page time

```ts
// PageClock
interface PageClock {
  install(mode: Mode): Effect<Declaration.Registration, Declaration.DeclarationError | TargetGone | Timeout, Scope>   // needs before-author-script timing
  adjust(duration: Duration.Input): Effect<void, PageClockError | TargetGone | Timeout>      // advances by a whole millisecond, rounded up, firing every due timer in order; fails with the first a timer threw; an offset clock keeps running, a fixed one's wall time stays put
  setTime(at: DateTime.DateTime.Input): Effect<void, PageClockError | TargetGone | Timeout>  // jumps; due timers fire at most once, like waking from sleep; a fixed clock's timers keep their schedule
  pauseAt(at: DateTime.DateTime.Input): Effect<void, PageClockError | TargetGone | Timeout>  // controlled from `at`, jumping there as setTime does; not before the clock's time (InvalidInput)
  readonly resume: Effect<void, PageClockError | TargetGone | Timeout>                       // real time again, from now
}
type Mode =
  | { readonly mode: "fixed"; readonly at: DateTime.DateTime.Input }       // wall time frozen at `at`; timers run
  | { readonly mode: "offset"; readonly by: Duration.Input }               // wall time shifted; runs in real time until adjust or setTime moves it
  | { readonly mode: "controlled"; readonly at: DateTime.DateTime.Input }  // wall time, monotonic time, timers and frames move only when told
```

- **Effect's words.** `adjust` and `setTime` mean what they mean on `TestClock`, so a test reads the same whichever clock it moves.
- **One timeline per scope.** `page.clock` covers every document and frame of the page, because a test's time must not reset when the page navigates. Each operation is appended to a log that new documents replay. `context.clock` is the same thing, context-wide.
- **Actionability keeps working.** Readiness sampling uses native rendering, not the page's clock, so a paused clock does not stall `click`. Nothing advances page time implicitly.
- **Separate clocks.** Page time never touches library deadlines, and `TestClock` never touches the page.
- **Clock failures are `PageClock.PageClockError`:** `NotInstalled`, `InvalidInput` (a time that doesn't parse, or a duration that doesn't, isn't finite, or has a part that isn't, for `adjust` a negative one, and for `pauseAt` a time before the clock's when the call starts), `EvaluationThrown` (the first error a page's timer threw), and `BackendFailure`.
- **The clock is the library's.** No backend has an application clock to drive, so `install` adds a script of ours to each document's main world, before the page's own, which replaces `Date`, `performance.now`, `Temporal.Now`'s readings of the time, the timers, animation frames, and `AbortSignal.timeout`, whose signal aborts when the clock reaches its time, as a timer fires; operations reach every current document of the scope by evaluation there, and a new document starts where the timeline is. On a fixed or offset clock the timers run in real time on the shim's own timeline, which `adjust` moves forward, and `setTime` on an offset clock, `performance.now()` with them; `setTime` on a fixed clock sets only its wall time, and the timers keep their schedule. Animation frames on a fixed or offset clock follow the browser's rendering, so moving the clock doesn't run them sooner. `resume` turns any mode into an offset from the time the clock shows, its waiting timers keeping the delay each had left; `pauseAt` turns any mode into a controlled one at a time no earlier than the clock's. On a clock installed as controlled, `performance.now()` is the controlled time since the clock reached the document and `performance.timeOrigin` the wall time then; after `pauseAt` it carries on from where it was, and `performance.timeOrigin` becomes the wall time it counts from; after each timer an operation fires, the page's queued tasks run, the clock waiting while the page keeps posting messages, up to the operation's deadline, and a timer set then with no delay waits 1 ms. Each timer costs that real time, so a long `adjust` over a frequent interval can outlast the deadline; `setTime` fires each due timer once. A timer that throws is reported to the page and fails the operation (`EvaluationThrown`) once the clock reaches its time. A document loaded before `install` gets the clock then; what its scripts captured before keeps real time. Workers, CSS animations, and `document.timeline` keep real time, except dedicated workers under `install(mode, { workers: true })` (Init scripts in workers, above). A page's clock and its context's can't both be installed (`Conflict`). The shim's controls are on a symbol a page that enumerates the window's symbols can find.

## Capabilities

```ts
page.capability(Capability.AxTree)         // Effect<AxTreeReader, CapabilityError | TargetGone | Timeout, Scope>   — reason: Unsupported{capability, backend}
page.capability(Capability.Screencast)     // Effect<ScreencastControl, CapabilityError | TargetGone | Timeout, Scope>
page.capability(Capability.VirtualAuthenticator) // Effect<WebAuthn.VirtualAuthenticator, CapabilityError | TargetGone | Timeout, Scope>; control required
page.capability(Capability.Video, { size?, fps?, path?, overwrite? }) // Effect<VideoRecording, CapabilityError | TargetGone | Timeout, Scope>
page.capability(Capability.Overlay)        // Effect<OverlayControl, CapabilityError | TargetGone | Timeout, Scope>; control required
browser.capabilities                       // Watchable<Browser.CapabilitySet>: the current set, with evidence and limitations
```

Common members are on every backend. Specialized features are reached through a capability handle bound to *this* page, so a feature from one browser can't authorize an operation on another.

- **Native or `Unsupported`.** A native capability uses a browser channel Strider speaks; otherwise acquisition fails with `Unsupported`, and the capability table records why. A backend gains support through an optional service explicitly provided to its browser layer, without changing the capability handle callers use. The table reflects the services the layer was given. Chromium's optional `VideoWriter` for `Capability.Video` is the existing precedent.
- **Emulation and fallback are future APIs, not built.** An emulated version must be a separate capability with its fidelity limits documented; it must never silently replace the native capability. Choosing native support first and emulation otherwise must be explicit in the caller's code, and the result must identify whether it is native or emulated. No emulated authenticator or fallback combinator is declared or implemented today. This rule does not add Firefox authenticator support: both launched and attached Firefox still fail acquisition with `Unsupported`.
- **Native passkeys on one page.** `Capability.VirtualAuthenticator` requires control and creates a scoped Chromium CTAP2/internal authenticator: resident keys and user verification supported, verified true, automatic presence true, UI disabled. Firefox BiDi and stock WebKit fail acquisition with `Unsupported`. One acquisition per page is allowed; overlap fails with `CapabilityError`. The `WebAuthn.VirtualAuthenticator` handle exposes `credentials`, `addCredential`, `removeCredential`, `clearCredentials`, `setUserVerified`, and `setAutomaticPresenceSimulation`. `WebAuthn.Credential` is a Schema with binary credential ID, RP ID, resident flag, redacted PKCS#8 key bytes, validated by Chromium, optional user handle (required for resident credentials), unsigned 32-bit signature counter, and optional backup/name metadata. Invalid imports fail with `WebAuthnError{InvalidInput}` without echoing values; duplicate imports and missing removals fail with `WebAuthnError`. Credentials survive navigation on that page. Listing then adding to a second page's or popup's own authenticator explicitly copies a credential, starting from its exported counter; copies keep separate signature counters. The [passkeys guide](website/src/content/docs/tools/passkeys.mdx) shows both flows. Scope release removes the authenticator and disables its virtual environment; stale handles fail with `TargetGone{AccessReleased}`. Page/context closure before release is safe. Context-wide sharing and JavaScript replacement of `navigator.credentials` are not offered.
- **A video file.** `page.capability(Capability.Video)` gives a `VideoRecording` whose `file` completes with the WebM's path once the capability's scope has closed. Firefox writes it itself when launched by the program; Chromium needs an optional `VideoWriter` provided to its browser layer. Without a `path`, on Chromium and Firefox the context must allow downloads to a directory; WebKit instead needs explicit `video: { polled: Duration.Input, directory: string }` options on its layer, as well as a writer, and writes into that directory or to `path`. `Capability` carries an options type, `never` for every capability but `Video`, whose `VideoOptions` are:
  - `size: { width, height }`, positive integers: the file's pixels, every image scaled to fit, centred, and padded black. It defaults to the page's viewport at acquisition, scaled down, never up, to fit 800 by 800, as Playwright's `recordVideo` does. An emulated viewport is read from the model. Otherwise nothing is measured in a page realm, which a navigation started as recording starts would destroy: Chromium reads the layout viewport in CSS pixels with `Page.getLayoutMetrics` on the page's session, Firefox is given an 800 by 800 box that it fits the viewport inside, and WebKit fits its first picture, in device pixels. Firefox is given the size as `startScreencast`'s `video` constraints and keeps the page's aspect ratio inside it without padding.
  - `fps`, finite and positive: on Chromium and WebKit, a constant-rate file at that rate, passed to the writer as `Destination.fps`, which `layerFfmpeg` resamples itself: output frame k, at k / fps, shows the latest image at or before it, and frames run to the stop time rounded up to a whole frame, so the file ends at most one frame after stop. On Firefox it is `startScreencast`'s `frameRate`, a ceiling: frames keep their own times, and only whole numbers are taken (`Unsupported` otherwise). Absent, the file is variable-rate.
  - `path`, absolute, in a directory that exists, and not itself a directory or other non-file entry: the file is written in that directory and moved to `path` when it ends, so the context's downloads aren't needed. It needs the program's `FileSystem`.
  - `overwrite`, `@default true`: with `false`, an existing file fails acquisition, and the final move is a hard link, which fails rather than replace a file that appeared while recording; the recording stays at its temporary name and `file` fails with `BackendFailure`.
  Invalid options fail acquisition with `CapabilityError{InvalidInput}` before recording starts.
- **Recording overlays on every backend.** `Capability.Overlay` requires control. `overlay.add(html, { duration? })` shows the caller's HTML over the page until its scope closes or `duration` passes, returning once it is drawn; `overlay.chapter(title, { description?, duration? })` shows a title card for `duration` (2 seconds by default) and returns once it has gone; `overlay.hide` and `overlay.show` hide and show every overlay without removing any. `overlay.actions({ duration?, position?, cursor?, style? })`, while its scope lives, annotates each locator action that sends input (`click`, `dblclick`, `hover`, `tap`, `check`, `uncheck`, `dragTo`, `fill`, `press`, `pressSequentially`, `selectOption`, `clear`): a title naming the action and its locator, a cursor moved to its top-level point unless `cursor: "none"`, and `style.point` and `style.highlight` marks only when given. It then waits `duration` (500 ms by default) within the action's deadline, before the action's last check, so the input goes where the target is after the wait. Trials and `page.mouse` or `page.keyboard` input aren't annotated. Overlays are page DOM under a closed shadow root that locators, snapshots, `readHtml` and hit tests leave out, drawn again in each document the main frame commits, so they appear in screenshots too; WebKit's polled video can miss a mark shown for less than its interval. Nothing is installed or watched on a page that never acquires it. Playwright's deprecated `fontSize` is not built: `style.title` sets the title's font.
- **The accessibility tree has its frames.** `AxTree`'s `read` stitches each iframe's tree in under its `Iframe` node, read on the session that owns the frame, so a cross-site frame out of process is there too.

## Agents

```ts
const snap = yield* page.snapshot()                    // aria + inferred interactivity; e.g. `- clickable "Add to cart" [ref=e9] [inferred: cursorPointer]`
const [id] = snap.refs.keys()                          // Snapshot.RefIds come from the snapshot, already branded
const button = snap.ref(id)                            // a Locator pinned to one node; acting fails with StaleRef{why} after navigation or document.open()

// One toolkit definition serves an in-process model, an MCP server and the CLI (CLI.md).
const toolkit = yield* BrowserToolkit.make({
  context,                                             // the model works in this context; every page tool names its page
  secrets: { password: yield* Config.Redacted("PASSWORD") },   // the model sees %password%; substitution happens at dispatch
  capture: CapturePolicy.strict,                       // required: what snapshots and screenshots may contain
  browser                                              // optional: lets tabs and control reach the browser's other pages
})
// tools: pages, newPage(url, name?, waitUntil?), tabs, control(tab | url, name?), release(page), goto(page, url, waitUntil?), back(page),
//   snapshot(page), find(page, query, role?, exact?), click(page, target),
//   fill(page, target, text | %secret%), press(page, key), select(page, target, values), scroll(page, target),
//   screenshot(page), next(page, event, filter) → a wait handle, await(wait), expect(page, target, condition),
//   history(page, event, filter)
// parameters are Schemas: a model's "e12" is decoded to a Snapshot.RefId and checked against that page's latest snapshot
LanguageModel.generateText({ prompt, toolkit })
McpServer.toolkit(toolkit)
```

- **Waits for later events are explicit.** Action tools do not add a wait for later page events, but they await browser/protocol completion, which can include navigation or a busy page responding. Input completion is not guaranteed to be immediate. Each result carries the outcome of the call, then a digest of what the event logs recorded since the previous call: navigations, popups, dialogs and who decided them, downloads, uncaught exceptions, console errors, failed requests, and validation observed during clicks. Its boundaries are calls, not time windows, and it reports what was seen without claiming what caused it.
- **Changes are diffed, not guessed.** Whether the page changed is a question for `snapshot.diff`, asked explicitly.
- **Waiting is a tool like any other:** `next` and `await` for events, `expect` for conditions.
- **Failures go back to the model.** Tools are `effect/ai` `Tool`s with `failureMode: "return"`, so a `LocatorError`, `Timeout`, or stale ref reaches the model as data, hint included, instead of ending the conversation. Because results and errors are Schemas, they encode for the model without a hand-written serializer.
- **As built.** The tools are `pages`, `newPage`, `tabs`, `control`, `release`, `goto`, `back`, `snapshot`, `find`, `screenshot`, `click`, `fill`, `press`, `select`, `scroll`, `next`, `await`, `expect`, `history`, `route`, and `dialog`, defined once in `BrowserToolkit.toolkit`; a failure is a `BrowserToolkit.ToolFailure`, the library error's tag, its reason's, and its message. Each result is `{ outcome, sinceLast }`. Pages are named as they are created (`newPage`'s `name`, or `p1`, `p2`…) or first seen; `newPage` checks its `name` before it opens a page, and closes the page again when its navigation fails, so a failed call leaves no page. `newPage` and `goto` wait for `domContentLoaded` unless their `waitUntil` says `commit` or `load`, where `Page.goto` returns at commit; `back` returns at commit. A target is a ref from the page's latest snapshot, refused with a hint naming the page whose snapshot it came from, or `role=button[name="Save"]`, `text="Add"` (exact) or `text=Add`, `label=…`, `testid=…`, or `css=…`. `select` chooses by label, as the snapshot names options. `route` and `dialog` declare for the toolkit's scope and answer a registration (`r1`). `find` takes a fresh snapshot, which becomes the page's latest, and searches it for refs by name or text; `history` narrows console messages by `level` and network to the `failed`; and, for a toolkit given the `browser`, `tabs` lists the browser's other pages, `control` takes one, named, and `release` gives it back. The tools that act bring their page to the front first (QUIRKS.md, Q167). `CapturePolicy.strict` searches only the redacted tree in `find`, preserves labels and role filters, and sends exception markers with occurrence time but no page-supplied details in digests and history. It sends no screenshots; masks editable fields' text and all validation messages in snapshots as `•••`; preserves labels, roles, invalid state, and refs; and leaves console text out. Editability is snapshot data independent of role, including semantic and plaintext-only contenteditables. Names that contain field content copied through descendants, embedded values, referenced controls, nearby fields, or image-alt inference are masked too, following native/ARIA field ancestry through shadow hosts and assigned slots. Field editability and name provenance are computed only for redacted capture, including custom policies; ordinary library snapshots and full capture omit that masking metadata. Mixed names are masked whole; native select and ARIA listbox option names are masked with their field subtree. This is a bounded policy, not a secrecy or inference guarantee: ordinary text, labels, URLs, dialogs, and other metadata remain visible. Assertions such as `expect --text` and action selectors still match original content and can confirm guesses at masked values. Its redacted snapshots show `[invalid] [validationMessage="•••"]` without the reason's text; `CapturePolicy.local` uses full snapshots that retain field text and messages, and allows screenshots and console text. A `%name%` in a parameter is a secret's value only when `secrets` has that name, and any other, such as a URL's `%C3%`, is sent as written (QUIRKS.md, Q250); every result has a secret's value put back as `%name%`. Unknown placeholder names are reported in successful results' `sinceLast` or appended to typed failure messages without changing their error or reason, with a suggestion when exactly one configured name is within one insertion, deletion, or substitution. Diagnostic names start with an ASCII letter and continue with ASCII letters, digits, underscores, or hyphens; two hexadecimal digits are always URL escapes. A longer candidate starting with a hex pair, whose closing `%` starts another hex escape, is exempt unless any configured name is within one edit. This syntax is ambiguous: `%ACtext%20` normally stays quiet, but `%adminpas%2024` warns when `adminpass` is configured. Escaped URL text close to a configured name can therefore warn too. `strider mcp` serves the toolkit to an MCP client for a CLI session (CLI.md).

Snapshots:
- **Many sites aren't accessible.** Clickable `<div>`s have no role and icon buttons have no name, so the default `snapshot()` adds two kinds of inferred information to the accessibility tree:
  - *inferred interactivity:* click listeners where the backend can list them, `cursor: pointer`, `tabindex`, `contenteditable`, `onclick`, password inputs;
  - *inferred names:* visible text, `title`, `placeholder`, `alt`, a nearby label.
- **Password controls.** Password inputs without an explicit ARIA role appear as `editable [ref=e1] [inferred: password]` when inferred interactivity is enabled. Their accessible names, including labels, titles, and placeholders, are retained; controls with no accessible name stay unnamed, without nearby-label inference. Disabled and read-only inputs retain this designation. Explicit ARIA roles are preserved. Password values do not contribute to snapshot names or find data, including when another element references the input for its name.
- **Every inference is tagged with its evidence** in both the value and the text, so a model or a reader can tell `button "Save"` from `clickable "Save" [inferred: cursorPointer]`.
- **`snapshot({ sources: "aria" })` is the pure accessibility tree,** which `Expect.toMatchAria` matches against: a locator's from its match's node, a page's from its `document` node, named by its title. `AriaPattern.anywhere` matches a fragment at any depth beneath that root. Neither form sees an iframe's contents, which a snapshot stitches in by default and leaves out with `frames: false`: to match inside a frame, locate through `page.frame(...)`.
- **The tree is the engine's,** the one `getByRole` matches, the same on every backend. An element with no role gives its children to its parent, except that the default snapshot, which adds interactivity, keeps a `generic` node, with its ref, for one that has a name, such as a `title`, or holds text of its own, so `<div title="Element title">Element content</div>` is `generic "Element title"` over its text; an inline element holding only text stays part of its parent's text even when it has a name, and an empty wrapper still gives its children to its parent; hidden and inert elements are left out, and while a modal dialog is open, everything outside the topmost one; text is a `text` node unless it only repeats its parent's name, so a list item's text is its child, since a list item's name doesn't come from its content; an iframe is an `iframe` node with its frame's tree inside by default, whose refs are prefixed (`f1e3`), and with `frames: false` a node with its own ref and no children. An element another names in `aria-owns` sits under its owner, after the owner's own children in the attribute's order, and nowhere else: the first element in the document to name it owns it, ids resolve in the owner's own document or shadow root, an element can't own itself or one above it by its parents, its owners, or any mix of the two, and it stays out when an ancestor where it is hides it. A locator's snapshot follows the same tree, so it holds what its subtree owns and not an element inside it that an element outside owns. Click listeners aren't inferred on any backend yet (`snapshot.clickListeners`).
- **Same node, same ref** while its document lives, so a renamed button keeps its ref. `generation` names the engine's ref table for the document. A ref never rebinds: its node removed is `StaleRef{Detached}`, its document replaced `Replaced`, a ref no snapshot of the document gave `OtherSnapshot`, and a table installed again `BindingLost`.
- **Diffs are explicit** (`snapshot.diff(previous)`), never an automatic switch between full and delta output.
- **Visual-only UIs** (canvas, maps) need screenshots and coordinate actions. The toolkit offers those as an explicit tool set rather than a fallback.

## Recordings: traces and HAR

```ts
// Trace
declare const record: (target: UserContext.UserContext | Page.Page, options?: Options | undefined) =>
  Effect<Recording, TraceError, Scope>                   // with no options: spans, logs, errors and console; nothing captured from the page
interface Options {
  readonly screenshots?: "perAction" | "off" | undefined                                    // default "off"
  readonly screencast?: "native" | { readonly polled: Duration.Input } | "off" | undefined  // native: video when available, otherwise screencast frames; default "off"
  readonly domSnapshots?: boolean | undefined                                               // default false; needs network: true
  readonly network?: boolean | undefined                                                    // default false; HAR entries, so snapshots render with their resources
}
interface Recording extends Declaration.Registration {
  exportTrace(path: FilePath.Local | string): Effect<FilePath.Local, TraceError>          // Playwright's trace-viewer zip, format 9
}

// Har
declare const record: (target: UserContext.UserContext | Page.Page, options: Options) => Effect<Recording, HarError, Scope>
interface Options {
  readonly content: "embed" | "attach" | "omit"          // required: never inferred from a file extension
  readonly resourcesDir?: string | undefined             // default none: attach writes one zip; with it, a plain HAR and each body a file there, inside the HAR's directory; InvalidInput without attach
  readonly detail?: "full" | "minimal" | undefined       // default "full"
  readonly url?: Url.Filter | undefined                   // default: every request; a RegExp or URLPattern object is not joined to baseURL
  readonly webSocketFrames?: boolean | WebSocketObservation.Options | undefined   // default false; true is the browser's frames, Unsupported on BiDi; { implementation: "script", workers?, timing? } watches the target through a page script while it records, as observeWebSockets does, with its defaults, and marks entries _observedBy: "script"; each recording takes one source's frames; CDP's and stock WebKit's recordings have no handshake entry for a script's frames yet
  readonly inFlightAtStop?: "wait" | "markIncomplete" | undefined   // default "markIncomplete": stopping never waits unless asked
}
interface Recording extends Declaration.Registration {
  readonly entries: Watchable<number>
  exportHar(path: FilePath.Local | string, options?: ExportOptions | undefined): Effect<FilePath.Local, HarError>   // redacted unless include names a SecretClass
}
type SecretClass = "credentials" | "cookies" | "authorizationHeaders" | "typedText" | "requestBodies"
```

- **Spans are the record.** Every operation is already a span (Conventions, "One span per operation"), so whatever tracer you install already receives the trace: `effect/observability`'s OTLP exporters for any OpenTelemetry backend, or `effect/devtools` to watch it live in Effect's DevTools. `Trace.record` adds what spans can't carry: page-side captures (screenshots, screencast, DOM snapshots) as span attachments, and the export.
- **Playwright's zip is one export.** `exportTrace` writes format version 9, which Playwright's trace viewer opens (research/playwright-trace-format.md). The archive, like a HAR recorded with `content: "attach"`, is written with `effect/encoding`'s `Zip` (Effect 4.1.2, experimental), so both modules are `@stability experimental`.
  - The viewer rejects files newer than itself, and version 10 is unreleased.
  - Spans become the viewer's nested steps, and logs and errors become its log and error events. A failed expectation's error message retains the original expectation and includes its last observation, observation history, check count and triggers, elapsed time, nearest match, and suggestions where available. Each export applies its diagnostics preset: URL expectations redact query values, credentials, and fragments under `"strict"`, and keep whole URLs under `"local"`; expected URL regexps and titles are hidden under `"strict"`, and form values under both presets. Redaction follows the originating expectation through enclosing operations and rethrows. The caller's original failure is unchanged. Direct `Expect.that(page.url, condition)` and `Expect.that(page.title, condition)` classify observations as URLs and titles too, including each fresh title getter effect. Classification follows the exact library source and the same failure object, not user transformations (`Watchable.map`, `Effect.map`, or wrappers) or reconstructed failures. Generic condition descriptions remain user-authored text and are exported as written. This is source metadata, not string inference or general secret tracking.
  - Actions carry our own names, never Playwright's, because the viewer special-cases Playwright's names and assumes their selector syntax.
  - Steps carry available caller file, line, and column locations in `before.stack`, and the archive includes local sources at `src/<sha1(path)><extension>`, which the viewer's Source tab reads. `Operation.fn` retains its call site; synchronous public wrappers and getters capture theirs. Operations constructed later use the nearest available enclosing caller frame, so a location is not always the individual operation's call site. Runtime stacks and source maps determine what is available; unavailable frames are omitted, including when stack capture is disabled. Operation-span suppression does not suppress these locations.
  - Source files are read at export time, once per referenced path per export. Missing or unreadable files are omitted while their locations remain; interruption and defects still fail the export. Only local paths are read: remote sources and missing source-map originals are not recovered. Source paths and contents are included unchanged under every diagnostics preset; edits before export appear in the archive.
  - Timestamps come from a real monotonic clock, never Effect's `Clock`, so `TestClock` can't freeze them.
- **Levels are opt-in, and their costs are stated.**
  - Actions, logs, errors, and console output are always recorded.
  - Screenshots and the screencast cost bandwidth. BiDi has no native screencast, so it is polled at the interval you choose.
  - DOM snapshots are a capture of our own, in the engine's world, which changes nothing in the page and hooks nothing (below). They still need control, as every level does: `record` takes a `Page` or a context, never a page you may only inspect, and snapshots need `network: true`, whose body collection is a declaration.
- **Exports are explicit and redacted.** Both files cross a persistence boundary (`export*`). Classified fields are stripped under the active diagnostics preset, and raw content (bodies, snapshots, screenshots) is included only when asked for. Trace source paths and files are included unchanged, as described above.
- **Recording failures** are `Trace.TraceError` and `Har.HarError`: `WriteFailed{path}`, `NotPermitted`, `Unsupported` (a level the backend lacks), and `BackendFailure`; a HAR's `url` that doesn't compile is `InvalidInput`. A target whose grant was released is `TargetGone{AccessReleased}`.
- **HAR recording** records requests as sent. With `content: "attach"`, bodies and a WebSocket's frames (a `.jsonl` file, one message a line, named by the handshake's `response.content._file`) are files: in the zip, or with `resourcesDir` in that directory, which `_file` names relative to the HAR's. Timings follow the HAR spec, and an entry without a body says why. On BiDi, the body collectors start when the recording scope is acquired.
- **As built.** A HAR has one entry per hop, from the target's requests, with the response and its end; a body is read as its hop finishes, and an export waits for those reads but never for a hop still in flight, which is `_incomplete` unless `inFlightAtStop: "wait"`. Timings are the library's own: `send` 0, `wait` from the request to the response, `receive` to the end, and `blocked`, `dns`, `connect`, and `ssl` -1, since no backend reports them alike; `startedDateTime` is wall time anchored as the recording starts. On Chromium the headers are the ones the network sent and received, cookies included (QUIRKS.md, Q158); so are a `NetworkResponse`'s, while a `NetworkRequest`'s are the ones Chromium's main event gives. A recording on Chromium keeps a document's body after the page has left it (Q160), and so does one on WebKit, whose adapter reads it as its load finishes (Q179). A document whose load the next navigation cut off has no body on Chromium and Firefox, and its request ends as aborted (`net::ERR_ABORTED` on Chromium, which reports no end of its own for it); WebKit's recording holds that navigation until the load finishes, so it has the body. `content: "attach"` writes one zip, `har.har` and the bodies it names by `_file`, or with `resourcesDir` a plain HAR and the bodies as files in that directory, which must be the HAR's directory or inside it, checked on the real paths, links followed, as they are when `exportHar` starts, not guarded against a change to the directory while it writes; a WebSocket's frames are then a `.jsonl` file, not `_webSocketMessages`. A trace's steps are the library's operations on the target, through the span helper, nested under the caller's spans, which each span the operations recorded in them; a dialog or file chooser handler's decision is a top-level step of its own, with no caller location, and the operations the handler runs nest inside it; `exportTrace` writes `trace.trace` and `trace.network` in one zip, with the screenshots, frames, and bodies. The header of `trace.trace` states, as `options`, the viewport, device scale factor, mobile flag, and user agent the target's context was created with, each only where it was declared, so a context created without them has `{}`; extra HTTP headers, credentials, cookies, and emulation applied later are left out. A response's `bodySize` is the body as sent, content-coded, without its transfer framing, and `_transferSize` the whole response as received, framing included, by the rules `NetworkRequest.sizes` follows, with `content.compression` from the first, and each `headersSize` the request's or response's header block, by the same rules, all -1 where the backend doesn't count them; with `detail: "minimal"`, a response's `bodySize` and both `headersSize`s are -1, and `_transferSize` and `content.compression` are left out. Entries carry Playwright's `_monotonicTime`, `_resourceType`, `_frameref`, `_transferSize`, `_failureText`, `_file`, and `_webSocketMessages`, and our `_servedBy`, `_incomplete`, and `_observedBy` (`"script"` on a handshake whose frames a page script reported).
- **DOM snapshots, captured our own way** (research/playwright-trace-snapshots.md). With `domSnapshots: true` (and `network: true`, else `InvalidInput`), every frame of the action's page is captured before and after each action and navigation, as `frame-snapshot` events the viewer renders: written from scratch to the viewer's format, in each document's engine world, apart from the page. A node unchanged since the frame's last capture is a reference to it; live state is the viewer's attributes (values, `checked`, `selected`, scroll offsets, open shadow roots, adopted sheets, open popovers and dialogs, canvas and iframe boxes, `currentSrc`, defined custom elements); the action's target, resolved by its locator, is marked in the capture after it; each iframe points at its frame's own capture. With no hooks in the page, every capture reads each stylesheet's `cssRules`: a `<style>`'s text, an adopted sheet's `template`, and a same-origin linked sheet as a resource override, by reference while unchanged; a cross-origin one renders from `trace.network`. Under the strict preset, the export writes a password input's value, and a field's filled with `Redacted` text, as `REDACTED`. The viewer draws canvases from screenshots (QUIRKS.md, Q192). A recording's captures in a document are one stream, so two recordings never refer into each other's, and a frame's capture that fails is left out and followed by one with no references.
- **Video files** (`Capability.Video`). Firefox writes a WebM file itself; Chromium uses an optional `VideoWriter` service. Provide `VideoWriter.layerFfmpeg({ path: "/absolute/path/to/ffmpeg" })` to the Chromium browser layer, with `ChildProcessSpawner` supplied to the writer. No executable is installed or searched for. Without a `path`, the file goes into the context's downloads directory and is removed with temporary downloads. WebKit supports video only with both a writer and explicit `video: { polled, directory }` on `WebKit.layer`, `layerConfig`, or `layerAttach`. Omitting either leaves video `Unsupported`. The interval is finite and positive, and the output directory must already exist and be writable, a relative one resolved against the program's working directory; settings are validated before launch/attach with `InvalidInput`. Files in that caller-owned directory remain after context closure, and downloads stay unsupported. An explicit `polled: "100 millis"` is a starting point, not a default or a responsiveness guarantee. The first PNG is captured immediately, with subsequent serial captures waiting the configured delay after completion and any writer backpressure. PNG polling adds page work and misses states between captures. Chromium without a writer, an attached Firefox, or, without a `path`, a Chromium/Firefox context without an allowed downloads directory is `Unsupported`. Without `fps`, Chromium and opted-in WebKit preserve each source frame's time relative to recording start, with no fixed-rate copies during idle periods. Times never decrease: a backward source time is held at its predecessor's time. Chromium anchors its first timestamp to local receipt time, so initial capture/transport latency is included; later stamped frames use browser timestamp differences capped at local receipt time, and unstamped frames use local receipt time without changing the anchor. The cap prevents forward clock jumps from extending the recording, but also shortens intervals when delivery latency decreases enough to reach it. Backward clock jumps can flatten frames until source time catches up. Each image lasts until the next timestamp; when the first capture is later than zero, the core supplies an extra copy at time zero to show that picture from recording start, without moving any capture timestamp. An already-zero or cached first picture needs no extra copy. The same rule applies to every writer on Chromium and polled WebKit. A final copy stamped at stop time preserves a still ending. `layerFfmpeg` passes timestamped Matroska images to ffmpeg and, without `fps`, writes variable-rate VP8 WebM with millisecond precision; with `fps` it first resamples them to that constant rate, dropping and repeating images, and ends the file at the stop time rounded up to a whole frame, at a fixed constrained quality (CRF 8, quantizer 0 to 50, a 4 Mbit/s average target that changing pages burst above); Strider fixes the output dimensions, `size` or its default, and passes them to the writer, which must scale each image to fit, centre it, and pad unused space with black. On Chromium, video and user screencasts share frames and acknowledgement backpressure: a consumer that stops reading must close its scope to release the stream. Scope closure or normal page/session end closes input and waits for a started writer to finish, for up to `Deadline.DefaultBudget` on the browser clock as read when the capability is acquired (30 seconds unless `Deadline.withDefaultBudget` sets it around `page.capability(Capability.Video)`). A recording that ends before its first image while its page is still open gets one before the writer starts: Chromium, whose screencast sends nothing until the page repaints, takes a screenshot of the viewport, and WebKit lets the capture in flight finish; that picture is stamped no later than the stop time, an exception to keeping each capture's time, so capture latency doesn't lengthen the file, which shows it from start to stop. Waiting for it takes at most the same budget, after which `file` fails with `BackendFailure`, as it does at once when the page or session ended before any image; a capture that fails keeps its error. Source failures retain their errors, and writer failure or finish timeout fails `file` with `BackendFailure`. A trace's `screencast: "native"` selects video when supported, which the first export stops and adds as a `video` event with its size read from the file; otherwise it selects native screencast frames.
- **HAR replay is a route,** `Route.fromHar` (Routes, above), because mocking the network is `route`'s job.
- **Requests' bodies** (QUIRKS.md, Q164). A recording reads the body each hop's request sent as the hop ends, whatever `content` says; a body collection for requests is declared for it, which BiDi needs before the request. An export writes `postData` only when `include` names `"requestBodies"`, since a body can hold a password, and writes `bodySize` always: -1 with `detail: "minimal"`, otherwise the body's bytes, 0 for a request that sent none. `postData` is text for a textual type that is valid UTF-8, with a form's `params`; otherwise base64 with `_encoding` when embedded, or a file beside the HAR when attached. Chromium keeps only a request's last body, so an earlier hop's that its event didn't carry, such as a file's redirected by a `307`, is left out (Q182); WebKit reports a file's part without its bytes (Q184).

## Testing

**Vitest first, ready for etest.** Everything a test needs is a Layer or a scoped Effect with a lifetime. Runner specifics sit behind one per-test service, `TestRun`. When `@effect/test` (etest) is ready, an etest adapter attaches the same Layers with `Test.provide`.

```ts
import { layer } from "@effect/vitest"
import { Config, Effect } from "effect"
import { Browser } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { VitestBrowser } from "@usestrider/vitest"

layer(VitestBrowser.layer(Chromium.layerConfig({ executablePath: Config.String("CHROMIUM_PATH") })))("checkout", (it) => {
  it.effect("adds to cart", (context) =>
    Effect.gen(function*() {
      const page = yield* Browser.newPage()      // a fresh context and page per test, closed after
      yield* page.goto("https://shop.example.com")
      // …
    }).pipe(VitestBrowser.withTest(context)))
})
```

```ts
// @usestrider/browser/test: runner-agnostic
interface TestRun {                                      // per test, from the runner adapter
  readonly info: TestInfo                                // project, file, id, attempt, repeat, worker, shard
  attach(artifact: TestArtifact): Effect<void>           // Vitest: recordArtifact
}
declare const TestRun: Context.Service<TestRun, TestRun>

// @usestrider/vitest
type TraceOptions = Trace.CaptureOptions & { readonly directory: string } & (
  | { readonly domSnapshots?: true; readonly network?: true }
  | { readonly domSnapshots: false; readonly network?: boolean }
)
declare const layer: <E, R>(backend: Layer<Browser.Browser, E, R>, options?: { readonly trace?: TraceOptions }) => Layer<Browser.Browser | TestRun.TestRun, E, R>   // shared backend, TestRun and optional failure traces
declare const traceFileName: (info: TestInfo) => string    // safe deterministic ZIP basename; project, file, id, attempt and repeat

declare const withTest: (context: Pick<TestContext, "task">) => <A, E, R>(effect: Effect<A, E, R>) => Effect<A, E, Exclude<R, TestRun.TestRun>>

// Browser: the fake browser, for event and lifecycle tests
declare const layerTest: (timeline: string) => Layer<Browser>   // the first page opened plays a marble timeline on Effect's clock
```

- **A test is a program.** A test gets its page from `Browser.newPage()`, the same accessor a script uses, so there is no test-only way to open one (principle 22).
- **Nothing changes because it's a test.** The layer launches exactly the backend you pass. Profile, focus, diagnostics, and tracing are whatever the test chose, as anywhere else: a suite that runs many pages at once says `Chromium.layer({ profile: LaunchProfile.concurrent })` and `Browser.newPage({ focus: "emulated" })`, and a test can call `Trace.record` and attach the export with `TestRun.attach` (under Vitest, `recordArtifact`), or opt into failure tracing once with `VitestBrowser.layer(backend, { trace: { directory } })`. The adapter defaults to screenshots `perAction`, DOM snapshots and network enabled, and screencast off; explicit overrides keep snapshots dependent on the network. `Trace.record` defaults stay unchanged.
- **Repeats.** `TestInfo.repeat` is the zero-based repetition, separate from the retry `attempt`; its constructor and decoder default a missing field to zero. The Vitest adapter snapshots `repeatCount` on every callback. Repeat zero keeps the original trace filename and four-field digest; later repeats add `repeat-N` and include the repeat in the digest, preventing overwrite or recovery cleanup from affecting an earlier repetition. Trace headers include the captured repeat.
- **Trace identity.** `Trace.record` snapshots the optional `TestRun.info` when recording starts. A named test adds its ID as the context header's `title` and `{ project, file, id, attempt, repeat }` as `striderTest`; exports never read the current test again. Without a named test the header stays unchanged. Names and paths are exported as written. `VitestBrowser.traceFileName(info)` uses a bounded ASCII prefix and a full SHA-256 digest of the identity fields, omitting repeat zero for filename compatibility, so slug collisions do not merge tests or retries. Capture `info` beside recording start; repeated exports of the same identity use the same basename, so separate runs or recordings need separate directories. Bind concurrent callbacks with `VitestBrowser.withTest(context)` so recording and filename capture use their own identity. Without binding, the adapter's global current-test lookup supports sequential tests only.
- **Lifetimes.** One browser per layer block, which is about one per file under Vitest's default isolation, and a fresh context and page per test. Deadlines run on the clock the browser runs on: a real browser's live clock even under `TestClock`, and for `Browser.layerTest`, whose timeline runs on Effect's clock, that clock, so a test adjusts it past a deadline to see one pass.
- **Automatic failure traces.** Configure `trace` on `VitestBrowser.layer` and bind every complete callback effect with `withTest(context)`. Recordings belong to callbacks, while backend memoization remains shared. Every ordinary `Browser.newContext` or `Browser.newPage` through that layer gets one context recording, including its pages and popups. Existing, default, and reclaimed contexts are outside automatic capture. Failed effects, defects, and interruption export and attach before the binding returns; successful callbacks retain no artifacts. A failing target scope stages its archive before cleanup, attaching only if the callback fails, or deleting it if the callback recovers. A successful target scope closed before a later callback failure exports its retained recording after cleanup; keep the binding inside the target-owning scope to export before cleanup. Paths are `directory/context-N/traceFileName(info)`; use separate directories for separate runs. Recording, export, attachment, and deletion failures warn without changing the original result. Hard termination and failures outside the binding cannot be captured.
- **Test identity.** Call `VitestBrowser.withTest(context)` in each callback and retry. It captures identity and attempt immediately and attaches through that task, including over a shared browser layer. The unbound layer preserves sequential usage through Vitest’s global current-test lookup; concurrent callbacks can select another test. Retained bound services keep their original attempt. Per-effect layer provision and binding work in either composition order; the adapter resolves the existing TestRun on every build while preserving backend memoization. Bound attachments must complete during the callback: Vitest does not guarantee that later artifacts reach reporters.
- **Parallelism.** Files run in parallel across Vitest workers, each with its own browser. Concurrent tests within a file are opt-in (`layer(…, { concurrent: true })`). One browser for a whole run waits for etest's run-wide shared layers.
- **The fake browser is `Browser.layerTest(timeline)`,** named like Effect's `layerTest` and `layerNoop` layers. Its marble timeline scripts model events on Effect's clock, so under `TestClock` it moves only as the test adjusts it: `-` is 10 ms, `commit` commits a document at `https://example.test/`, `load` makes it complete, `resp(name)` answers a request for `https://example.test/name`, `dialog(kind)` opens a prompt, `popup` a popup, and `crash` and `|` end the page. Its facts are folded by the same model as a real backend's. It has no DOM: locator actions and reads fail with `Unsupported`, so it tests what happens around events and lifetimes. It is `@stability experimental` until the model tests have exercised it.
- **Contexts don't isolate everything.** Launch flags, the downloads directory, browser-wide commands, extensions, OS focus, the clipboard, and the GPU are shared. The library always scopes commands to the context it owns.
- **No fixture magic.** Everything is a `Layer`, and dependencies are tracked in `R`.
- **`Expect` and etest's assertions.** Under etest, `Expect` will fail with `AssertionError`-shaped data and record into the attempt's `AssertionRecord`. It keeps its own retry loop, because it re-checks on change signals, which etest's interval-based `eventually` can't do.

## Errors as users see them

```ts
// Reason: shared reasons, each a Schema.Error class with a hint
class NotPermitted extends Schema.Error<NotPermitted>("@usestrider/browser/Reason/NotPermitted")({
  _tag: Schema.tag("NotPermitted"),
  required: Schema.Literals(["inspect", "control", "browserWide"]),
  hint: Schema.String                                    // "call `.control` on this page"
}) {}
// InvalidInput{input, expected}, Unsupported{capability, backend}, BackendFailure{kind, method, cause},
// EvaluationThrown{exception}, NotSerializable{path}

// Locator: the module's own reasons, then the module's error
class StrictViolation extends Schema.Error<StrictViolation>("@usestrider/browser/Locator/StrictViolation")({
  _tag: Schema.tag("StrictViolation"),
  count: Schema.Number,                                  // every match, beyond the ten candidates describe
  candidates: Schema.Array(Schema.Struct({ description: Schema.String, visible: Schema.Boolean })),
  suggestions: Schema.Array(Schema.String),              // e.g. getByRole('button', { name: 'Save' })
  hint: Schema.String
}) {}
class LocatorError extends Schema.TaggedError<LocatorError>(LocatorErrorTypeId)("LocatorError", {
  operation: Schema.String,                              // e.g. "click"
  locator: Schema.String,                                // the query, or its describe label
  reason: Schema.Union([StrictViolation, StaleRef, NotEditable, FileUnreadable, DropRefused, Reason.InvalidInput,
    Reason.EvaluationThrown, Reason.NotSerializable, Reason.NotPermitted, Reason.Unsupported, Reason.BackendFailure]),
  diagnostics: Diagnostics.Diagnostics
}) {
  readonly [LocatorErrorTypeId] = LocatorErrorTypeId
  override get message() { return `${this.operation} ${this.locator}: ${this.reason.message}` }   // the reason's message includes its hint
}
// PageError, UserContextError, DownloadError, DeclarationError, SubscriptionError, RouteError, ResponseError,
// CookieJarError, OriginStorageError, KeyboardError, MouseError, JSHandleError, BrowserWorkerError,
// FileChooserError, SnapshotError, PageClockError, CapabilityError, TraceError, HarError and BrowserError
// follow the same shape, each in its module, each with an is* guard

// Target and Deadline: the two that cross every module
class TargetGone extends Schema.TaggedError<TargetGone>(TargetGoneTypeId)("TargetGone", {
  target: Description, reason: CloseReason, diagnostics: Diagnostics.Diagnostics }) {}
// CloseReason = Schema.Union of Schema.Error classes in Target (BrowserClosed, PageClosed{by, reason?}, FrameDetached, ObligationEnded,
// DownloadEnded, HopEnded, Vanished (no cause seen), ...),
// each with a hint that its message includes, built as `new Target.PageClosed({ by: "command" })`;
// Effect.catchReason("TargetGone", "PageClosed", (closed) => ...) matches one
class Timeout extends Schema.TaggedError<Timeout>(TimeoutTypeId)("Timeout", {
  operation: Schema.String,
  phase: Schema.Literals(["resolving", "waitingForCondition", "dispatchedUnconfirmed", "postcondition", "waitingForEvent"]),
  budget: Schema.Duration,
  last: Schema.Option(Diagnostics.ObservedValue), history: Schema.Array(Diagnostics.ObservedValue),
  hint: Schema.Option(Schema.String),
  url: Schema.Option(Schema.String),   // the URL the operation was asked to load, as the preset shows it; the message names it; Option.none() when omitted, constructing or decoding
  diagnostics: Diagnostics.Diagnostics }) {}
// "Page.goto timed out while dispatchedUnconfirmed, navigating to \"https://shop.example.com/cart?session=REDACTED\""

// recovery reads naturally:
locator.click().pipe(
  Effect.catchReason("LocatorError", "StrictViolation", (violation) => Console.log(violation.suggestions)),
  Effect.catchTag("Timeout", (timeout) =>
    timeout.phase === "dispatchedUnconfirmed" ? recheckState : Effect.fail(timeout))
)
```

`Diagnostics.Diagnostics` is the shared envelope: `operationId`, `dispatch`, `progress`, `lastObserved`, and `cleanup`. It snapshots the evidence known when the error is built: successful write replies and explicit browser rejections are acknowledged; a missing reply stays uncertain. Cleanup owned by the operation and its steps summarizes known failure before pending work, before completed work, before no cleanup. Abandoned page or context creation reports pending cleanup without extending its deadline; future scope finalizers cannot change an earlier snapshot. It is rendered under the active preset (docs/design.md). Because every error is a Schema, the CLI and the agent toolkit encode failures as data, envelope and hint included.

Every operation that sends the browser a command can time out, a declaration's or a cookie read's as much as a click's. The command waits for its reply until the operation's deadline, not for `Protocol.CommandTimeout`, which governs only what's sent outside an operation, such as cleanup, and a Chromium page's init-script write, which runs to its end apart from the operation that asked for it, so the record of the page's scripts follows what Chromium did; the operation still fails with `Timeout` at its deadline. A read the browser never answers times out in the phase `resolving`, and a change it never confirmed in `dispatchedUnconfirmed`. A page or context whose creation finishes after the deadline is closed once it exists, and cleanup is never cut short by an operation's deadline.

A `Timeout` that leaves an operation is that operation's. One a step ran out with keeps the step's `phase`, `history`, and `hint`, which say where it stopped, and takes the operation's `operation`, `budget`, and diagnostics: `progress` lists its steps, each `ok`, `unsent`, `uncertain`, or `rejected`, and `dispatch` describes the latest step that sent when steps run sequentially. Overlapping calls and steps stay uncertain if any write lacks an acknowledgement, even after its wait ends or is interrupted; once all are acknowledged, any rejection makes the result rejected. A successful step cannot confirm a call known to have ended without a reply. Inside the operation's body, a step's `Timeout` is still the step's, so `Effect.catchTag("Timeout", …)` around a click catches the click's. A `Timeout` with nothing observed or sent to explain it, whose operation, or a step sharing its deadline, had a call the browser left unanswered at the deadline, takes that call's hint, such as "The browser didn't answer the call into the page before the deadline". A wait bounded by `Operation.bound` times out in the phase the record shows: `postcondition` after a step that sent succeeded, `dispatchedUnconfirmed` after `markSent`, `waitingForCondition` after `observe`, otherwise `resolving`.

## Call sites (acceptance scenarios)

These are the checks for this layer. If a scenario needs protocol knowledge or repeated ceremony, the model underneath is wrong. They are type-checked in `packages/browser/scenarios/acceptance.ts`, and their requirement channels are pinned in `packages/browser/typetest/acceptance.tst.ts`.

```ts
// 1. Log in once, reuse the session
const json = yield* Effect.scoped(Effect.gen(function*() {
  const page = yield* Browser.newPage()
  yield* page.goto("https://app.example.com/login")
  yield* page.getByLabel("Email").fill("me@example.com")
  yield* page.getByLabel("Password").fill(yield* Config.Redacted("PASSWORD"))
  yield* page.getByRole("button", { name: "Sign in" }).click()
  yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
  const state = yield* page.context.exportStorageState
  return yield* Schema.encodeEffect(StorageState.Json)(state)   // the persistence boundary: secrets written out
}))
const page = yield* Browser.newPage({ storageState: yield* Schema.decodeEffect(StorageState.Json)(json) })

// 2. Click, then wait for a named outcome
const namedOutcome = Effect.fn("namedOutcome")(function*(page: Page.Page) {
  const orders = yield* PageNavigation.next(page, { url: "https://app.example.com/orders" })   // subscribed before the click
  yield* page.getByRole("link", { name: "Orders" }).click()
  return yield* orders
})

// 3. Popup with a dialog inside it
const popups = yield* Popup.next(page)
yield* page.getByText("Connect account").click()
const popup = yield* popups              // a Page, owned by the scope that acquired `page`
yield* Dialog.handle(popup, Dialog.acceptAll)            // a dialog blocks its page, so the decision is registered first
yield* popup.getByRole("button", { name: "Allow" }).click()

// 4 + 9. Response body, decoded and filtered
const added = yield* NetworkResponse.next(page,
  { url: "https://app.example.com/api/cart", method: "POST", body: HttpIncomingMessage.schemaBodyJson(Cart) },
  (response) => Effect.succeed(response.body.items.length > 0))   // where: typed from the decoded body
yield* page.getByRole("button", { name: "Add to cart" }).click()
const response = yield* added            // CapturedResponse<Cart>

// 5. Download
const download = yield* Download.next(page)
yield* page.getByText("Export CSV").click()
const file = yield* download
yield* file.saveAs("./export.csv")

// 6. Concurrent pages, settings isolated by context
yield* Effect.forEach(urls, (url) => Effect.scoped(Effect.gen(function*() {
  const page = yield* Browser.newPage({ emulation: { locale: "de-DE" } })   // context + page released per URL
  yield* page.goto(url)
  return yield* page.title
})), { concurrency: 4 })

// 7. Attach, inspect one tab, control another, leave both open
const browser = yield* Browser.Browser                  // provided by Chromium.layerConnect(endpoint)
const [first, second] = yield* browser.pages
yield* Effect.scoped(Effect.gen(function*() {
  const reader = yield* first.inspect
  const text = yield* reader.getByRole("heading").readText
  const tab = yield* second.control
  const blocked = yield* tab.route("https://*.example.com/analytics/**", () => Route.abort())
  yield* tab.getByRole("button", { name: "Refresh" }).click()
  yield* Console.log(`blocked ${yield* blocked.hits} analytics calls`)
}))                                                     // route and access released; both tabs stay open
// On Firefox, a tab in the background renders about once a second, too seldom to act on: `yield* tab.activate` first (QUIRKS.md, Q71)

// 8. Log requests until the page closes
const requests = yield* NetworkRequest.stream(page, { resourceType: "fetch" })   // subscribed now, so nothing is missed
yield* requests.pipe(
  Stream.runForEach((request) => Console.log(request.method, request.url)),
  Effect.forkScoped)                                     // background; ends normally on close, fails on crash

// 10. Paused application time
yield* page.clock.install({ mode: "controlled", at: "2026-01-01T09:00:00Z" })
yield* page.goto("https://app.example.com/session")
yield* page.getByRole("button", { name: "Start" }).click()   // no page time passes
yield* page.clock.adjust("5 minutes")
yield* page.getByText("Session expired").pipe(Expect.toBeVisible)

// 11. Ordered setup scripts
const helper = yield* page.addInitScript(installTestHooks)
yield* page.addInitScript(useTestHooks, { after: [helper] })   // dependencies only on equal or broader scope

// 12. Operational failures stay typed and evidenced; deadlines are cross-cutting
yield* page.locator("button[").click().pipe(            // invalid selector: immediate, no waiting
  Effect.catchReason("LocatorError", "InvalidInput", (reason) => Console.log(reason.hint)))
yield* page.getByRole("button", { name: "Pay" }).click().pipe(Deadline.within("5 seconds"))

// 13. One action, several outcomes, collected later
const checkout = yield* Popup.next(page)
const order = yield* NetworkResponse.next(page, { url: "https://app.example.com/api/order" })
yield* page.getByRole("button", { name: "Pay" }).click()
const [tab, placed] = yield* Effect.all([checkout, order])   // each latched, even if it arrived during the click

// 14. Watch state while doing other work
const pdf = yield* Download.next(page).pipe(Deadline.within("2 minutes"))   // the wait's budget, set where it starts
yield* page.getByText("Export PDF").click()
const report = yield* pdf
yield* report.status.changes.pipe(Stream.runForEach(renderProgress), Effect.forkScoped)   // fork first: watching shows the present
yield* page.status.waitFor((status) => status._tag === "Open" && status.document.readiness === "complete")
yield* report.finished

// 15. What already happened: reads, not subscriptions
const errors = yield* UncaughtException.history(page)   // Subscription.History: entries, oldest first, and how many were dropped
const carts = yield* NetworkResponse.history(page, { url: "https://app.example.com/api/cart" })   // metadata only, never bodies

// 16. Structure, matched explicitly
yield* page.getByRole("navigation").pipe(Expect.toMatchAria(
  AriaPattern.node("navigation", "Main", AriaPattern.including(
    AriaPattern.node("link", "Orders", AriaPattern.unchecked)))))
yield* page.pipe(Expect.toMatchAria(   // a page's tree, matched at any depth
  AriaPattern.anywhere(AriaPattern.including(AriaPattern.node("heading", "Orders", AriaPattern.unchecked)))))

// 17. An operation of the program's own: one deadline, and a Timeout named for it that says how far it got
const checkout = Operation.fn("checkout")(function*(page: Page.Page, card: string) {
  yield* page.getByLabel("Card number").fill(card)
  yield* page.getByRole("button", { name: "Pay" }).click()
  return yield* Operation.bound(confirmation(page))   // past the deadline: Timeout{checkout, postcondition}, its steps ok
}, Deadline.within("20 seconds"))

// 18+. Input held across steps, frames, cookies, origin storage, emulation, workers, WebSocket frames,
//      reads and handles, tests and the fake browser are in packages/browser/scenarios/areas.ts, type-checked.
```

## Open questions

1. **How the Vitest adapter finds the current test.** @effect/vitest passes Vitest's test context to `it.effect` as an argument, not as a service, so `VitestBrowser.layer` can't read it from the environment. Recommendation: propose that @effect/vitest provide it as a service in every `it.effect`. Until then, tests pass it explicitly. Since answered: `VitestBrowser.withTest(context)` explicitly binds a callback’s task and snapshots its identity and attempt. The layer’s global lookup remains available for sequential tests, but cannot isolate concurrent callbacks.

Decided:
- **The fake browser is `Browser.layerTest(timeline)`,** public and `@stability experimental` (revision 5.25). It doesn't emulate a DOM: actions against fake pages fail with `Unsupported`. This replaces "internal first, a narrow `@usestrider/browser/testing` subpath later" (5.13).
- **No `BrowserTest` helpers.** A test opens its page with `Browser.newPage()` (5.25, reversing 5.18 and 5.21).
- **No Vitest reporter plugin.** The library stays runner-agnostic, and flakiness is classified from `test.retry` / `test.outcome` span attributes and `TestInfo`.
- **Testing ships for Vitest first, behind `TestRun`,** so that moving to etest is a new adapter, not a redesign (revision 5.18).
