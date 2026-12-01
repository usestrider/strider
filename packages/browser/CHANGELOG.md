# @usestrider/browser

## 0.15.0

### Breaking changes

- **A console message carries the `console` method the page called** (#425): `ConsoleMessage.Source`'s `Page` case has a required `method`, a `ConsoleMessage.Method` named as the Console Standard names it (`log`, `warn`, `dir`, `trace`, `group`, `groupEnd`, `count`, `timeLog`, `timeEnd`, and the rest). `level` keeps its five values and stays the one the browser reports. Code that builds a `Page` source must now give its `method`. Where a browser reports two methods alike, or sends no message, the new `console.method` capability is `partial` and says how: Chromium's `timeLog` reads as `log`, stock WebKit's `timeLog` reads as `timeEnd` and its `count` as `debug`, Firefox sends nothing for `groupEnd` or `clear`, and a missing timer or counter reads as `warn` on Chromium, as a missing counter does on stock WebKit.
- **A console message carries the browser's timestamp** (#413): `ConsoleMessage.timestamp` is when the browser logged the message, by its wall clock, as a `DateTime.Utc` to the millisecond, on Chromium, Firefox, and stock WebKit. `at`, Strider's monotonic instant of receipt, is unchanged. A message stock WebKit reports as a repeat of the one before it has the time it was logged again. The field is required, so code that constructs a `ConsoleMessage`, as a test fixture might, must give one, and a console history encoded before this release no longer decodes.
- **Console messages and uncaught exceptions say where they came from** (#457). `ConsoleMessage` gains `stackTrace`, the stack the message was written from as `ConsoleMessage.StackFrame`s (function name, URL, 1-based line and column, `0` where the browser doesn't know one, and script id), and `frame`, the id of the frame whose document wrote it, which compares with `Frame.id` and is `none` for a worker's message. `ConsoleMessage.SourceLocation` gains `scriptId`, and `UncaughtException` gains `stackTrace` and `location`, which for a script that doesn't parse is the script's URL and line. Frames of code run by `eval` that names no source URL have no URL. Firefox sends no script ids (`console.scriptIds`) and no location for a syntax error (`exceptions.location`). Stock WebKit names no frame for a console message, so `frame` is always `none` there. On Firefox, a frame's messages have no `frame` while it has a dedicated worker running, since Firefox sends the worker's messages as the frame's (`console.frame`). Constructing a `ConsoleMessage`, an `UncaughtException`, or a `SourceLocation` directly now needs the new fields.
- **A console message's `text` previews objects** (#420) as the browser's developer tools print them, on every backend: `console.log([1, 2, 3], {a: 1}, window)` reads `[1, 2, 3] {a: 1} Window`, where it read `Array(3) Object Window` on Chromium, `Array Object Window` on WebKit, and `Array(3) Object(1) window` on Firefox. Code that matched the old text, such as a filter on `Object`, needs the preview instead.
- **Every `PageNavigation` names its page** (#412) in a required `page`, the id of the page the navigation happened in; for a page's own navigation it is the same as `frame`. Code that builds or decodes `PageNavigation` values has to give it.
- **A response carries the server's address and its TLS details** (#423): `NetworkResponse` has `serverAddress`, the IP address and port of the server that answered, and `securityDetails`, an HTTPS response's TLS protocol, certificate subject, issuer, and validity, each an `Option`. `securityDetails` is `None` for plain HTTP. Chromium reports both with each response; WebKit reports the certificate without its issuer, and the address and TLS version only as the response ends; Firefox reports neither. HAR entries now write `serverIPAddress`, `_serverPort`, and `_securityDetails`, leaving out what the browser didn't report. Both fields are required: code that builds a `NetworkResponse` itself, or decodes one encoded before this release, supplies them, as `Option.none()` when they aren't known.
- **`BodyUnavailable` tells a failed load from an evicted body, and has a `released` case** (#462). A read of a body whose request failed now fails with `why: "failed"` rather than `"evicted"`, so code that matched `"evicted"` for that must match `"failed"`, and an exhaustive switch on `why` must handle the new `"released"`.
- **`Locator.StrictViolation` has a required `count`** (#422), the total number of matches, which its message states; `candidates` describes the first ten. Code that constructs a `StrictViolation` must pass `count`. Its `.filter({ visible: true })` suggestion now appears only when exactly one of all the matches is visible, not one of the ten described.
- **`Expect.withChecks` replaces `Expect.withCheckInterval`** (#440). It sets when `Expect.that` checks a subject that isn't a `Watchable` again, and when `toHaveJSProperty` reads its property again: `Expect.Checks.animationFrame(page)` after each of the page's animation frames, `Expect.Checks.mutation(page)` after each DOM mutation of the page and only then, or `Expect.Checks.interval(duration)`, every 100 ms unless set. Every strategy ends at the expectation's deadline, including on a page that renders no frames. Replace `Expect.withCheckInterval("250 millis")` with `Expect.withChecks(Expect.Checks.interval("250 millis"))`; nothing replaces reading or providing `Expect.CheckInterval`. An interval that isn't positive and finite now fails with `ExpectError` and `InvalidInput` when the expectation runs, where zero re-checked back to back and a negative interval counted as zero.
- **The accessible-text expectations fold case the same way in every locale** (#424): with `ignoreCase`, `toHaveAccessibleName`, `toHaveAccessibleDescription`, and `toHaveAccessibleErrorMessage` no longer use the browser's locale to fold case. In a locale with its own casing rules, such as Turkish, where `I` lowercases to `ı`, they can pass or fail differently than before.
- **`PageClock.WrongMode` is removed** (#452), with its place in `PageClockErrorReason`, since every clock operation now accepts every mode. Code that matches it, such as `Effect.catchReason("PageClockError", "WrongMode", …)`, no longer compiles and can drop that branch.
- **The launch layers can fail with the default context's errors** (#429): Chromium's, Firefox's, and WebKit's launch layers now fail with `BrowserError | UserContextError | Deadline.Timeout` instead of `BrowserError` alone, since setting up the default context can fail. Code that names their error type needs the wider one.
- **`BrowserError` has two new reasons, and attaching over HTTP honors the proxy variables** (#445). `Unsupported` and `BackendFailure` are for a `browser.close` that fails, so an exhaustive match on the reason needs cases for both. `Chromium.layerConnect` and `strider attach` now look up an HTTP endpoint's WebSocket through the proxy that `HTTP_PROXY` or `HTTPS_PROXY` names (or their lower-case forms), unless `NO_PROXY` lists the host; the WebSocket is still connected to directly. Where one is set, a local endpoint's `/json/version` is asked through the proxy too: add its host, such as `localhost` or `127.0.0.1`, to `NO_PROXY` to keep asking it directly.
- **`Route.fromHar` refuses a missing or outside `_file`** (#460): a plain HAR whose entries name a `_file` that is missing, or outside its directory, made a handler that replayed those entries without a body, and now fails as the handler is made. Keep each named file beside the HAR, or remove the `_file` names. Among entries matching method, URL, and body, it now picks the one sharing the most request headers with the request, the latest on a tie, so the entry chosen can differ.
- **PDFs wait for the page's fonts by default** (#458): `pdf` and `pdfStream` wait, under the deadline in force, until the page's fonts have loaded or failed (`document.fonts.ready`) before printing, so a page whose font never loads now fails with `Timeout` where it printed before. `waitForFonts: false` keeps the old timing, though the browser's print may still wait on its own: Firefox's waits for a font still loading.
- **Screenshots hide the text caret by default** (#466), so Chromium captures no longer differ by whether the caret was on; `caret: "initial"` shows it.
- **A recorded video's default size is the viewport's** (#426): a file is now the page's viewport in CSS pixels (on WebKit without an emulated viewport, its first picture's size), scaled down to fit 800 by 800, so a 1280 by 720 viewport gives 800 by 450. It was the first image's size in device pixels. `Capability` gains an options type parameter, `never` for every capability but `Video`.
- **A synthetic drag fails with `Unsupported` in a document without drag constructors** (#447): a `dragTo` with `html: "synthetic"`, or a `drop`, in a document without the native `DataTransfer` and `DragEvent` constructors fails before any event is sent, where it failed with `EvaluationThrown`.

### Performance

- **Firefox reuses a closed page's window** (#456): a page you create takes the window of a page that closed, in any context, rather than Firefox building a new window each time, so creating a page is faster, the commands sent to it don't wait behind a window being built, and closing a page is faster too. The page is still alone in its window and keeps rendering. The browser keeps at most two idle windows, so a headed Firefox can show up to two blank windows; they close with the browser, and as Strider disconnects from a browser it didn't launch.

### Added

- **Locators that search every frame** (#422): `page.anyFrame` and a frame locator's `anyFrame` search a document and every frame under it, at any depth, and act in the one frame where a locator's chain matches. A chain matching in more than one frame fails with `StrictViolation`, `count` and `all` included, with the number of matches across the frames and the first ten described. When none matches, it is a frame that isn't there yet: reads fail with `NoMatch`, `count` returns 0, and actions and expectations wait. `anyFrame.frame(iframe)` enters a frame the search found.
- **Locators inside locators** (#454): `locator(other)` on locators and frame locators runs another locator's query inside each match, so its `nth`, `first`, and `last` count within each one, and gives each element once, in document order; on a frame locator it runs in the iframe's document. `within(other)` is `other.locator(this)`, so `cell.nth(1).within(row)` is the second cell of every row, and `page` is the page a locator was built from, at the access it was built with. A locator from another page or frame passed to `locator` or `within` throws, and so does a snapshot's ref as the inner locator. `anyFrame.locator` now takes another locator too.
- **`normalize`** (#454) turns the one element a locator matches now, a snapshot's ref included, into an ordinary locator that finds it again after the page renders it anew, unless it falls back to a position. It uses the first that matches that element alone of `getByTestId`, `getByRole` with the accessible name, `getByLabel`, `getByPlaceholder`, `getByAltText`, `getByTitle`, and `getByText` (for text of up to 80 characters), each exact, then CSS from the element's id or `name`, then its tag and `nth`. An element in a frame gets each iframe's locator from the document that holds it. It never waits: no match fails with `NoMatch`, several with `StrictViolation`, and a ref the page no longer holds with `StaleRef`.
- **`Frame`, a handle on one frame of a page** (#417), from `page.frameById(id)` or `frameLocator.resolve`. It keeps to its frame through the frame's own navigations, reports `Attached` or `Detached` in its `status`, navigates the frame with `goto`, and evaluates in it with `evaluate`, `evaluateInMainWorld`, and `evaluateHandle`. Its operations fail with `Frame.FrameError`, and with `TargetGone` once the frame is removed. On stock WebKit, a child frame's `goto` can only wait for `"commit"`.
- **`Locator.drop`** (#447) drops files or data onto an element as a drop from outside the page arrives, on every backend: the page dispatches untrusted `dragenter` and `dragover` with one `DataTransfer` holding the files, then the data entries, and then `drop`. When no `dragover` handler accepts, the element gets `dragleave` and the call fails with the new reason `Locator.DropRefused`. `FileInput.bytes` and `FileInput.local` files are dropped for launched and attached browsers alike; `FileInput.remote` files and an empty payload fail with `InvalidInput` before any event is sent. `DropOptions.position` sets the point.
- **Click counts, steps, and the side buttons** (#468): `Locator.click` takes `clickCount`, for triple clicks; `Locator.click`, `Locator.dblclick`, and `Mouse.click` take `steps`, the moves from the pointer's position before the press; and `Mouse.Button` gains `"back"` and `"forward"`, which a page sees as `MouseEvent.button` 3 and 4. `dblclick` takes the new `Locator.DblclickOptions`, which has no `clickCount`. The new capability `input.sideButtons` says which backends can send the side buttons: on stock WebKit, whose Automation delivers them as the middle button, a click or hold with either fails with `Unsupported` before anything is sent.
- **Keys by their physical code** (#441): `keyboard.press`, `keyboard.hold`, and `locator.press` take a key's UI Events `code` beside key values and characters: the right-hand modifiers (`ShiftRight`, `ControlRight`, `AltRight`, and `MetaRight`), the numeric keypad (`Numpad0`–`Numpad9`, `NumpadAdd`, `NumpadSubtract`, `NumpadMultiply`, `NumpadDivide`, `NumpadDecimal`, and `NumpadEnter`), typed with Num Lock on, every code a keyboard layout types on (`KeyW` types what the context's layout puts there, `z` on `fr`), and the audio and media keys. Bare `Shift`, `Control`, `Alt`, and `Meta` stay the left-hand keys, and each key event reports its `location` on every backend. The media keys are sent on Chromium only (`input.mediaKeys`). On Firefox and WebKit, a code whose character, with Shift held or not, a US keyboard has elsewhere, and `NumpadEnter` on WebKit, are refused as `Unsupported` (`input.keyboardLayout`), and so is one side of a modifier while its other side is held (`input.modifierSides`). `keyboard.hold` now turns its key with a held Shift as `keyboard.press` does.
- **`selectOption` returns the values it selected** (#428): the chosen options that are still selected once `input` and `change` have run, with their values as they are then, in document order. Given several choices, a `<select>` without `multiple` selects only the matching option that comes last in the document; an event handler that selects another option leaves it out, which can leave the list empty. An empty list of choices gives `[]`, as does a `trial`.
- **Expectations for accessible descriptions and error messages** (#419): `Expect.toHaveAccessibleDescription` and `Expect.toHaveAccessibleErrorMessage` retry until the one match's accessible description or error message matches a string or regular expression, and take `ignoreCase` and `not`. The description reads the first of `aria-describedby`, `aria-description`, a table's caption or a button input's value when that isn't the name, a `summary`'s content when `aria-label` or `aria-labelledby` gave the name, and a `title` that isn't the name. The error message reads `aria-errormessage` while `aria-invalid` is anything but blank or `false`, or the field fails native validation.
- **`Expect.toHaveJSProperty`** (#415) expects a JavaScript property of a locator's one match, a name or a dotted path, to deeply equal a value, read in the page's own JavaScript world, so properties a page script set are seen. It compares Dates by time, regular expressions by source and flags, arrays, Maps, and Sets by their entries, and plain objects by their own keys, and retries until exactly one element matches and the value holds.
- **`Expect.toSatisfy`** (#436) waits until a function you pass returns `true` on a locator's one match. The function runs in the page, in Strider's isolated world, with the element first and then the arguments, and a promise it returns is awaited. It runs the page's locator handlers before each check, checks again each time the page signals a change, waits through no match or several, and fails at once if the function throws. On stock WebKit it fails as `Unsupported`, as `locator.evaluate` does.
- **`Expect.toContainClass`** (#459) retries until the one match's class list holds every class name in a string, in any order, or, given a list, until as many elements match as the list has entries, each holding its entry's class names. The names are split on ASCII whitespace, as the `class` attribute is.
- **Options for the text and checked expectations** (#424, #465): `Expect.toHaveText`, `toContainText`, `toHaveAttribute`, and `toHaveURL` take `ignoreCase`, which compares a string without case whatever the browser's locale and sets or clears a regular expression's `i` flag. `toHaveText` and `toContainText` take `useInnerText`, which compares each HTML element's rendered `innerText` instead of its text content, and `toContainText` takes a list, whose entries pass when they are contained in matches in the same order. `Expect.toBeChecked` takes `checked: false`, which waits for an unchecked element, and `indeterminate: true`, which waits for the mixed state; a failure reports a mixed element as `"indeterminate"`.
- **Context navigations and lifecycle events** (#412): `PageNavigation.next`, `stream`, and `history` take a context as well as a page, for the navigations of every page in it, including pages opened after the subscription. The new `PageLifecycle` module reports frames added and removed, documents reaching `domContentLoaded` and `load`, and pages closing, as events on a page or on every page of a context.
- **Console calls with their arguments** (#420): `ConsoleMessage.nextCall` and `ConsoleMessage.streamCalls` give each message with handles to the values the page passed the console (`ConsoleMessage.Call`). Since the handles run code in the page's own scripts, they take a `Page` or a `UserContext`. A page or context keeps console arguments only while it has a subscription to calls, and the handles belong to the subscription's scope. On Firefox an argument holds its value as serialized at the call; the new `console.arguments` capability says how each backend holds them.
- **Clearing the console and exception logs** (#469): `ConsoleMessage.clearHistory` and `UncaughtException.clearHistory` empty a page's or a context's log and reset its `dropped` count, leaving subscriptions and trace recordings as they are, and both modules' `history` takes `sinceNavigation`, which reads only what came after the page's main frame last loaded a new document.
- **The end of each request** (#414): `NetworkRequestEnd` gives the events for a request's end on a page or a context, through `next`, `stream`, and `history`, each a `NetworkRequest.Finished`, whatever the HTTP status, or a `NetworkRequest.Failed` with the browser's error text. `NetworkRequest.end` retains one observed request in a scope and waits for its end.
- **Streamed response bodies** (#462): `NetworkResponse.next` and `NetworkResponse.stream` take `body: "stream"`, delivering the response when its headers arrive as a `StreamedResponse` whose `body` is a `Stream` of byte chunks, readable while the subscription's scope is open. Chromium gives each chunk as it arrives, except on a page whose bodies a decoded subscription or a recording also keeps, where it gives the whole body as one chunk once it has loaded, as Firefox and WebKit always do; the new `network.bodyChunks` capability says which.
- **Routes that run a set number of times** (#437): `Route.Options.times`, for `Page.route` and `UserContext.route`, runs a route's handler for its first n requests, whatever it decides for them, then removes the route, so the routes registered before it handle the rest. A `times` that isn't a positive integer fails `route` with `RouteError`, reason `InvalidInput`.
- **`Route.fallthroughWith(change)`** (#443) passes a request, changed as `continueWith`'s change does, to the next matching route. The routes below see the changed URL, method, headers, and body, and are matched against the changed URL; `Route.fromHar` matches the changed request.
- **Regular expressions and `URLPattern`s as URL filters** (#450): `page.route`, `context.route`, and `Har.record`'s `url` accept a `RegExp` or a `URLPattern` object as well as a pattern string, as the new `Url.Filter` type. A `RegExp` is tested against the whole URL with its `g` and `y` flags dropped, and neither is joined to a `baseURL`. The browser can't read either, so a route given one pauses every request while it is registered.
- **HAR bodies as separate files** (#460): with `content: "attach"`, `Har.Options.resourcesDir` has `exportHar` write a plain HAR and each body as a file in that directory, named by `_file` relative to the HAR's directory, instead of one zip, and a WebSocket's frames as a `.jsonl` file, one message a line. `Route.fromHar` reads a plain HAR's `_file` bodies relative to its directory.
- **A base URL for a context** (#442): `UserContext.Options.baseURL`, in `Browser.newContext`, `Browser.newPage`, and a launch's `defaultContext`, is what `Page.goto` and `Frame.goto` resolve a relative URL against, as a link would. A URL pattern given to `route`, `routeWebSocket`, a HAR recording's `url`, or an event filter resolves against it unless it starts with `*` or a scheme. A base that isn't an absolute URL fails with `InvalidInput`, and without one, a relative `goto`'s `InvalidInput` hints that a `baseURL` would resolve it.
- **`UserContext.deny`** (#438) denies the permissions it names while its registration lives, for one origin or every origin, with the same limits as `grant`. For each permission and origin, the latest grant or denial in force that covers it wins, and removing a denial restores what the others say, or `prompt`.
- **Removing cookies by filter** (#444): in `CookieJar.remove`, `name` is optional and, like `domain` and `path`, takes a regular expression as well as a string, and `partitionKey` removes only the cookies in that partition. A filter with no field removes every cookie. A `partitionKey` fails as `Unsupported` on Firefox and WebKit, which don't say which partition a cookie is in.
- **`goto` with a referrer** (#453): `Page.GotoOptions` takes `referer`, an absolute URL the navigation's request sends as `Referer`, which the new document reads as `document.referrer`, and `referrerPolicy`, in the `Referrer-Policy` header's spellings. While the page's extra headers set `Referer`, `goto` with either option fails with `InvalidInput` before anything is sent. Both are supported on Chromium, and fail with `Unsupported` over WebDriver BiDi and on stock WebKit (`navigation.referrer`, `navigation.referrerPolicy`).
- **Options for a launched browser's default context** (#429, #446): `Browser.LaunchOptions.defaultContext` takes the options `newContext` takes, such as `httpCredentials`, `bypassCSP`, `downloads`, `acceptInsecureCerts`, and `proxy`, which apply to the startup page and every page opened in the default context for as long as the layer lasts. A `proxy` becomes the browser's own: Chromium's `--proxy-server` and `--proxy-bypass-list`, the Firefox session's proxy, and stock WebKit's first process's environment, and a context created later without a proxy connects directly. `clientCertificates`, `requestTiming`, `requestSizes`, and `storageStateTracking` are refused before the browser starts.
- **A launched browser's environment and temporary directory** (#461): `Browser.LaunchOptions.env` is the launched browser's whole environment, in place of the launching process's, on Chromium, Firefox, and stock WebKit; off Windows, unless `coreDumps` is true, the browser also gets the variables `/bin/sh` sets for itself, such as `PWD` and `SHLVL`. `temporaryDirectory` is the absolute path the temporary profile is made in, still deleted after the browser exits; a relative path, or one given with `userDataDir`, fails with `InvalidInput` before the browser starts.
- **`browser.closed`, `browser.isConnected`, and `browser.close`** (#445): `closed` waits as long as the connection to the browser lives and then says why it ended (`BrowserClosed` or `ConnectionLost`), and `close` ends the browser itself for every client, whether the layer launched it or connected to it. Closing an attached browser's layer still only disconnects. Stock WebKit has no command that ends the browser, so there `close` fails with `Unsupported`.
- **`Popup.opener`** (#418), the page that opened a popup: `Option.none()` for a page no page opened and once its opener closed, the opener still after it crashed, and `Unsupported` on WebKit, which names no opener. Pages an attached browser already had name their opener too.
- **`Page.collectGarbage`** (#455) runs a full garbage collection in every frame of a page, so a test can check that something the page dropped is no longer reachable. On Firefox it calls `TestUtils.gc()`, which Firefox exposes only with the pref `dom.testing.testutils.enabled`: every Firefox Strider launches now sets it, so pages there can see a `TestUtils` global, and the call fails with `Unsupported` where a frame of the page has none.
- **Screenshot masks, animations, styles, and WebP** (#427, #448, #449, #466): `mask` hides every element each locator matches behind a box of `maskColor` (`#FF00FF` by default), removed after the capture however it ends. `animations: "disabled"` finishes the page's finite CSS animations, CSS transitions, and Web Animations, firing their end events, and cancels the infinite ones for the capture. `style` applies CSS to every frame and open shadow root for the length of the capture, `beyondViewport: false` cuts a clip or an element capture to the part the viewport shows, and a clip's `scale` multiplies the image's pixels on Chromium. `format: "webp"`, with a `quality` from 0 to 100, captures WebP on Chromium and Firefox; stock WebKit refuses it as `Unsupported`. `mask`, `maskColor`, and `animations` take control access (`Page.ControlScreenshotOptions`).
- **Tagged PDFs, outlines, and streamed PDFs** (#458): `Page.PdfOptions` takes `tagged: true`, which prints an accessible PDF with its structure tags, and `outline: true`, which adds an outline of the document's headings and needs `tagged`; both are `Unsupported` on Firefox (`pdf.tagged`, `pdf.outline`). `page.pdfStream` returns the PDF as a stream of bytes, read as it is pulled on Chromium and in one chunk on Firefox.
- **Video size, frame rate, and file** (#426): `page.capability(Capability.Video, { size, fps, path, overwrite })` sets the file's width and height, its frame rate (constant on Chromium and WebKit, a ceiling on Firefox), and its path, so recording no longer needs the context's downloads directory. With `overwrite: false`, an existing file fails acquisition. Invalid options fail with `CapabilityError` and `InvalidInput`.
- **Recording overlays** (#416): `Capability.Overlay` draws in the page on every backend. `overlay.add` shows HTML over the page until its scope closes or a `duration` passes, `overlay.chapter` shows a title card, `overlay.hide` and `overlay.show` hide and show every overlay, and `overlay.actions` annotates each locator action that sends input with its title, a cursor, and optional point and highlight marks. Overlays stay across main-frame navigations, appear in screenshots, and are never matched by locators, included in snapshots, or hit by actions.
- **Pausing and moving any page clock** (#452): `clock.pauseAt(at)` stops any page clock at a time no earlier than its own and makes it controlled, firing the timers due on the way once, and `resume` runs it again. `adjust` now moves `fixed` and `offset` clocks too, and `setTime` moves an `offset` clock, firing its due timers once on a jump forward. The clock script runs every timer and animation frame itself in every mode, so on fixed and offset clocks `setTimeout`, `setInterval`, and `requestAnimationFrame` return the clock's own ids.
- **`ReadonlyLocator.description`** (#463), the label `describe` gave a locator, or `None` when it has none.

### Fixed

- **A context's routes, network conditions, extra headers, user agent, and body collection reach its service and shared workers on Chromium** (#435), which they missed before: a route now sees a worker's `fetch` and its script imports, and a worker's POST body reads through a body decoder. A new service worker's own script load is still not reported. The new `network.serviceWorkers` capability says so: `partial` on Chromium, and `unsupported` on Firefox and stock WebKit, which don't attach service or shared workers.
- **A header that `Route.continueWith` changes carries to each later hop of the request's redirects** (#467) on Chromium and Firefox, where only the first hop had it. Headers the route left alone follow the browser's redirect rules, and a route matching a later hop sees the change and changes on top of it. While a request carries a change, its page pauses every request until it finishes or fails. Stock WebKit pauses only a redirect's first hop, so there the change still reaches only that hop.
- **Moving the pointer out of a cross-site frame fires its leave events** (#432): with a locator's `hover` or `page.mouse`, moving between a page and a cross-site frame, or between two cross-site frames, now fires `mouseout` and `mouseleave` in the frame it leaves and clears that frame's `:hover`, on Chromium and Firefox. On Chromium the page still sees no leave as the pointer enters a cross-site frame, which the new `input.frameBoundaries` capability records (`partial`).
- **An action in a frame named by position checks it still holds its frame** (#422): with `page.frame(page.locator("iframe").nth(1))`, the action checks that the iframe still holds the frame it entered when it reads the frame's position and coverage, and checks again in the frame its locator now leads to if not, as when a sibling before it was removed.
- **A `goto` no longer fails with the failure of a navigation it replaced** (#433). When the browser announced another URL's navigation while a `goto`, `reload`, or history step was in flight, as Firefox does for a popup's first page, that navigation took the command's place, and its failure on being replaced failed the command with `NavigationFailed` although the requested page loaded.
- **On Chromium, a navigation that moves a frame between processes no longer fails with `Rejected`** (#417), such as an out-of-process frame navigated back to its parent's site.
- **On Firefox, a `Route.continueWith` that changes only a request's headers keeps its body** (#443): the request keeps its `Content-Length`, so the server receives the body.
- **A `next` wait whose event came just before its page or context ended gets the event** (#412), such as `ConsoleMessage.next` or `Dialog.next` with the page closing right after, instead of failing with `TargetGone`.
- **The `Timeout` hint of `drop`, `setInputFiles` with files made in the page, and a synthetic `dragTo` says what the action may have done** (#464), such as "the drop's events may have been sent", where it could be the generic one about sent input.
- **Cleanup that runs after an operation waits under the protocol client's timeout** (#458), such as releasing what the browser holds after the operation ended, rather than the deadline of the adapter call it started from.

## 0.14.1

### Added

- **`page.addStyleTag` and `frameLocator.addStyleTag`** (#410) add a stylesheet to the current document of a page or an iframe, from CSS source, a URL, or a file (`StyleTag.Source`), and return a scoped handle to its element once it has loaded. A stylesheet the page's Content Security Policy refuses fails with `RefusedByPolicy`, and a URL that doesn't load fails with `ResourceFailed`.
- **`browser.contexts`** (#409), the browser's contexts, kept up to date as they open and close: the default context first, then the others in the order they were added. A context this connection created is the `UserContext` that `newContext` returned; any other is an observed context with `control`. Connecting to a running Chromium or Firefox lists the contexts it already has, empty ones too.
- **Handles for properties, locators, the main world, and workers** (#408): `JSHandle.properties` gives each of a value's own enumerable properties as a handle; `Locator.evaluateHandle` returns the one match's evaluation as a handle; `Page.evaluateHandleInMainWorld` gives a handle in the page's own world, on WebKit too; and `BrowserWorker.evaluateHandle` gives one in a worker's realm, where the browser can evaluate in workers. A worker's evaluations now take handles from its realm as arguments, and a handle's string previews its value: a primitive's value, a node's tag, or an object's kind.

### Fixed

- **`addScriptTag` reports a refused script URL with a fragment, a username, or a password as `RefusedByPolicy`** (#410), where it failed with `ResourceFailed`: the browser's violation names the URL without them, and the call now compares it the same way.
- **A `newContext` that fails on Chromium after the browser made its context no longer leaves that context open** (#409), a timed-out one included. Strider removes it within five seconds; if the browser refuses the removal, `browser.contexts` lists it as an observed context.

## 0.14.0

### Breaking changes

- **A `ConsoleMessage` says whether the page or the browser wrote it** (#398), in a required `source`: `{ _tag: "Page" }` for the page's own `console` calls, or `{ _tag: "Browser", category }` for what the browser writes itself, with `category` one of `network`, `security`, `deprecation`, `intervention`, `violation`, `rendering`, `storage`, or `other`. A program can check that a page caused no Content Security Policy violations without matching on the message's text. The new `console.source` capability says how far each browser tells them apart: fully on Chromium, partly on stock WebKit, and not on Firefox, where every console message is `Page`. Code that constructs a `ConsoleMessage` must give a `source`, and a console history encoded by an earlier release must be recorded again.
- **Snapshots carry a node's level and mixed states** (#394). A heading, list item, row, or tree item has a `level`, rendered `[level=2]`, and `Snapshot.State` gains `"checked=mixed"` and `"pressed=mixed"`: an indeterminate checkbox, or `aria-checked="mixed"`, has `checked=mixed` in place of `checked`. Handle the two new states wherever you switch over every state, and update any snapshot text you compare against.

### Added

- **`page.addScriptTag` and `frameLocator.addScriptTag`** (#397) add a `<script>` to the current document of a page or an iframe, from a URL, inline source, or a file, with a `type` and an `id`, and return a handle to the element. The page's Content Security Policy applies: a refused script fails with the new reason `RefusedByPolicy`, naming the directive, and a URL that doesn't load fails with `ResourceFailed`. On stock WebKit, whose refusal message doesn't name the script, a call whose script is allowed but causes another inline script to be refused ends with `Timeout`.
- **`exposeBinding` on pages and contexts** (#402): a host function that page scripts call as `window[name](...)`. Its Effect handler receives the calling page and frame, with schemas for the arguments and the result, and values cross by value as `evaluateInMainWorld`'s do. A context binding reaches every frame of its pages and popups before their own scripts, both kinds reach documents already open, and removing one rejects the calls still waiting. A context that exposes no binding gets nothing installed.
- **`Expect.toMatchAria` takes a page and `{ not: true }`** (#394). A page is matched from its `document` node, and `not` waits until the subject doesn't match. `AriaPattern.anywhere(children)` matches a node at any depth beneath the subject, and `AriaPattern.node` takes a node's `level` and its `checked`, `pressed`, `expanded`, `selected`, `disabled`, `invalid`, and `focused` states.
- **Locators accept XPath** (#393): `locator(Locator.xpath("//li[@id='three']"))`. Chained, a leading `/` searches inside each match, as `//li` reads `.//li`. A string is still CSS, and a malformed expression fails with `InvalidInput` at once.
- **`getByTestId` takes a RegExp** (#389), such as `page.getByTestId(/^row-/)`, tested against the attribute as written, and **`UserContext.Options.testIdAttribute`** (#395) chooses the attribute it matches for a context, such as `data-qa`.
- **`UserContext.Options.bypassCSP`** (#388) lets a context's pages run what their Content Security Policy forbids, on Chromium. Firefox and stock WebKit refuse it with `Unsupported`.
- **`UserContext.Options.clientCertificates`** (#396) presents TLS client certificates per origin, through a loopback proxy only that context uses, on Chromium and launched Firefox. Chromium now takes `acceptInsecureCerts` per context instead of refusing it.
- **SOCKS proxies and proxies reached over TLS** (#392). A context's `proxy` takes `socks5://` on Chromium, Firefox, and launched stock WebKit, `socks4://` on Firefox and launched WebKit, and `https://` on Chromium, with the proxy resolving names; a leading-dot bypass entry, `.example.com`, matches that domain's subdomains. Each browser refuses what it can't do, under a named capability.

### Fixed

- **`page.mouse`, touch, and wheel input at a point inside a cross-site frame reach the frame's content** (#381): on Chromium even before the frame has drawn, where it reached the page's `iframe` element, and on Firefox at all, where it never did. While a button is held, the release goes to the frame that got the press. Finding the frame costs commands only on a page holding such a frame.
- **An HTML drag on Chromium enters and drops its target** (#385), as `dragTo` with its default steps and a hover with the button held make, where it delivered only `dragstart`. Escape cancels a drag, and a drag from an element in a cross-site frame onto its parent starts and drops.
- **Releasing a viewport on a Chromium page that stays open no longer waits 30 seconds** (#384) for a size the page never reports, at a fractional device scale or with a scrollbar. Where the headless shell measures too late, the release warns that it couldn't verify the restore instead of waiting.

## 0.13.0

### Breaking changes

- **Accessible names follow accname's traversal rules** (#379), as Chromium, Firefox, and Playwright compute them. A hidden descendant of a label or an `aria-labelledby` target counts only when that element is itself hidden, and with `includeHidden` everywhere. Only the whole name is trimmed, so a whitespace-only child keeps its space, and children that aren't `display: inline`, and `<br>`, are separated by spaces. Soft hyphens and zero-width spaces are dropped and non-breaking spaces kept; name matching treats a non-breaking space as a space, with `exact` too. Name from content skips descendants whose role doesn't allow it, an embedded combobox or listbox contributes its selected options and a range control its value, CSS `content` is parsed (alternative text after `/`, `attr()`), an element that lists itself in `aria-labelledby` gives its own label there, and `title` no longer names a `none` or `presentation` element. Snapshot text includes `::before` and `::after` content. Update an exact `name`, a `toHaveAccessibleName` expectation, or a saved snapshot that relied on an old name to the name the browser reports.
- **A controlled page clock follows Playwright's timeline rules** (#372). `adjust` and a forward `setTime` let the page's queued tasks run after each timer they fire, waiting while the page keeps posting messages, up to the operation's deadline, so a timer set at the end of a chain of the page's own messages fires within the same call; a timer set then with no delay waits 1 ms. A timer that throws is still reported to the page and the other timers still run, but the operation now fails with `PageClockError` whose reason is the new `EvaluationThrown`. `adjust` rounds a fractional duration up to a whole millisecond and rejects negative durations and ones that aren't finite with `InvalidInput`. `performance.now()` counts from 0 where the clock reaches a document, `performance.timeOrigin` is the clock's time then, and both carry on after `resume`. Each fired timer now costs real time, so a long `adjust` over a frequent interval can outlast its deadline: move far with `setTime` instead.
- **Slotted content inherits `aria-hidden` and `aria-disabled` from the shadow elements it's slotted into** (#369), as the accessibility tree does. Role queries leave out slotted content under an `aria-hidden` shadow element, and an action on slotted content under an `aria-disabled` one waits for it to be enabled. Pass `includeHidden: true` to `getByRole` to find it, or `checks: { enabled: false }` to act on it.

### Added

- **`hitTest.shadowHostBoxes`** (#369), a capability that says whether the pointer check sees a shadow host's own boxes, such as a `::before`, drawn over its shadow content. It's `partial` on Firefox: a trial click on content under such a cover counts as ready there, while a real click is still stopped.

### Fixed

- **Pointer actions reach an element in a shadow root over content slotted into it** (#369), such as a link that wraps a `<slot>`, instead of failing as covered.
- **A click, hover, or other pointer action on a `pointer-events: none` element inside a button or link goes through that button or link** (#373), as the browser hands it the click, instead of timing out with `NoPointerEvents`. A form field or editable element must still receive the pointer itself.
- **An operation returns only after the events the browser sent before its reply are handled** (#360), so a history read right after it, such as `ConsoleMessage.history` after an evaluation that logged, holds what the browser reported. On Chromium, a script-routed WebSocket's calls that arrive while a frame or page is still being set up are answered.
- **A `goto` to a URL whose scheme the browser can't load fails at once** with `NavigationFailed` on Chromium and Firefox (#386), such as `nosuchscheme:x` or `localhost:3000/x`, instead of timing out on Chromium and failing as `Unsupported` on Firefox. On Chromium, a navigation the page starts to one, or one stopped before its response, ends at once too.
- **A second same-document `page.back()` or `page.forward()` in one document no longer times out on Firefox** (#383).
- **The first `goto` on a Chromium page Strider didn't open no longer times out** (#376), such as a persistent profile's first tab or a tab open in a browser attached with `Chromium.layerConnect`; routes, HAR recording, and a `beforeunload` close work on it as soon as it's listed.
- **Routes bypass the HTTP cache on Chromium and Firefox** (#378) while they're in force, so a request a route continues reaches the server instead of the cache. On Firefox, a dedicated worker's requests still use the cache.
- **A popup that opens with no URL in a Chromium context with a script `routeWebSocket` gets the context's routes, headers, and overrides on its first navigation** (#374).
- **Closing a Chromium context while a download is finishing no longer fails** removing its downloads directory with `ENOTEMPTY` (#377).
- **A removed cross-site iframe leaves `page.frames` on Firefox** (#371), even when Firefox 158 loses its `contextDestroyed`.
- **Init scripts and clock calls keep working after a script write times out** on Chromium and Firefox (#380), where the page's next declaration failed with "Script not found".

## 0.12.0

### Breaking changes

- **`fill` and `insertText` send no key events on Firefox and stock WebKit** (#366). Text goes into the focused element, in whichever frame has focus, through the page's editing command, as Chromium's `Input.insertText` does: the page gets one cancelable `beforeinput` with the whole text, then `input`, and a canceled `beforeinput` inserts nothing. On Firefox, whose editing command fires no `beforeinput`, Strider dispatches that event itself, untrusted, and `input.insertText` is `partial` there. On stock WebKit a newline goes into a textarea as a line break instead of pressing Enter. Code that needs key events should type with `pressSequentially` or `keyboard.press`.
- **Role queries, accessible names, and snapshots leave out inert elements** (#355): an element under `inert`, and, while a `showModal()` dialog is open, everything outside the topmost one. Readiness follows the same rule, so a modal dialog opened inside an inert subtree escapes it, and only the topmost open modal blocks the rest. A role locator that matched a button behind an open modal now matches nothing; pass `includeHidden: true` to match it on purpose.
- **An element inside a disabled control is disabled** (#359). `isEnabled`, `toBeEnabled`, `toBeDisabled`, and the enabled check actions run read the nearest enclosing button, or element with the role `button`, `checkbox`, or `radio`, through shadow roots and slots. A click on a span inside `<button disabled>` used to report success with nothing clicked; it now waits for the button to be enabled.
- **A chained `getByText` matches the locator's own element** (#362), as Playwright's does: `page.locator(".badge").getByText("Resolved")` finds the badge. A `filter` whose `has` or `hasNot` is built on `getByText` counts the element being tested. Search only inside with `locator.locator("*").getByText(…)`.
- **`strider page new`, `goto`, the MCP tools, and `BrowserToolkit` wait for the parsed document** (#367), `domContentLoaded`, instead of returning at commit; `--wait-until` (`waitUntil` on the tools) chooses another point, and `export test` writes it. `find` reads the page on every call, so an early empty read no longer sticks. `Page.goto` still returns at commit.
- **The `strider` digest reports each dialog in one line naming what decided it** (#368): a registration by its handle, another handler, or the context's policy. A handler's decision wasn't reported before, and a policy's was reported twice.

### Fixed

- **Chromium and stock WebKit report the browser's own console messages** (#358), such as a Content Security Policy violation, a request blocked by CORS, or a failed load, as `ConsoleMessage`s. Firefox sends them as script errors, so they arrive there as `UncaughtException`s, as its `console` capability says.
- **`display: contents` elements are found by role** (#364), names that come through a `<slot>` are no longer empty, and such an element's text counts as visible.
- **Firefox keeps a profile's cookies and localStorage** (#353): closing a launched Firefox asks it to close and waits up to five seconds for it to exit, as Chromium's does, so a `userDataDir` you own keeps what was written just before the close.
- **Closing a Chromium context made with `emulation` no longer waits 30 seconds** to restore a viewport its removal discards (#354), and **releasing a viewport while a popup is open no longer waits for a size the popup never had** (#365).
- **Headless Chromium and Firefox report a fine pointer with hover** (#357), so pages show their desktop layout under Strider's default launch.
- **Overlapping `page.clock` calls and init scripts declared at once on Chromium** no longer fail with "Script not found" or leave a replaced script running (#356).
- **A click with `receivesPointer` off lands on whatever covers the element** (#351), instead of being stopped by its own guard and retried until it timed out.
- **A video writer gets `Deadline.DefaultBudget` to finish** after the recording ends (#361), 30 seconds unless set, instead of a fixed five, so a recording no longer fails while the encoder catches up.
- **A `Timeout` with nothing observed names the call the browser left unanswered** (#363): "The browser didn't answer the call into the page before the deadline".

## 0.11.0

### Breaking changes

- **A context or page still held when its browser closes ends with `BrowserClosed`** (#349). Its `closed` resolves instead of waiting forever, and pages and contexts the browser reports gone as it shuts down end with `BrowserClosed` rather than `PageClosed` or `ConnectionLost`. An evaluation pending when its page closes fails with `TargetGone` whose reason is the page's, such as `PageClosed` with `by: "command"`, instead of `RealmDestroyed`; a realm whose document went still ends with `RealmDestroyed`. Code that matched `PageClosed` or `ConnectionLost` to notice its browser closing should match `BrowserClosed`, and code that matched `RealmDestroyed` for a call cut short by its page closing should match `PageClosed` as well.
- **`data:` and `blob:` URLs are no requests** (#333). A navigation to one, and a reload of it, commits with `response` `None` on every backend, as documented, instead of a status 200 response. They're no longer reported as requests, and routes no longer see them: such a load can't be intercepted or fulfilled, so check the page's content instead.
- **Pointer input into a cross-site frame goes to that frame on Chromium** (#336). A click, hover, wheel, or tap aimed into an out-of-process frame is sent on the frame's own session, which reaches the frame even before it has been drawn, so a click just after the frame loads no longer lands on the parent's `iframe` element, and an action into a frame that paints nothing no longer times out. With `checks: { receivesPointer: false }`, a click into a cross-site frame now reaches its element even where an element of the parent covers it; keep the default checks to have that refused.
- **Stock WebKit refuses `javaScript: "disabled"`** (#337), with `Unsupported` under the new capability `emulation.javaScript.disabled`: with scripts off, stock WebKit gives a page no script context, so Strider can't read or act on it. Until now the setting was never sent to a page, so its scripts ran anyway. `javaScript: "enabled"` is still accepted, under `emulation.javaScript`, and is now applied to each page as it is set up, including after a process swap. Check `emulation.javaScript.disabled` before disabling scripts.
- **HAR exports follow HAR 1.2 in more of their fields, and `BodyLimit` counts only the body** (#334). `creator.version` is the version that wrote the log, where it was always `0.1.0`. A response's `bodySize` is its body as transferred and `_transferSize` the whole response, each -1 where the browser doesn't count it (Chromium has no body count), and responses from a cache, a service worker, or a route have no counts of their own. A request with no body has a `bodySize` of 0, a `mimeType` keeps its parameters, a body that isn't valid UTF-8 is written as base64, `Max-Age` gives a cookie's `expires`, and a nameless cookie is listed, and redacted. `BodyLimit` no longer counts a response's headers: on Chromium it compares the body as read, decoded, so a compressed response whose decoded body is over the limit now fails with `BodyUnavailable`. Compare a HAR's `mimeType` by the part before its `;`, and read a response's whole transfer from `_transferSize`.

### Fixed

- **Exact URL patterns match the URL as the browser writes it** (#348), in routes, WebSocket routes, event filters, and HAR replay: `page.route("http://example.com")` and `routeWebSocket("ws://localhost:8080")` never matched, since the browser reports them with a trailing `/`, and neither did an uppercase host, a default port, or an unescaped character.
- **Methods evaluate** (#332): a method shorthand, async method, generator, getter, or setter passed to any call that runs a function in the page, where its source failed with `SyntaxError`. A thrown value that isn't an object, such as `throw "qwerty"` or `Promise.reject(7)`, gives `EvaluationThrown` an `Error` whose message is the value.
- **Chromium sends a context's `httpCredentials` to a challenge that comes before the request's network events** (#335), as it can for a page's or a dedicated worker's fetch, which got the server's 401.
- **`page.setContent` settles in a Chromium context with JavaScript disabled** (#337), waiting on what the browser reports of the replaced document instead of a listener in the page.
- **Forms whose controls are named for DOM members** (#338), such as `<input name="localName">` or `<input name="getAttribute">`, keep their role, and no longer make every role query on the page fail with a `TypeError`. On stock WebKit, a document's named elements no longer stand in for its own members.
- **`getByText` no longer matches a `<slot>`** (#347): slotted text, or a slot's fallback text, matches the element around the slot alone, where a strict locator failed with two matches.
- **Keyboard events carry a real keyboard's fields** (#331): on Chromium, a modifier's `location` and `repeat` for a key already held; on every backend, `press("Meta")`'s keydown reports `metaKey: true`, and releasing one of two holds of a modifier keeps its flag.
- **`page.close({ runBeforeUnload: true })` ends with `PageClosed` whose `by` is `"command"`** (#329) on Chromium and Firefox, where it reported `"script"`.
- **`CookieJar.listFor` includes `Secure` cookies for local hosts over plain http** (#346): `localhost`, hosts under it, 127.0.0.0/8, and `[::1]`, which browsers send them to.

## 0.10.0

### Breaking changes

- **`selectOption` waits for a disabled option, and a choice names one attribute** (#317). A call whose chosen option, or its `<optgroup>`, is disabled now waits, and times out naming the option, instead of selecting it; pass `checks: { enabled: false }` to select it anyway. A `SelectOption` that names more than one of `value`, `label`, and `index` no longer compiles, where before only the first was used: name the one the call should match.
- **A timed-out action says what it waited on** (#323). A `Timeout`'s message now ends with its hint, so the CLI, the toolkit, and the library all say what an action last waited on. An inert target's hint names the element with the `inert` attribute and any open modal dialog, native or `aria-modal`. A pointer action on an element whose `pointer-events` is `none`, or inside an iframe whose is, waits on a new `NoPointerEvents` reason instead of calling what's beneath it a cover. Element descriptions in errors leave out field text under every capture policy. Code that matched a `Timeout`'s exact message, or a description's field text, should match the new wording.
- **Pointer input waits for a cross-site frame's first paint on Chromium** (#322). An action aimed into an out-of-process frame that has just loaded waits, under its deadline, until the frame has been drawn; before, its click could reach the parent page's `iframe` element. `checks: { rendered: false }` doesn't turn this wait off.

### Added

- **`Modifier+Key` chords in `strider press` and the toolkit's `press`** (#324), such as `Meta+k` or `Control+Shift+P`, holding `Alt`, `Control`, `Meta`, or `Shift` for the key, with or without a target. An exported test presses the chord with the library's `modifiers`.
- **`input.fractionalPointer`** (#327): a capability saying whether a browser delivers a pointer event at the exact fractional point an action picks. Chromium does; Firefox rounds to the nearest whole pixel, and WebKit truncates.
- **`Protocol.Rejected.target`** (#318): the kind of target a refused CDP command was sent to (`page`, `iframe`, `worker`, and so on), also named in its message.

### Fixed

- **Viewports on Chromium pages with a cross-site iframe** (#318). Such a page now loads, and `page.emulate({ viewport })`, `strider page viewport`, and closing a context with a viewport no longer fail with "Command can only be executed on top-level targets": the viewport is applied to top-level pages only.
- **Targets hidden by a scrolled container** (#327) are scrolled into view by pointer actions, in their own document or a parent frame's, instead of timing out as covered. Firefox and WebKit pointer moves are sent at the exact point an action picks.
- **Chromium worker evaluations** (#311) wait until a newly started dedicated worker's script has loaded. Sent earlier, they could crash the page's renderer.
- **WebSocket routing** (#319) reaches its in-page shim through a handle captured at install, so a page script can no longer intercept a route's commands or bypass its handler.
- **Firefox navigations** (#320) keep their outcome when the previous page's delayed `load` arrives before the navigation's start.
- **Firefox's new-tab preloading is off** in the `automation` profile (#310), so a hidden new-tab browser is no longer announced as a page. A locator's first observation is kept when a later reply from a stalled browser misses the deadline.
- **Recorded videos keep small text legible** (#315): the ffmpeg writer sets VP8 rate control, and Chromium's screencast asks for JPEG quality 90. Videos are larger.
- **Locators scoped to a shadow host** (#312) search the host's own open shadow root.
- **Large stock WebKit evaluations** (#314) are sent in bounded parts, so one over the attached inspector's 128 KiB message limit no longer closes its socket.
- **`Expect.toBeInViewport`** (#325) reports an element's ratio as soon as the browser measures it.
- **On stock WebKit**, a command on an object from a discarded page context fails as `TargetGone` (#319), and a key `page.keyboard` refuses before sending it no longer breaks the next press (#322). On Chromium, a check that runs as its frame moves into its own process resolves the frame again instead of failing (#322).

## 0.9.0

### Breaking changes

- **Expectations can fail with `Deadline.Timeout`** (#299). Every `Expect` matcher, and `Expect.that`, has `Deadline.Timeout` in its error type, because a locator handler's callback that runs out of time fails the expectation with its own timeout. `LocatorError`'s reason gains `LocatorHandlerFailed`. An expectation whose condition never holds still fails with `ExpectationFailed`. To migrate, widen annotated error unions to include `Deadline.Timeout`, and handle `LocatorHandlerFailed` where you match reasons exhaustively.
- **Storage export keeps its timeouts** (#292). `UserContext.exportStorageState` fails with `Deadline.Timeout` when its cookie or page read runs out of time, instead of a wrapped backend rejection, and its error type includes `Deadline.Timeout`. To migrate, handle `Timeout` on its own or widen annotated error unions.

### Performance

- **Small in-memory uploads take one call** (#298). `setInputFiles` and `FileChooser` send in-memory files totaling 64 KiB or less in a single call into the page, instead of a chunked transfer. On Chromium, the gap to Playwright for a small upload falls from about 13 ms to 4 ms. Larger and local files transfer as before.

### Added

- **`Page.addLocatorHandler`** (#299): dismisses an overlay, such as a consent prompt, before actions and waiting assertions check their target, including on retries, while the registration's scope lives. Handlers run one at a time on their page, within the triggering operation's deadline, and actions inside a handler don't trigger handlers. `times` caps the invocations, and `noWaitAfter` skips waiting for the overlay to hide. A callback's own error is kept, unchanged, in `LocatorHandlerFailed` or `ExpectationFailed.handlerFailure`.

### Fixed

- **Firefox navigations survive a changed identity** (#300, closes #247). Firefox 158 can tag a delayed `load` from the old document with the next navigation's id, then announce another id for the same request. `goto`, 204 responses, and downloads no longer fail as `NavigationSuperseded` when it does.
- **Firefox evaluations right after a navigation commits** (#301) go to the new document's realm. They could reach the old `about:blank` realm while Firefox was still destroying it, and fail with `TargetGone`.
- **Chromium's automation profiles hide infobars** (#303). Chrome for Testing's "automated testing only" bar arrived after a page opened and took 56 px of its page area, which left viewport restoration waiting for a size that was gone. Pages under the `automation` and `concurrent` profiles keep the area they open with; `stock` is unchanged.
- **Closing `Chromium.layer` closes the browser it launched cleanly** (#294), so recent writes to a supplied `userDataDir` survive. A browser that doesn't exit within five seconds is stopped.
- **Relaunching Chromium on a supplied profile** (#293) waits for that launch's own debugging endpoint, instead of reading the previous launch's.
- **Check and uncheck through a label** (#296) wait for both the selected element and the control it toggles to be enabled. A disabled control times out without receiving input; `checks: { enabled: false }` skips the check.
- **A URL the browser reports that Strider can't parse** (#297) becomes `about:blank` instead of ending the connection, with a warning and a `browser.url.malformed` span event. The reported string follows the diagnostics preset: `REDACTED` under `strict`, the default, and in full under `local`.

## 0.8.4

### Fixed

- On Chromium builds that report a popup's first frame with the URL `":"`, opening a popup or following a `target="_blank"` link no longer ends the connection to the browser (#290).

## 0.8.3

### Performance

- On Chromium, a context created with `focus: "emulated"` now opens its pages as tabs instead of windows of their own. Creating twenty pages in one context, using them, and closing the context takes 44% less time. The default, `focus: "system"`, still opens a window per page (#281).
- Closing a context on Chromium is about 27 ms faster. When a scope that created a context ends, Strider removes the context in one protocol command, which closes its pages, instead of closing each page first. A page closed on its own, or in a context that stays open, closes as before, and a context the browser refuses to remove still has its pages closed one by one (#271, #285).

### Fixed

- `Locator.evaluate`, `Locator.evaluateAll`, a synthetic `dragTo`, and `storageState` no longer use the previous document's realm when a frame commits a new document while an element is being found. They use the document the element belongs to (#280).
- A design-mode fill interrupted while a navigation destroys its page's script context no longer leaves the page's input blocked (#269).
- Closing a page now ends its frames' documents as well as its own, so a wait on a frame's document finishes at once instead of running to its deadline (#269).
- Response body subscriptions (`NetworkResponse.next` and `stream` with `body`) now end, and cancel any body read in progress, when borrowed inspect access is released. A subscription started with an expired grant fails with `TargetGone` (#272).
- Launching stock WebKit no longer fails intermittently with `PermissionDenied` reading `/proc/<pid>/fd`: the child's descriptors are read only once a listener exists on the inspector port (#283).

### Changed

- Documentation comments, error messages, hints, and the `strider` CLI's help and output use the serial comma. A test that matches one of these messages word for word needs the comma too, and a test exported with `strider export test` lists three or more names as "a, b, and c" (#277).

## 0.8.2

### Added

- **`context.routeWebSocket`** (#258): mock WebSocket connections, or proxy them to the real server, and watch or change their messages. It works by replacing the page's `WebSocket` constructor with a script, so it requires `implementation: "script"`, and page scripts can see and interfere with that replacement. A handler that returns without calling `open` or `connectToServer` fails the connection as an unreachable server does, and its deadline covers only that decision. Unrouted sockets in a routed context stay `instanceof WebSocket`. On WebKit it requires explicit best-effort timing, and Firefox refuses worker routing.
- **`context.setStorageState(state)`** (#243): replace a live context's cookies and origin storage, keeping its pages, for contexts created with `storageStateTracking: true`. It refuses before changing anything when it can't, and reports a partial failure as `StorageState.PartiallyApplied`.
- **`NetworkRequest.sizes`** (#244): the browser's own byte counts for a request's transfer and its encoded and decoded body, for contexts created with `requestSizes: true`. A count the browser doesn't give is `None`, never estimated.

### Fixed

**Pages, frames and navigation**

- Chromium popups opened with `rel="noopener"` no longer stay at `about:blank` (#250).
- Firefox `page.back()` and `page.forward()` through a `history.pushState` entry no longer time out (#254).
- On Chromium, a call into a nested frame that moved to its own process mid-call runs again on the frame's new context instead of failing with "Execution context was destroyed." (#264).

**Input**

- A click, drag or key press that fails or is cut short after it may have pressed a button or key now has that input released before the next gesture. A release whose outcome is unknown is sent again, which can deliver one extra `mouseup` or `keyup` (#262).
- A fill that runs out of time before its text is typed reports that nothing was sent, instead of that the input was sent and confirmed (#241).

**Evaluation**

- `Map`, `Set`, `Date` and `RegExp` arguments, and special numbers inside arrays and objects, keep their types on Chromium instead of arriving as plain objects (#242, #249).

**Network**

- On Firefox, reading the body of a 301, 302, 303, 307 or 308 response without a `Location` header fails at once with `Unsupported` (capability `network.responseBody.terminalRedirect`) instead of hanging until the deadline, because Firefox doesn't answer for it. A pending body read no longer returns a later redirect hop's bytes (#248).

**Screenshots**

- Chromium element and clip screenshots that fit the viewport keep its scrollbar layout, so wrapped text is no longer cut off (#252).

**CLI and toolkit**

- A failed command reports what happened since the last one along with its error, instead of leaving those events for the next command (#255).
- A command's own navigation, from `page new`, `goto` or `back`, is no longer reported again as "since last" on the next command (#246, #256).

**Firefox init scripts**

- Init scripts added and removed at the same time no longer interfere, and removing them shares one five-second budget instead of five seconds per script (#258).

### Performance

- Creating a page on Chromium is 13–15% faster (#250).
- Reading a page's title on Chromium and Firefox no longer installs Strider's in-page query engine first; `goto` followed by a title read is about 21% faster on Chromium (#253).

## 0.8.1

### Added

**Locators and pages**

- **`Locator.boundingBox`** (#221): the element's box in the top-level viewport's CSS pixels, from the browser's own measurements and carried through frames, or `None` for an element without a layout box.
- **`page.viewportSize`** (#214): the page's configured viewport, or `None` when none is set.

**Assertions**

- **`Expect.toHaveRole`** (#220) and **`Expect.toHaveAccessibleName`** (#218), with a regular-expression form and `ignoreCase`.
- **`Expect.toHaveCSS`** (#217): a computed style, as a string or a regular expression, including pseudo-elements.
- **`Expect.toBeAttached`** and **`Expect.toBeDetached`** (#225), independent of visibility.
- **`Expect.toBeEmpty`** (#223): an empty field value, or element text that's empty once trimmed.
- **`Expect.toBeInViewport`** (#226), with an optional minimum ratio.
- **`Expect.toHaveValues`** (#224): a multiple select's selected values, in order.

**Network details**, each opt-in and costing nothing when unused:

- **Request bodies** (#229): decoders on `NetworkRequest.next` and `stream` read what a request sent: text, JSON, forms or bytes.
- **The response a request got** (#231), with a bounded wait.
- **`NetworkRequest.failure`** (#227): why a request failed, read at once.
- **`NetworkRequest.timing`** (#234): the browser's timing phases, for contexts created with `requestTiming: true`.
- **`NetworkRequest.redirects`** (#235): a request's predecessor and successor in a redirect chain. Where a browser can't tell whether a successor is coming, it says so with a typed outcome instead of guessing.

**Contexts**

- **`UserContext.Options.httpCredentials`** (#233): website authentication for a context on Chromium and Firefox, with a `Redacted` password and an optional origin.
- **`UserContext.Options.acceptInsecureCerts`** (#228): accept HTTPS certificate errors in one context, on Firefox and launched stock WebKit. Chromium refuses it, because its setting would apply to the whole browser.

### Fixed

- **Role and accessible-name computation** (#220, #218): presentation-role conflicts, required structural parents, and roles that prohibit a name now match the ARIA rules. This affects `getByRole` and snapshots.
- **Waits interrupted by a navigation** (#230 Chromium, #232 WebKit): a wait that a navigation cut off now follows the new document within its deadline, instead of failing or hanging. An action that may already have happened is never run twice.

## 0.8.0

### Breaking changes

- **Options you write take no `_tag`** (#210). A screenshot's `area` is `"viewport"`, `"fullPage"`, `{ clip }` or `{ element }`, and its format `"png"` or `"jpeg"` with `quality` beside it: `page.screenshot({ area: "fullPage", format: "jpeg", quality: 80 })`. A cookie's `scope` is `{ url }` or `{ domain, path }`, and `TestRun.attach` takes `{ trace }`, `{ har }` or `{ screenshot }`. To migrate, replace `{ _tag: "FullPage" }` with `"fullPage"`, `{ _tag: "Clip", rect }` with `{ clip: rect }`, `{ _tag: "Element", locator }` with `{ element: locator }`, `format: { _tag: "Jpeg", quality }` with `format: "jpeg", quality`, drop `_tag` from a cookie's `scope`, and replace `attach({ _tag: "Trace", path })` with `attach({ trace: path })`. The screenshot span's `browser.screenshot.area` and `browser.screenshot.format` attributes use the same lowercase names.
- **Only pointer actions wait for a drawn frame** (#213). A new per-action check, `checks.rendered`, is on by default for click, double-click, tap, hover, drag, check and uncheck, and off for fill, focus, press, type, select, file inputs and scrolling. Those now check the element's current layout at once and wait only while it isn't ready. If your app hydrates late and resets an early fill, wait for an app-defined readiness condition, or pass `checks: { rendered: true }` for that call. Actions with `rendered` off no longer give the "rendered no frame" hint.

### Performance

- **Fill-heavy sessions run about twice as fast** (#213). On Chromium, a 300-action session takes 5.3 s instead of 10.2 s, level with Playwright, and four parallel tests sharing a browser take 29% less time. Firefox sessions are about half as long as before.

### Added

- **`Locator.blur`** (#200): removes focus from the one matched element, without keyboard or pointer input.
- **`Locator.dispatchEvent`** (#204): dispatches an untrusted DOM event. You choose the event class (`Event` by default) and pass its initialization data.
- **`Locator.isEditable`** (#205): reads whether the element is editable, by the same rules fill and `toBeEditable` use. Unsupported kinds of element read `false`.
- **`Locator.selectText`** (#206): selects an input's value or an element's contents, following labels, with trial mode and frames.
- **`Locator.evaluateAll`** (#211): evaluates a function over all current matches at once, including none.
- **`Page.setContent`** (#209): replaces a document's HTML through the browser's parser, keeping its URL and history. It waits for `load` by default.
- **`Expect.toHaveClass`** (#215): a retrying assertion on an element's class, as a whole string, a regular expression or an ordered list.
- **Extra request headers** (#212): set headers on every request from a page or a context, through emulation. A page's headers override its context's.

### Fixed

- **Fill re-checks its target after focus** (#198): if a focus or selection handler hides the field or makes it inert, fill waits instead of typing into it.
- **Fill in design-mode documents** (#213): a focus change between selecting and inserting no longer sends text to the wrong place, and partly inserted text is never typed again.
- **A Chromium click whose mousedown opens a dialog** (#216) now delivers its mouseup and click. It was finishing without them. Clicks are no slower.

## 0.7.0

### Breaking changes

- **Requires Effect 4.1.2** (#188): `effect` and `@effect/platform-node` `^4.1.2`. A program on Effect 4.0 upgrades both, to the same version.

### Added

- **`strider export test --state <path>` for forked sessions** (#182): writes the state the session started from to `<path>`, with mode `0600`, and the exported test loads it. Without the flag, a forked session's test still starts empty. Sessions started with `--user-data-dir` can't be exported this way.
- **A warning when Git could commit saved credentials** (#177): `strider state save` and `export test --state` warn on stderr when the file is in a Git work tree and not ignored. Saving still succeeds.
- **Unknown secret placeholders are reported** (#174): a `%name%` that names no configured secret is reported in toolkit results, CLI output and exported tests, with a suggestion when it's a near miss of a configured name. The text is still sent as written.

### Fixed

- **Firefox locator checks after a navigation** (#180): a check that was waiting in a page the navigation replaced now continues in the new page, instead of waiting until its timeout.
- **Chromium download settings and closing contexts** (#181): restoring a context's download settings no longer races the context closing, and restores only the contexts it affects.
- **Stock WebKit opens a page after another closed** (#135): a new page in a launched context whose previous page had closed waited until its deadline.

### Documentation

- A route applies to requests that start after it's declared (#175). On Chromium, a request already underway may miss a response route declared later.

## 0.6.0

### Breaking changes

- **Snapshot `pressed`, `expanded` and `selected` markers match role filters** (#165). Keywords are case-insensitive (`TRUE` now adds the marker), markers appear only for `true` on roles that support them, and a native `<option>`'s selection and a `<details>` element's open state take precedence over ARIA. Stored snapshot expectations may need updating.
- **`isCapability` narrows to inspect or control capabilities** (#157). Check `capability.access === "inspect"` before passing its result to `ReadonlyPage.capability`.

### Added

- **Virtual passkeys** (#157): `page.capability(Capability.VirtualAuthenticator)` gives a page a native Chromium WebAuthn authenticator, for testing passkey registration and sign-in, with credential management, redacted export and import, and user-verification and presence controls. `Unsupported` on Firefox and WebKit. A second page or a popup gets its own copy of a credential.
- **Proxies** (#158): `UserContext.Options.proxy` routes a context's HTTP and HTTPS traffic through an HTTP proxy, with bypass hosts and credentials with a `Redacted` password, on Chromium and launched Firefox. Launched WebKit supports proxies without credentials.

### Fixed

- **Chromium port launches wait for the complete endpoint** (#163) before connecting, instead of connecting to a half-written `DevToolsActivePort`.
- **A browser that exits during launch reports its final stderr** (#163), collected within the launch timeout.
- **WebKit startup reports a lost connection at once** (#161), instead of waiting for the startup deadline.
- **Stock WebKit snapshots keep child-frame content** (#170) when the browser's two clocks read a frame's start time a millisecond apart, and can't pick a sibling frame.
- **`strider export` explains ambiguous password fields** (#164): a named password field matching controls in different frames fails with guidance to narrow the locator, instead of crashing.

### Documentation

- On Chromium, a prefetch sent through a page's `<script type="speculationrules">` skips page and context routes (#168).

## 0.5.0

### Breaking changes

- **`aria-checked` keywords are case-insensitive** (#141). `TRUE` now reads as checked. `mixed` counts as unchecked on `radio`, `menuitemradio` and `switch`. On `option` and `treeitem`, a malformed `aria-checked` refuses `check`/`uncheck` with `WrongElement` before any input; use explicit `true`, `false` or `mixed` tokens to make them checkable.
- **`Target.PrerenderActivated` is removed** (#153). No backend could produce it; it returns when prerender activation is supported.
- **Attached Chromium refuses init-script timing it can't guarantee** (#153). A context-wide script that needs `beforeAuthorScript` timing fails with `TimingUnsupported`, because attached Chromium doesn't pause new popups. Use `timing: "bestEffort"`, or register on an existing page.

### Added

- **Traces link steps to their source and name their test** (#136, #138): steps link to their call sites in the viewer's Source tab, with the source files in the archive, and the trace records the test and retry that produced it. `TestRun.info` gains `repeat`.
- **`strider eval`** (#154): `strider eval <expression>` or `eval --file fn.js` runs JavaScript in a page and prints the serialized result, in an isolated world unless `--main-world`.
- **`strider export` handles unnamed password fields in frames** (#148).

### Fixed

- **Video files start with a picture at time 0** (#137). ffmpeg's end-relative seeks (`-sseof`) returned no frame when the first frame arrived late.
- **`fill` checks the field again after focus** (#132): a focus handler that makes it read-only or disabled now gets the documented wait, and one that makes it non-editable gets `NotEditable`, instead of a false success.
- **Chromium `page.url` keeps the fragment** after navigating and when attaching (#125).
- **Waits on a request's sent headers return** when the request is evicted or loses its frame, worker, context, page or connection, instead of hanging until the deadline (#146).
- **Firefox history traversal completes** when its page realm arrives after the reply (#149).
- **WebKit polled video finishes cleanly** when its page closes mid-capture (#127).
- **`strider stop` waits for its cleanup** (#134): it returns once the browser, session directory and ledger record are gone, and a failed cleanup exits non-zero.
- **Lower overhead on every operation** (#143): caller stacks are captured lazily, about 2 µs instead of 17 µs per call.

### Diagnostics

- A trace whose native video fails says why, in the viewer's Console tab (#131).
- WebKit startup failures name the stage they reached and when (#126).
- Chromium's empty screenshot failure says "Chromium returned an empty image" (#144).
- `Expect.that(page.url, …)` and `Expect.that(page.title, …)` failures are redacted in strict trace exports (#133).

## 0.4.0

### Minor Changes

- 80fd57e: Enable Chromium WebM recording through the optional VideoWriter service and its explicitly configured ffmpeg layer. Pace idle frames at 25fps, preserve the initial output size through viewport changes, and include native video in traces. Coordinate shared screencast acknowledgements so slow consumers backpressure frame delivery. Consumers that stop reading must now close their acquisition scopes so other consumers can continue.
  
  Require writers to fit every output frame to Strider’s fixed dimensions, centred with black padding, and verify this with reusable conformance coverage. End recording input with the source, fail empty recordings promptly, and bound writer finishing even while the caller scope remains open.
- cbfa7f1: Upload `FileInput.local` contents to attached browsers using scoped open-file reads and sequential acknowledged 64 KiB chunks. Bytes share the chunk transport, avoiding whole-file encoded strings. Preserve transferred basenames, inferred MIME (application/octet-stream fallback), and available stat modification times. No library size cap is added; browser storage and resource limits still apply.
  
  Attached Local uploads now require captured Effect FileSystem and Path services and cannot mix with Remote paths; they may mix with Bytes. These compatibility changes require an unstable minor bump. Launched Local uploads retain native paths, previous service requirements and Local/Remote combinations. A container or wrapper launch with separate storage must use Bytes instead. Stock WebKit's existing native-path append limitation remains, and launched stock WebKit supplies upload-time creation timestamps instead of disk modification times.
  
  Validate transferred-file and native locator cardinality before selection changes, and clear empty selections through page-side construction. Transferred chooser selections and empty multiple selections need an identified input. Reads and transfer consume the original handler deadline, including time already spent in the handler; failure or interruption cancels the chooser and releases transfer resources.
  
  Keep failed chooser preparation out of the handled count, while retaining count-before-application ordering for prepared decisions and the user handler’s registration scope.
- db5244d: Preserve source frame times in Chromium and polled WebKit video without fixed-rate idle copies. VideoWriter frames now carry nanoseconds relative to recording start, and the final frame marks stop time. Chromium streams anchor browser time to local receipt time, supporting different browser/client host clocks, and cap mapped times at receipt so forward clock jumps cannot extend the recording; frame times never decrease. The ffmpeg writer preserves variable-rate timing in VP8 WebM to millisecond precision.
- 99745b7: Refuse unchecking checked native radios with `Locator.WrongElement` before sending input, including through labels and their ordinary descendants. Consumers matching `StateUnchanged` for this case must match `WrongElement` instead. Calls with `trial: true` now refuse too, rather than reporting success for an action that cannot succeed. Check another radio in the group instead. Already-unchecked native radios remain successful no-ops, and page-managed ARIA radios can still be unchecked.

### Patch Changes

- 72af3f6: Add explicitly enabled stock WebKit video from PNG polling, with a supplied VideoWriter, polling interval and caller-owned output directory.
- 38678ab: Explain that response and auth route handlers need an explicit phase when it is omitted on a page or user context.
- 34171bc: Make `strider state save` and `strider export test` create the missing directories on the way to the file they write.
- eb9da18: Create the missing directories on the way to a trace or HAR export's path, instead of failing with a file system "not found" that reads as if the file itself were missing.
- c61613b: Make fill wait when a focus handler makes a settable input read-only or disabled, before assigning its value or switching to typing. Honor per-call enabled and editable check overrides after focus.
- 4cfc183: Release BiDi script handles returned after interruption or timeout, including exception handles, in the reply realm.
  
  Reject unsupported extra release-parameter mappings, handle escaped reply pointers consistently, and keep malformed cleanup definitions from stopping the protocol reply reader.
- b4bcf73: Expose roleless password inputs in snapshots as inferred editable controls with password evidence, preserving accessible names and excluding values, including values referenced by another element for its name. Find matches the password designation using its usual case and exact rules. Export named password refs by waiting for their exact computed name in snapshots, preserving naming precedence, supporting a single framed match and leaving duplicate names ambiguous. Unnamed refs retain the password input selector.
- a6c3c98: Preserve both locale and user-agent settings on Chromium when either declaration is installed, replaced or released.
- b282791: Capture a screenshot when a page-associated expectation succeeds or fails with trace screenshots set to "perAction", including after its deadline expires. Give each completion capture its own fixed one-second browser-clock budget; omit failed or timed-out captures while preserving the original operation result. Keep screenshots off by default and DOM snapshots limited to actions and navigation.
- f12f85c: Calculate expectation page-round waits from the time remaining after routing and engine setup, keeping the original overall deadline.
- 19dad83: Blur the previous text control, including one inside open shadow roots, before filling non-input design-mode targets and recheck the target after blur handlers. Retain focus-preparation history when refocusing prevents filling. Document Firefox's top-level design-mode input focus limitation in fill and the capability table.
- 0422966: Record write acknowledgements and operation cleanup outcomes in diagnostic snapshots, preserving uncertainty for unanswered and overlapping writes and pending late creations.
- 21d6bcb: Preserve WebKit document response bodies across adapter-controlled navigation and reload during response-body collection. Wait only for the responded, committed main document's unfinished load and document retention reads already started on the page; provisional and unfinished iframe loads do not delay dispatch. The wait is interruptible within the existing navigation deadline, without grace, so an indefinitely streaming main document can cause a timeout. Close the collection's owning scope before navigating when that body need not be preserved. Without response-body collection there is no added wait.
- ca2eaf1: Include failed expectations' observations, check count, elapsed time, nearest match and suggestions in exported trace error messages so trace viewers display the failure evidence.
  
  Record page URL expectations in their page's trace. Apply the diagnostics preset at each export to expected and observed URLs, hide titles under strict, and strip classified form values under both presets without changing the caller's failure. Preserve the originating expectation's redaction through enclosing operations and caught/rethrown failures.
- 8196abe: Make `Trace.Options` refuse `domSnapshots: true` without `network: true` at compile time. Options are now `CaptureOptions & (NetworkOptions | SnapshotOptions)`; options built from a computed flag choose a branch, as in `flag ? { domSnapshots: true, network: true } : {}`.
- 992aee8: Reject non-string `Locator.pressSequentially` values, including non-string Redacted contents, with `InvalidInput` before contacting the browser, without exposing the supplied value.

## 0.3.0

### Minor Changes

- 2cf324b: Enable Chromium's CDPScreenshotNewSurface in the default automation and concurrent launch profiles, changing the capture rendering path for headed and headless launches. Captures can drive rendering observable to the page; no capture non-observability guarantee applies. This changes the previous unstable default/contract, including CLI launches.
  
  Stock, attached browsers and independently constructed custom profiles are unchanged. Caller switches remain verbatim: a later `--enable-features` list replaces the preset list, so include `CDPScreenshotNewSurface` in it to retain the new path. Chromium also replaces repeated `--disable-features` lists. To opt out while preserving the preset's five existing disabled features, supply `--disable-features=Translate,MediaRouter,DialMediaRouteProvider,OptimizationHints,AutofillServerCommunication,CDPScreenshotNewSurface` as one combined list. Strider does not merge feature lists. Validated on Chromium 155.0.8059.79; other Chrome and Edge versions remain unverified.
- b0c0931: Restrict Page.route and UserContext.route handlers to the phases selected by options, including the request default. Calls that previously inferred response or authentication phases from their handlers must now pass `{ phase: "response" }` or `{ phase: "auth" }` explicitly. Explicit type arguments cannot override the default. When phase options are optional or unions, use a handler compatible with every possible phase (including request when phase can be omitted), or narrow the options before registering a phase-specific handler.
- dabf930: Make strict CLI and MCP find search only redacted snapshot content, preserving label searches and role filters.
  Mask semantic and plaintext-only editable content and all page-supplied exception details under strict capture,
  retaining exception occurrence time. Mask field content copied into other nodes' accessible or inferred names, following native/ARIA field ancestry
  through shadow hosts and assigned slots while preserving explicit public labels. Mixed names are masked whole;
  native select and ARIA listbox option text is masked with the field subtree.
  Add optional snapshot editability and name provenance;
  older snapshot data remains decodable. Local capture keeps its existing content and search behavior.
  
  Strict capture remains bounded: assertions such as `expect --text` and action selectors still operate on original
  page content and can confirm guesses at masked values.
  
  Collect field editability and field-content name provenance only for redacted capture, including custom masking policies. Ordinary library and local snapshots omit this masking metadata and skip its collection.

### Patch Changes

- b3a5611: Reuse fresh stability observations in check and uncheck when input can start immediately, while rechecking actionability and confirming the resulting state.
- 8ec884f: Allow check and uncheck on ordinary label descendants while preserving their pointer target and refusing interactive descendants before input.
- fe41db7: Release BiDi exception handles that evaluation does not expose to the caller.
- f57de19: Make one-shot event waits keep their first terminal outcome. Target end fails unfinished waits with `TargetGone` independently of delivery or predicate progress, including registration against an ended target. Scope closure cancels unfinished waits without draining queued events, completed results remain latched, and completed subscriptions release their buffers and internal finalizers. Acquiring-scope release continues waiting for running delivery and predicate work to exit, even when a terminal result has already been reported.
  
  This is a patch for the unstable event APIs: it restores the documented target-end guarantee and scope lifetime without changing signatures, options, defaults or valid completed results. A late success or timeout after the target ended was outside that guarantee and now becomes `TargetGone`.
- 3b7dad7: Preserve Firefox viewport and device scale overrides across nested declarations, release, and user context creation.
  
  Restore remaining Firefox viewports independently when another target rejects cleanup, and skip pages and contexts already closing. Roll back failed or interrupted context viewport setup under a separate cleanup deadline. Rejected or timed-out native cleanup now warns while preserving the original failure and the last known context state. An active operation stops waiting for viewport release at its own deadline while connection-owned cleanup continues under its separate budget.
  
  Reconcile surviving Firefox context and page viewports after failed or interrupted removal or close, preserving the original failure while bounded recovery continues independently of an expired operation.
- b65bc7b: Share Chromium screencasts between consumers on the same session so closing one scope or cleaning up an abandoned start cannot stop another consumer's stream. Register ownership before acquisition, interrupt unfinished acquisition when its scope closes, release abandoned reservations and trigger uncertain-start cleanup immediately without waiting for a reply, and bound both stop writing and confirmation with a fresh cleanup budget.
- 9728fec: Add level, checked, pressed, expanded, selected and disabled filters to getByRole. Unsupported role/filter combinations fail when the locator is used.
- 8d1ea51: Serialize CDP override application with declaration release so interrupted setup restores surviving pages' locale.
- ddf9e32: Report validation observed during toolkit and CLI clicks, including repeated attempts, with messages governed by capture policy. This temporal feedback does not claim a submission was blocked; observation covers the top document and its existing open shadow roots.
  
  
  Optional validation feedback stays within the click's budget and can be interrupted. Observer release runs separately when collection cannot finish; dialogs, busy pages and document loss may discard feedback. Toolkit and CLI click timeouts now name `Toolkit.click` rather than `Locator.click`; other locator tools retain their existing names.
- 8d10bf7: Allow actions on transparent controls, including fill and controls inside transparent ancestors. Opacity alone does not make an action wait for a fade-in. With `opacity: 0` on the element or any ancestor, `isVisible` returns false, `Expect.toBeVisible` waits, and visibility filters count the element as hidden.

## 0.2.0

### Minor Changes

- 1ffff69: Change default pointer-action coordinates from the padding-box centre to a client-rectangle centre after viewport and parent-frame clipping. With `receivesPointer` enabled, choose the first centre that reaches the target or a descendant and its iframe in every parent document, including a later line when an earlier line is covered. If no centre reaches it locally, retain the first geometric candidate for `Covered`; if all locally reachable centres are blocked by parents, retain the first parent `Covered` result. Produce fresh candidates under the input permit. Disabling `receivesPointer` selects the first geometric centre without coverage probes. This fixes wrapped links, including links in scrollers and cross-origin frames. When no fragment remains, the viewport check scrolls and checks again. Integer-rounded default points stay inside the rectangle when an integer coordinate fits.
  
  A target with no visible fragment now has no default point, even with actionability checks disabled: it waits and fails with `Timeout` if no point becomes available, rather than dispatching an offscreen point.
  
  Migration: callers that depend on the former centre, such as canvas interactions, should supply an explicit `position` (and `targetPosition` for a drag target) measured from the padding-box top left. For the former centre, use half the padding-box width and height. Explicit offsets keep that origin and are not replaced by a clipped default point. For coordinate-based input without locator point selection, use `page.mouse` with viewport coordinates.

### Patch Changes

- 2d18ff6: Synchronize every Chromium screenshot with a renderer layout-metrics read before capture, reusing it for full-page and CSS sizing. This adds renderer responsiveness and layout work within the existing deadline; interruption or document replacement during the read prevents capture dispatch.
- eced824: Mask rich editable fields' descendant names and text-derived editable names under strict capture, including names and paths returned by find. Preserve field labels, element refs, and full capture output.
- 24a7c81: Read Chromium renderer layout metrics before screencast acquisition to order it after tracked navigation processing. This shares screenshots' readiness read and adds renderer/layout work within the existing acquisition deadline; metrics errors can surface before start. It does not guarantee activation across another navigation.
- 1c51f9c: Recheck protocol reply deadlines on the monotonic browser clock so an early timer does not let a resolving Timeout escape an inherited expectation deadline.

## 0.1.2

### Patch Changes

- 9bf0ba8: Add `strider agent instructions` to print a versioned CLI usage guide for agent context, with `--skill` to emit the same guide as a skill.
- c256b0f: Protect CLI session roots with per-user fallback paths and ownership, permission and symlink validation, and allocate startup files in private temporary directories.
  
  Without XDG_RUNTIME_DIR, the fallback moves from `<OS temp directory>/strider` to `strider-<uid>`. Old daemons are
  no longer discovered there: stop them with the older CLI before upgrading and restart sessions. Unsafe existing
  roots are refused without changing their permissions; root/session symlinks are refused while trusted ancestor
  aliases are resolved and checked. Missing session connections keep the NoSession exit code, and refusals print
  to stderr without corrupting MCP stdout. Session names are validated before path use or named cleanup.
  
  Missing-session diagnostics retain the running-session list and exit code 20. Named prune matches whole path
  arguments or long-option path values, including directory boundaries, so similarly named or embedded unrelated
  paths do not select a process. Trusted ancestor aliases keep their validated spelling for socket paths, and the
  internal socket basename is shortened to `sock` to leave room for 32-character session names. Stop older daemons
  with the older CLI before upgrading, including sessions in XDG_RUNTIME_DIR; socket files are not migrated.
  
  If already upgraded with an old daemon still alive, prefer stopping it with the old CLI under its original runtime
  environment. Otherwise stop sending commands and wait for the daemon's configured `--idle` timeout (default:
  `1 hour`; startup overrides apply and further commands reset the timer). Before manually terminating it, independently
  verify that the lock's `pid` still identifies your account's daemon for that session: check ownership, command/session
  arguments and process start time against `startedAt` (Unix epoch milliseconds). Never signal a process solely because
  a stale lock names its PID; if identity is uncertain, use the old CLI or wait. Once the verified daemon and its browser
  have exited, inspect and remove only identified leftovers you own, then restart with the new CLI. Do not copy locks
  or sockets, delete live profiles, or automatically reclaim the old shared fallback.

## 0.1.1

### Patch Changes

- fa12edd: Publish the current build. 0.1.0's `dist` was out of date against its `src`: among other things it lacked the `Operation` module and the `experimental` entry point, so use this version instead.

## 0.1.0

### Minor Changes

- b24968b: Initial release.
