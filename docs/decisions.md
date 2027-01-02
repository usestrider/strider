# Decisions

The principles and architectural decisions behind Strider, with the alternatives rejected and why, so that a settled
question stays settled unless the evidence changes. The layer documents (docs/design.md, API.md, CONCEPTS.md, PROTOCOL.md,
CLI.md) state the contracts that follow from them.

## Principles

**Strider drives stock browsers and depends on nothing but Effect.** A script should run in the browser a site
expects, not a build made for automation. A patched browser is also a dependency as much as a package is: its protocol
changes whenever its vendor rolls it, and users can get it only through the vendor's installer. Rejected: Playwright's
WebKit build as an option, and a patched WebKit of our own. Optional services supply external tools when the caller explicitly provides them. Firefox writes video itself;
Chromium writes it through an optional `VideoWriter`, whose ffmpeg layer takes an explicit executable path. A trace's
DOM capture is our own code. Playwright's snapshotter is read to learn what the trace viewer expects, never copied or
shipped, and there is no viewer of our own, since trace.playwright.dev already runs anywhere.

**The library installs nothing.** "I don't think I want the library to automatically install anything for the
user." There's no download default and no install command, because the tools that already install browsers remain:
an operating system's packages, a vendor's installer, Nix.

<a id="explicit-browser-path"></a>

**A launch never picks a browser nobody named.** A launch takes an executable path. There are no channels, no
default to an installed browser, and no lookup on `PATH`. Any of those would launch different programs from a
terminal, an editor's test runner, and CI. No channel table reaches NixOS, Snap, Flatpak, Guix, or the open-source
Chromium ("I think that will fall apart on various flavors of linux, like NixOS"). Finding a browser is
`strider browsers`, a command a person or agent runs once to copy a path from. It isn't a library function, because
a program would call it at launch. On NixOS it lists the profile's link, which survives updates, not the store path.
Any Chromium or Firefox version is accepted, because their protocols change slowly and compatibly. `Browser.Info`
says what connected.

<a id="locator-design"></a>

**Playwright is evidence, not the template.** Each feature Strider shares with Playwright is there because one of our
principles produces it:

- Lazy locators: a held element goes stale, a query doesn't.
- Strictness: ambiguity fails at once instead of picking an element.
- Actionability checks are named, adjustable per call, and reported in errors.
- Retrying expectations: a retry has a name and is asked for in code. When an expectation checks again is set one
  way, `Expect.withChecks`: on a page's animation frames, on its DOM mutations, or at an interval (100 ms unless
  set), rather than an interval setting with page strategies beside it, or a second wait that loops a function in
  the page.
- Contexts and storage state: isolation per user context is a spec concept, and export is deliberate.
- Routes: an intercepted request gets exactly one decision.
- Init scripts: declarations with stated timing.
- Snapshot text with refs: one rendering of a structured, evidence-tagged tree.
- `Browser.newPage`: a convenience documented as its expansion.
- Launch flags: a visible `LaunchProfile`, where Playwright adds them silently.

<a id="typed-patterns-and-clock-modes"></a>

Where Playwright's surface is a string DSL, or overlaps itself, ours isn't and doesn't. `toMatchAria` takes a typed
`AriaPattern`, not a YAML template with its own matching rules to specify and parse. The page clock's modes are data
in `install(mode)`, not `setFixedTime` beside `install({ mode: "fixed" })`.

A locator's string is CSS alone, as the browsers define it, and XPath is a typed value, `Locator.xpath`. Rejected:
`text=`, `>>`, custom selector engines, and Playwright's CSS extensions (`:has-text()`, `:text()`, `:visible`,
`:nth-match()`, and the layout pseudo-classes, such as `:right-of()` and `:near()`). Together they are a second,
non-standard selector grammar inside the string. `filter({ hasText })`, `getByText`, `filter({ visible: true })`, and
`nth` cover the common ones. The layout pseudo-classes have no typed form yet; one can be added later without breaking
anything.

**Outcomes come from evidence, never from a guess or a timer.** An adapter reports what the protocol showed. Firefox
reports an unhandled rejection exactly as it reports a throw, so its exceptions are `kind: "unknown"`, not guessed
from a missing stack, since a throw can lack one too. Where the browser doesn't send what was thrown, an exception
keeps the frames it reports as its `stack`, so a real Error's stack isn't lost, rather than guessing from the text
whether a string was thrown, or pausing the debugger or adding a listener in the page to learn the value. Nothing waits for a settling window after an action. Something
would have to decide how long to keep watching: Playwright's MCP server waits 500 ms, and Chrome DevTools MCP waits
for the DOM to stay quiet. The agent digest's boundaries are calls, not time, and it claims no causation. Whether the
DOM changed is an explicit `snapshot.diff`. Evidence supports recovery, but it never proves the business action
happened: a fully acknowledged gesture doesn't show the application acted on it.

**The library changes nothing the caller didn't ask for.** The library doesn't bring a page to the front before
acting, because that changes which page is in front without the caller asking. A page that can't render says so
(`NoRenderingOpportunity`) and names the remedies. What focus a context's pages have is the backend's default, the
behavior closest to Playwright's that the browser can hold: on Chromium, contexts the library creates emulate focus
(`UserContext.Options.focus` is `"emulated"`) and open the pages it creates as tabs; on Firefox and launched stock
WebKit they keep the system's focus (`"system"`), with a window per page. An omitted `focus` means that default; an
explicit `"emulated"` or `"system"` is strict, and fails with `Unsupported` where the backend can't hold it, so
`"system"` stays one option away on Chromium, with a window per page. Every page the library creates starts focused,
on every launched backend; on stock WebKit that is one `Automation.switchToBrowsingContext` as it is created, with no
step to confirm it. An attached browser's existing pages are left as they are, and a context the library takes over
rather than creates keeps the system's focus. The benefit is Playwright's behavior wherever the browser allows it:
Playwright makes every page focused and visible on all three engines, and emulated Chromium tabs are focused and
visible, render every frame, and keep their timers unthrottled, headless and headed, so a popup's opener keeps
rendering and a suite runs many pages at once. Tabs are also cheaper than windows: the twenty-page scenario (one
context, twenty pages created, navigated and clicked, then closed) takes about 0.85 times Playwright's time on
Chromium's default, against 1.22 times with a window per page. The context holds focus emulation for its whole life, which is what keeps a tab
behind another rendering, and a page-level setting can't turn it off there. Chromium keeps that emulation once per
page in each renderer and turns it off as any session that turned it on closes, crashing the renderer where that
session's frame document is already destroyed (fixed in Chromium by commit fa7ae2505fff, which leaves the loss of
focus). So an out-of-process frame that shares the main frame's renderer is left to the page's session, and the other
frames get it again as a frame's session ends or moves to another origin, as does the page's session for a frame
inside another frame. A crash remains before that Chromium fix: Strider hears of a frame that navigates into the page's
renderer only after the new document commits, so one removed before the emulation is switched off there can still crash
the page. Popups follow Chromium's own placement.
The other settings Chromium keeps in a renderer (disabled scripts, touch, and media for a page's part of it; locale,
time zone, CPU slowdown, and network state for the process) are sent again the same way, to one target in the renderer
that was reset, told by the isolate each target reports. A session refused the locale or time zone goes on, since its
renderer already emulates one, and the emulated position, kept for the whole tab, goes to page sessions alone. Rejected:
sending everything to every frame, which lets scripts run where nothing was reset (Chromium ignores disabling them
again, so they are turned on first) and costs a command per frame and setting; and failing on the refusal, as a frame's
other settings would be lost with it. What remains: a script can run between Chromium's reset and the settings, and
pages of one context that declare different process-wide values can share a renderer, where one applies. A frame or
popup refused the locale also runs its first scripts without it on another site, since Chromium restores only what a
session held and Strider hears of the move after the document commits. Where a frame leaves before it has said which
renderer it was in, scripts are disabled again in the page's other frames, which lets them run for a moment rather than
leaving them on.
Firefox's pages are windows, since a background tab there renders about once a second and reports itself hidden, and
building a window is the heaviest work its main process does while a new page's first commands wait on it. So a
closed page's window is kept for the next page in any user context, which opens as a tab in front of a blank tab the
adapter keeps there, in the default user context, and never reports. Idle windows outlive the context whose page
closed, because tests and scripts make a context per case: a pool per context is empty when the next context's first
page comes. The browser keeps at most two, which close with the browser, or as Strider disconnects from a browser it
didn't launch, so a headed Firefox shows up to two blank windows. A page's close that would take Firefox's last tab,
which Firefox would answer without closing it, first adds such a blank tab, so that window is idle too; disconnecting
leaves it if it is then the browser's last, which Firefox keeps. Rejected on Firefox: a tab per page, which leaves
the pages behind it barely rendering; a pool per user context, for the reason above; a longer deadline for the calls
that wait, which hides the wait.
Rejected: emulated focus on every backend, which stock Firefox can't hold (it can't give two windows focus, even with
`focusmanager.testmode`) and launched WebKit under a window manager loses, since a later window takes focus and
activating an earlier one doesn't restore it; system focus by default on Chromium, which reports the focus and
visibility the browser gives but leaves a popup's opener rendering nothing and costs a window per page; a public
option to choose tabs or windows in 1.0; tabs on Firefox and WebKit, whose background tabs render too seldom or not
at all; choosing tabs from a focus declaration that can be released later; closing a context's pages concurrently,
which saved nothing.

`Page.activate` brings a page forward and leaves the context's other pages visible under each backend's default, as
Playwright's `bringToFront` does: emulated Chromium tabs stay focused and visible behind it, and a Firefox or WebKit
page has a window of its own. A test can then switch between two users' pages without the one behind pausing its
timers or its rendering. Rejected: making activation hide the other pages, as Puppeteer's tabs of one window do, which
needs real background tabs, and those render too seldom to act on.

**Nothing of the library's runs in a page's world unless the caller declared it, or the browser leaves no other way.**
"Never a wrapper in the page." A page can see a wrapper, for example that `alert` isn't the browser's, and a script
shouldn't change how a site behaves. So:

- On stock WebKit, whose Automation reports a dialog without its kind, a dialog is `Dialog.Unknown` rather than
  learned from wrapped dialog functions.
- A trace capture reads each sheet's `cssRules` from the isolated world instead of hooking CSSOM methods.
- A storage state is restored through routed pages of the new context, not init scripts that would carry it into
  pages where their scripts could read it.
- The query engine is one self-contained function in our source, with no library in the page.

What does run in the main world is what the caller declared, their init scripts, the page clock and the read of
`Expect.toHaveJSProperty`, which asks for a property the page's scripts set, and, on stock
WebKit alone, the library's own engine and reads, because its inspector makes no other world (QUIRKS.md, Q194).
Where a backend has no isolated world, a caller's isolated `evaluate` is refused rather than moved to the main world.

**The design is checked as compiled code.** A compiler checks what prose can't:

- whether an ordinary verb's error channel stays small;
- whether a caller's `E` and `R` survive the combinators;
- whether ordinary call sites stay free of `Scope` and platform services.

A scenario that needs protocol knowledge or repeated ceremony is a defect in L1. Features are built one at a time,
each a slice through L1 and L2 that runs on every backend through the public API. Each shared L1 mechanism is built
once, in full, the first time a feature needs it.

## The protocol layer (L0)

**A target's initialization gate never waits on another target.** A paused popup blocks its opener: `window.open`
doesn't return until the popup resumes, and the opener's commands get no reply. Waiting on an opener, or on any other
target, deadlocks until a timeout. Targets Strider doesn't control that attach paused wait on no setup commands or other
targets; on CDP, they resume via `Synced.after` as soon as their empty initial sync unholds the session.

**Paused CDP pages write their declarations before resume without waiting for renderer replies.** A page in a new
browsing context group may need its first response before Chromium creates the renderer. Its initial sync therefore
folds network events, navigation starts, Fetch decisions, and dialogs while frame and realm events wait for the
sequenced snapshot; events folded early are never replayed. A dialog blocks its renderer, and Chromium leaves a reply
the renderer owes unanswered until the dialog closes, so every page's sync, paused or not, folds its dialogs early, and
the dialog policy answers them through the browser. Required declaration replies must finish before Ready, including
successful script identifiers needed for cleanup when another declaration fails. Rejected: resuming before writing
declarations, which loses first-request routing and first-script initialization; waiting for renderer replies before
resume, or withholding Fetch decisions or dialogs until the snapshot, all of which can deadlock initialization.


**`PageAdded` comes before `PageReady`.** L1 needs a page's id while its gate runs, for declarations scoped to the
page and for its opener's `Popup` event. So a page isn't held back until its gate finishes, with one exception: on
Firefox, a new tab in a context with scripts off is added held until its `BrowsingContext.allowJavascript` switch
reads back off, and published only at `PageReady`; if that confirmation fails, the page is never published, the
waiters on it fail with a defect naming the switch, and the tab is closed. A page a caller can reach while its scripts
may be on would break the guarantee a context opts into when it turns them off. Rejected: publishing it at once, as
other pages are.

**On CDP, popups are paused browser-wide or not at all.** Only auto-attach pauses a target before its scripts run.
Discovering targets and attaching on `targetCreated` comes too late, so pausing per opener isn't possible.

**On CDP, Strider stays attached to a service worker until its version is redundant.** Chromium never ends a
running service worker a session is attached to, and that session is what carries the worker's routes, network events,
console, and evaluation. So the adapter keeps it while the worker can still be used, and detaches once the worker's
own `statechange` reports it redundant (unregistered with no page left to control, or replaced by a newer version);
Chromium then ends it, and `closed` follows its `Target.targetDestroyed`. Chromium sends no protocol event for the
change, and its `ServiceWorker` domain exists only on page sessions, so the worker reports it through a binding, from
a listener installed before its script wherever Strider starts the worker itself. On a worker that already existed
when Strider connected, which another debugging client may hold, Strider enables no debugger, since any pause inside
that hold keeps the worker from starting, and installs the listener as soon as it connects, wherever the script is,
or, if the worker has no version yet, once its top level has run. Rejected: detaching from every service worker
on discovery, as Puppeteer does, which gives up routing and events for them; watching from page sessions, which
costs every page and misses a context with none left; a pending evaluation, which a command timeout ends.

**Stock WebKit is driven over its inspector socket, by a client of our own.** Rejected:

- `WebKitWebDriver` as a go-between: one more process, with no events and nothing the socket can't do.
- Starting Xvfb inside the library: a display server the program didn't ask for. A program that wants no visible
  window provides a display.

Stock WebKit with a reachable automation mode is WebKitGTK and WPE, on Linux. On macOS, WebKit is Safari, reached
through `safaridriver` or Safari Technology Preview's WebDriver BiDi. Windows has no stock WebKit browser.

**Linux and macOS are supported; Windows is untested and outside 1.0.** No CI runner covers Windows, and supporting it
needs work outside the public API: ending a browser's whole process tree, which relies on POSIX process groups; the
`strider` command's session, which is a Unix socket, and its launcher, which is a shell script; and path handling.
Adding it later is additive, so 1.0 doesn't wait for it.

**On launched stock WebKit, each context is a browser process.** An Automation session has one profile, so
`Browser.newContext` launches another browser. Sharing one browser between contexts would make two `Browser.newPage`
calls share cookies without saying so. The cost was accepted: a second browser's session is ready about 0.6 s after launch, and each browser is up to
0.8 GB resident.

**An id an adapter minted that has ended is `Gone`; only one it never minted is `Foreign`.** L1 can name a page,
document, or realm in the moment between its end in the adapter and the fact that tells L1, and `Operation.fromAdapter`
raises `Foreign` as a defect, so that race must not be `Foreign`. The adapter kit (`adapterKit.ts`) knows what a
connection minted as ranges of each kind's counter, a few numbers however many ids. Rejected: a tombstone per ended
entry, which grows with every request and realm, or forgets and turns `Foreign` again once bounded; and prefixing ids
with their connection, which would change every id L1 and the tests see.

**Adapters keep their state in one object their per-domain modules take, on a shared kit.** Each adapter was one
closure of 3,000 lines over two or three dozen tables, so nothing in it could move to a file of its own, and the three
had copied the same bookkeeping and drifted apart: an empty reference sent for a handle not held, empty bytes for
base64 that didn't decode, a race in reporting a navigation that never started, and two ways each to wait for a
document's realm and to send what the fold can't wait for. The kit holds that bookkeeping once: ids, the fact buffer,
waits on the model checked after each flush, commands the fold can't wait for in a `FiberSet` in the connection's
scope, expectations, typed event handlers, and value handling. Rejected: a base class, which would bring back one
object closing over everything; and a fully generic navigable tree, since each protocol commits documents and
realms differently (CDP keeps the initial realm, WebKit drops a replaced document's, BiDi restores from its past), so
the kit takes hooks for its tables instead.

**A transport frames and routes; what a message means is its adapter's.** Stock WebKit numbers frames, loaders, and
requests anew in each web process (QUIRKS.md, Q195). Its transports qualified those ids inside each page's messages,
by method, and answered a command to a page that was gone with an error of their own, so every message from a page
was parsed and written out again twice before the wire parsed it, and a page's message that didn't parse was a
defect in the transport's fiber. Now the WebKit adapter keys a target's ids by its session, as it keyed requests
already, and the transports, through the envelope's endpoint (`webkitEnvelope.ts`), only put a page's `pageProxyId`
in its text and route commands by it: the wire parses each message once, and a malformed one loses the connection.
A command to a page that can't be reached is dropped; the page's end, which follows, fails it. Rejected: a wire
decorator that qualifies decoded messages, which would still rewrite messages by method name, away from the tables
that need the ids, and can't see which command a reply answers.

**A command returns after the events the browser sent before its reply.** The reader settles a reply when it
arrives, but the caller resumes only once the worker has handled every message received before it, on any session,
within the command's own budget. So an operation that logs, requests, or opens a dialog finds it in the history when
it returns, as far as the history's retention keeps it, as the order on the wire says, and a test that acts and then
reads a history doesn't race the worker. The barrier is the connection's: a held session's events count as handled
once they are held, though they are folded only when its sync completes, so a sync's own reply never waits on the
sync; and the fold never waits on a command, so the barrier never waits on itself. Rejected: documenting histories
as eventually consistent with operations, which leaves every read after an action racing; a per-session drain before
each reply, which deadlocks a sync whose reply arrives while its session is held; and a barrier outside the
command's timeout, which leaves a command outside an operation unbounded.

## The browser model (L1)

**A plain click sequence overlaps its move and first press, then completes each release and subsequent click in order.**
A standalone `mouseMoved` reply waits a rendering frame the click has no use for. So on CDP, for a plain click
sequence (`move` followed by one or more same-point, same-button, same-modifier press/release pairs with `clickCount`
`1..k`, no held buttons, no stepped moves, and no modifier transitions) on a page without child frames, active drags, or
HTML drag interception enabled, `sendOrdered` writes the move and first press in order in one step and awaits their
replies together. Each release waits for its press first, because a modal `mousedown` dialog can suspend the press while
Chromium acknowledges and discards an already-queued release; each subsequent press/release pair runs sequentially after
the prior release completes. Cleanup stays installed across the sequence: interruption before the first batch writes
or between a completed release and an unwritten next press settles cleanly without an extra release; an interrupted or
failed open press whose release hasn't been written forks a detached release; and once a release is written,
cancellation abandons only its reply without sending a duplicate `mouseup`. In both unsettled cases, the handover
carries that pair's owed release so later recovery retries its `clickCount`. Only the final pair's written release treats `SessionEnded` as terminal
completion; an earlier pair's `SessionEnded` fails as `Gone`. Frame routing stays sequential after an acknowledged
cross-site click failed to reach its target in a full integration run, and checking the whole page also covers
coordinate clicks, whose target frame is unknown before dispatch.
Rejected: awaiting `mouseMoved` before the first press, which adds a full rendering-frame wait to clicks and double
clicks; overlapping the release with the press, which lets a `mousedown` dialog discard the release; starting sends
concurrently without ordering; and applying this to drags, stepped moves, or modifier transitions without establishing
their semantics.

**The fold is the model's one writer, and a caller's setting is a command in its stream.** Every write goes through
the fold: entity state, and the caller's settings (handlers, routes, a context's options, a page's owner, grants, a
`beforeunload` stay). The adapter's facts and the caller's commands are one inbox, applied one at a time in arrival
order with the model's context, and registering returns once the registration is applied. Who decides an obligation
is chosen as its opening is folded. Each entity has one state, whose ref only the fold holds; readers get its read
side and entities by id, never the model's tables. Deciding, releasing, and installing the engine happen apart, and
send back what they write.

- **Why.** CONCEPTS.md said the fold was the only writer, and the code didn't do it: a page had three refs and five
  mutable fields, and eleven places outside the fold wrote the model's maps. A handler registered after a dialog
  opened could still decide it, depending on when the decider's fiber ran, so whether a handler applied was a race
  between a fact and a registration. In one stream, the order is defined: what folds after a registration returned
  is the registration's. A ref only the fold holds makes the rule a compile error to break.
- **Who applies.** An input that finds the fold idle is applied at once on its caller's fiber, then whatever arrived
  meanwhile; one that finds a step running waits for the fiber applying it. A protocol event's facts are applied back
  to back, as they were, so a reader never sees half of one.
- **Exceptions.** A page's input state is the input permit's holder's to write, at the rate of input events. Where
  the engine is installed is the runtime's `Cache`, which dedupes concurrent installs: an install waits on the
  browser, which no step may do, and the memo is neither the browser's state nor a caller's setting.
- **Rejected:** settings the caller writes directly, as they were, which leaves the race and a rule only prose
  states; leaving it as it was and correcting CONCEPTS.md instead, which keeps the race; a fiber of the fold's own
  taking from a queue, which costs every fact two scheduler turns and lets readers run between a protocol event's
  facts (a Chromium EventSource's first message reached a subscription made on its connection's event); and a
  `Semaphore` callers take in turn, which isn't first-come first-served and runs each step with its caller's
  operation and deadline in context, for whatever the step forks.

**Backend failures are typed reasons, not defects.** A reply outside the supported schema is an external
compatibility failure, not a broken invariant of the caller's program. A long-running service must be able to catch,
report, and isolate it without `catchCause` and without losing its other jobs. The error channel stays small because
the failure is a reason, `BackendFailure{Rejected | IncompatibleResponse}`, inside the module's error.

<a id="composable-operation-deadlines"></a>

**An operation keeps its own deadline.** There is one deadline per operation, inherited by nested calls and only
ever shortened. The operation reads the deadline and fails with its own evidence of how far it got, instead of being
interrupted from outside as `Effect.timeout` would. The deadline runs on the clock the browser runs on: the live
clock for a real browser, even under `TestClock`, and Effect's clock for `Browser.layerTest`.

- **Why the browser's clock.** A real browser is another process, and nobody adjusts the test clock in a browser
  test, so a deadline on it would never fire: a test whose button was renamed would hang until Vitest stopped it,
  with none of the evidence the deadline exists to give. `Browser.layerTest`'s timeline runs on Effect's clock, so
  beside it a live deadline would pass or not by how fast the test ran.
- **Rejected:** `Effect.timeout` around each operation, which interrupts and loses what the operation knew; and one
  clock for both, either way round.

**An operation's deadline bounds every command it sends.** A launch's connection to its browser, made before there
is an adapter to call, gives the commands it sends itself the launch's deadline (`Launch.byCommandDeadline`); once
one is unanswered by then, no other is sent and the launch fails with its `Timeout`, even where that command is
optional. Setting up a tab or a worker isn't one of them (below), and attaching runs in no operation and keeps
`Protocol.CommandTimeout`. From then on L1 calls the adapter through one wrapper
(`src/internal/boundedAdapter.ts`): inside an operation, each call ends at the operation's deadline with its
`Timeout`, and each command waits for its reply until that instant rather than for `Protocol.CommandTimeout`. Each
adapter method is classified once by what it does to the browser: a read, a write (marked sent before it goes), a
creation (run to completion apart, and closed if it finishes after the deadline), or a release (never bounded by an
operation, so cleanup happens after a deadline passed). A new method doesn't compile until it's classified. One
write runs apart: a CDP target's init-script write, whose record of script identifiers a command cut short between
its request and its reply would leave untrue. It runs to its end in work the connection owns, each command under
`Protocol.CommandTimeout`, while the caller waits for it only until its deadline. A script removal that gets no
reply even then is kept as unconfirmed and sent again by the next write, on CDP and BiDi alike. On CDP the browser's
"not found" answer settles any removal as done; on BiDi, only an unconfirmed identifier's.

- **Why.** Each operation bounded its own calls by hand, and 32 of 44 didn't: a cookie read, a declaration, or a
  page's creation waited for the protocol's 30 seconds whatever the deadline, then failed as a `BackendFailure` the
  browser never sent, and under `TestClock` waited forever. A command a backend sends where it can't be interrupted
  has to end by itself, so the deadline is the command's, not only a race around the call.
- **Rejected:** bounding each call site by hand, the pattern that missed them; keeping `CommandTimeout` inside
  operations, which cuts a command short of a longer deadline and needs a reason of its own for "no reply"; and
  marking a read as sent, which would tell the caller something may have changed when nothing did. For the script
  write: forgetting an identifier before its removal is sent, which loses track of a script the browser never
  removed, and ignoring every "not found", which would hide a record that went wrong some other way.

The commands that set up a new page or worker are sent by the connection, since a browser announces a page before it
answers the command that asked for it. Each waits at least until whoever waits for the page stops, and never less than
`Protocol.CommandTimeout` (`src/internal/setupWait.ts`): the latest deadline of the `newPage` calls in flight in its
context, or the launch's for a page or worker the launched browser already had. The wait runs a second past that
deadline, so the operation ends with its own `Timeout` rather than with the page's end. A tab left unfinished is closed
at `newPage`'s deadline on Chromium and stock WebKit, and on Firefox once its setup gives up. A popup, which no
operation asked for, waits for `CommandTimeout` alone: its events are held in memory while its setup runs, so something
has to end it. But a page the browser doesn't identify as a popup may wait as long as a `newPage` in flight in its
context, as any new page on stock WebKit may. Rejected: giving setup the operation's deadline in place of
`CommandTimeout`, which would give a first tab less time after a short launch than it has otherwise.

A tab or iframe already running when Strider attaches waits for its setup until it answers or ends, whatever
`CommandTimeout` is. A dialog or a busy script blocks its renderer for as long as it lasts, and nothing attaches to a
target again once its setup is given up, so a limit loses a healthy tab for good. A popup
already running is one of these: only a popup held for its setup keeps the limit. On Chromium and attached stock
WebKit, operations that wait for the initial setup time out meanwhile, saying it hasn't answered; on Firefox only
the readiness waits. The events held for it are capped, and the connect's handshake and the service and shared
workers it waits for keep the limit, so the connect still ends. Rejected: a longer limit, which only moves the point
at which the tab is lost.

**Late resources are released.** When a caller stops waiting for a resource-producing protocol command, the
library uses the protocol client's default late handler to release any resource the reply returns. BiDi script
success and exception handles are disowned in the realm named by the reply. Consumed successful handles keep their normal
owner; the adapter releases consumed exception handles that it does not return. L0 callers may supply a custom late handler and choose when to run its release effect.
Additional release bindings are singular and non-overlapping; unsupported wildcard bindings are rejected during
code generation. A malformed reply missing a required release binding is skipped, since guessing a realm could
release the wrong resource. Such a handle may remain until its realm ends. Union paths are validated independently
against the alternatives, without proving that every binding coexists with each resource path.

- **Why.** An interrupted or timed-out caller cannot receive the resource. Releasing it avoids retaining remote
  handles until realm teardown and follows the policy of closing late page and context creations.
- **Rejected:** a general L1 adoption handler, which would retain resources no caller can use and require ownership
  bookkeeping for abandoned results without improving the caller's recovery.

**A page's release waits once, for the page's end.** When its owner's scope closes, an owned page's close is sent
in a fiber of the model's scope, and the release waits for the page's end, not for the close's reply first, under a
budget of its own: `Deadline.DefaultBudget` from when it starts. The close runs to its own end, its reply bounded by
`Protocol.CommandTimeout`, however the release ends. A close that fails without ending the page ends the wait, since
nothing else will. Halfway through its budget, a release still waiting logs a warning naming the page and what it
waits on, the close's reply or, once that came, the page's end; it warns again if it stops waiting with the page
still open, and when the browser refused the close.

- **Why.** The release waited for the reply, up to `CommandTimeout`, and only then for the end, up to its budget, so
  a browser slow on both kept a test's teardown about a minute (a WebKit frame test, under load, once). The page's
  end is what a page created next must not meet unfinished (QUIRKS.md, Q119 and Q135); the reply adds nothing once it
  came. The budget was the deadline in context, and a page's release, a finalizer of the scope it was created in,
  captured `UserContext.newPage`'s: a page closed after that deadline didn't wait for its end at all, and one closed
  before it waited what was left. A release is cleanup, which no operation bounds. A wait that stops without a word
  leaves a slow browser invisible, so it says which step it is stuck on; half the budget is derived from the bound
  itself, so a caller who sets `DefaultBudget` moves both.
- **Rejected:** a deadline of the release's own on the close, which would cut cleanup short (a close interrupted
  between Chromium's two commands never sends the second); forking the close as the release's child, which ends it
  with the release; a setting of its own for the warning, a second knob for one wait; and waiting out the budget
  after a refused close, which waits for nothing.

A scope releases its pages and removes its contexts one after another, so their budgets added up. Once one stops with
its target still open for want of an answer, its budget out or its command without a reply, the scope's later releases
and removals start and hand their waits on, to a finalizer the scope got before the first of them, which runs after all
of them and waits for those at once. A page handed on gets a full budget from then; a context handed on keeps the
budgets of its own cleanup's steps, each from when that step starts. A browser that answers nothing keeps the close
about two budgets for its pages, and three for its contexts with pages (the first removal, then the others' removals and
the closes of the pages they leave open), however many the scope holds. A context the library creates has its
finalizers, those of its settings, its removal, its certificate proxy, and its download folder, in a scope of its own,
which one finalizer of the creator's scope closes. Handing on the wait hands on that whole close, so the folder and
proxy of a context made before its scope closes still go only after the context's own removal has ended or used up its
wait. If the scope closes while the browser is still making the context, they go first, and the context is removed once
it exists. The finalizer is added once the browser has made the context, so what a program adds to the scope while the
context is being made, such as a page of another context or a finalizer of its own, is released after the context is
removed, since the context may still use it.

- **Why.** A browser stopped with its connection open made a scope's close wait a whole budget for each page, and two
  for each context, each finding out again. A healthy page or context after a hung one is still waited for, and the
  scope is not closed until each has ended or had its full budgets. A refused command is an answer, so it changes
  nothing, and on a healthy browser a sequential scope's page releases and context removals keep their order. A
  context's folder, proxy, and settings go with its removal, since they are closed as one, so their order relative to
  something the program added while the context was being set up can differ. Past the first target left open, a
  finalizer the program added between two of them may run before the later one has ended. The cleanups still start in
  order, though their commands may not be sent in order (a context's settings are reset before its removal), so a
  program's finalizer never finds a context or page created before it already closed.
- **Rejected:** one budget for the whole scope, which a hung page or context would use up, leaving the healthy ones
  after it unwaited for; closing everything at once, which would end a page before a program's own cleanup between
  two had used it; always waiting at the end, which would take one budget less, but let such a cleanup run on a healthy
  browser while the later page or context is still closing; moving only the removal's wait to the end, which would
  delete the download folder of a context still finishing a download; and moving the folder and proxy there too but
  not the settings, which would still wait to reset each context's settings in turn.

The shared wait has limits. It is per browser, so a scope with targets of two frozen browsers can take those budgets
for each. Pages and contexts in separate nested scopes share nothing, since each scope closes on its own, and neither
does a context reclaimed through `browser.claims`, which has a scope of its own. The pages a context's removal left
open are closed all at once, which is safe there: the removal runs after the scope's page releases, so a program's
cleanups between them have already run.

`Page.close` and a context's removal wait the same way. `Page.close` sends its close in a fiber of the model's
scope and is done once the page ends, whether or not the browser has answered; being an operation, it keeps its own
deadline, and fails with `Timeout` only when the page hasn't ended by then, with the browser's refusal, or with
`CloseCanceled` once a handler stays. A context the library created is removed when its scope closes by the
mechanism a page's release uses (`ownership.ts`, `Model.remove`): the adapter's `removeUserContext` returns once the
browser has answered, and reports the context's end, after its pages', as `UserContextRemoved`; the removal waits
for that end under `DefaultBudget` from when it starts, warns halfway naming the context and whether the browser has
answered or which of its pages haven't ended, and warns again as it stops. A command that fails because its target or
the connection is gone already ends either wait without a warning, since the fold reports the end, and a target that
has ended, as everything has once the connection is lost, sends nothing and isn't waited for.

- **Why.** `Page.close` waited for the reply and then the end inside one bound, so a page that ended before a late
  reply failed the close with `Timeout` though it was closed, and the bound interrupted the close, between Chromium's
  two commands if it fell there. Removing a context waited, in the CDP and WebKit adapters, for the dispose and then
  every page's session, with no bound at all: its finalizer ran under `Browser.newContext`'s captured deadline, which
  no adapter reads, so a browser that never ended a page held the scope's close forever, silently. The wait belongs
  in L1 because only the end differs by backend, and each adapter already knows its own: Chromium may answer the
  dispose before its pages' sessions end, a stock WebKit context's pages end with its process's connection, and
  Firefox answers `browser.removeUserContext` once the context's tabs are gone, but before the `contextDestroyed` of
  a page that takes its window with it, so the adapter ends the context's pages itself when the reply comes, before
  it reports the end. So each adapter reports the end as a fact, as it does a page's, and L1 has one wait
  for both, with one set of warnings.
- **Rejected:** bounding each adapter's wait in its own way, three mechanisms with three warnings and the dispose
  still in the finalizer's fiber; keeping the wait in the adapter and racing the whole call in L1, whose warning
  couldn't tell the dispose's reply from the pages' ends; a deadline on the finalizer, which would interrupt the
  dispose; and `Page.close` waiting for the reply first, which reports a closed page as a timeout.

**An operation keeps a record, and its `Timeout` comes from it.** An operation notes facts as they happen: what it
observed, that its input or call may have reached the browser, that the browser confirmed it. Its `Timeout` takes its
phase from them, by the meanings `Deadline.Timeout` documents, and a wait inside it is bounded in one place, the
record's. An operation started inside another is a step of it, and adds itself to the enclosing record's `progress`
when it ends, moving the enclosing dispatch as far as its own went.

- **Why.** With helpers that each operation called by hand, every place an operation could fail chose its phase as
  a literal, which the compiler couldn't check: an evaluation that may still be running reported `resolving`, as if
  nothing had happened. Each wait chose its clock, so most waited on the fiber's, which `TestClock` replaces, and
  `progress` stayed empty on every failure but a launch's.
- **Rejected:** keeping the helpers with a check on how they map the deadline's failure, since phases would still be
  chosen by hand; the record as a parameter of the body, which would make the signature differ from `Effect.fn`'s and
  leave a helper unable to find the operation around it; and new phases for users' operations, since the five say
  where any operation stops and its steps say the rest.
- **A `Timeout` names the URL its operation was asked to load,** in its `url` field and its message, as Playwright's
  message does, read from the operation's `url.full` attribute and redacted by the diagnostics preset in force when
  the operation opens, as its span is. Why: someone reading a timed-out `goto` from a log needs to know which URL was
  loading. Rejected: the raw URL, which would carry credentials and query values past the preset; and leaving the
  URL to the span alone, which a log of the error doesn't show.

**Init scripts are ordered, not overridden.** A later script wins only a last-write-wins assignment. It can't undo an
earlier script's listeners, requests, captured references, or clock. So scripts are an explicitly ordered bundle per
world and document. Removing a script affects future documents only, and nothing that ran is rolled back.

**A document that keeps its blank window gets no second run of an init script.** Chromium and Firefox run init scripts
as they make a window, and some same-origin popups and iframes load their first document into the window of their
initial `about:blank`. Strider reports that as `initScripts.reusedWindow`: partial, rather than running the scripts
again. Rejected, on Chromium: evaluating them at `frameNavigated`, which the page's own script can beat; and a debugger
pause at each script's first statement, which costs a round trip a script and runs the init script twice in one window.

**Changing init scripts adds before it removes.** Chromium's and Firefox's protocols can't replace a registered script
in one step, and a document created between a removal and an add runs none of the scripts, bindings, routes, or clock
in force. So the replacement is added first, and the scripts keep a record in each document of which started, so a
document that runs both runs each once. Firefox runs its preload scripts in the order they were added, and takes one
off as it handles the removal, before it answers. So the old ones' removals are sent last to first: a document opened
partway finds the start of the old order left for the new ones to finish. They take turns, each sent once the one
before it is answered, for 40 ms in all, and those left are then sent together, so a slow answer doesn't leave a
script installed. The turns are there because Firefox on Linux holds an answer written straight after another until
the first is acknowledged, about 40 ms, unless a request arrives to carry the acknowledgment. On Chromium the record
is reached by an event whose name only the connection knows, which puts nothing on the page global; where a caller's
init script broke `CustomEvent` or `dispatchEvent`, a kept script can run twice, and code that wraps them can see the
name. A document opened while a script is being added may run it after scripts it would normally come before, which is
accepted, as the add has not returned. Rejected: sending the removal and the add without waiting, which still missed
documents; waiting for each removal's answer before sending the next, however long, where one slow answer left the
rest installed; sending all the removals together, where each held answer made a change about 40 ms slower; and one
browser script per declaration, which keeps a removal from touching the others but not their order, since Chromium
runs scripts in the order they were added, so a context's script or a clock declared later would mean adding the
others again.

**Every frame is resolved by its own document's engine, same-origin frames too.** Reaching into a same-origin iframe
from the parent's engine works only for same-origin frames, and a cross-site frame needs the per-document route
anyway. One path for both keeps locating independent of what a page's script can reach. Parent-frame clipping follows the same boundary: L1 reads visible iframe content bounds in each parent document and passes their intersection in child viewport coordinates to the target engine. Viewport scrolling uses geometric fragment presence and native intersection comparisons with ordinary and expanded scrollport margins for targets wholly clipped by ancestor scrollers, independently of coverage. Expansion affects scroll containers only, so non-scrollable clipping inside an unrelated scroller does not request scrolling. The same gate applies to routed iframes in their parent documents, across origins. Exposed fragment centres are recognized synchronously through the browser’s paint stack, including beneath overlays, probing first the centre of each fragment's part inside its scrollers' scrollports, then the fragment's own centre, so an element larger than its scroller, whose fragment centre lies outside the scrollport where it isn't painted, is recognized too; the scrollports only choose where to probe, and the hit test still decides. This avoids an observation window for already-reachable targets without changing pointer point selection. When observation is necessary, the target is resolved again afterwards and all readiness conditions run in one synchronous pass; replacements must start a new check. Observation is bounded by the round budget and a missing response never authorizes readiness. Ordinary scrollable targets must be reachable without a manual scroll, matching Playwright for the 1.0 parity goal: clipping is a scrolling condition, whereas overlay coverage is a pointer condition. Native intersection preserves positioned descendants that escape overflow ancestors without reconstructing CSS layout. A `display: contents` target has no box to observe, so its boxed children are observed themselves, and its text, which no observer can observe, through the nearest ancestor with a box: that holder's intersection bounds the text inside the holder's box, and only the holder's own clip of its content is applied by hand, its overflow per axis and, since Firefox's and WebKit's observers don't clip a target by its own `clip-path`, its `clip-path` by the hit test. The limits are that exception's, kept to these cases because an observer can't observe text or clip a target by its own box, and the alternative is rebuilding layout: text overflowing its holder's box is clipped only by the viewport and the holder's own overflow, not by the holder's ancestors; the holder's overflow under rotation or skew is taken from its bounding rect; under a holder's `clip-path`, a hit test probes the centre of each line's remaining part after the holder's native intersection and overflow clip, so a `pointer-events: none` holder hides its text, and where the browser's observer doesn't clip a target by its own `clip-path` (Firefox and WebKit) or a non-rectangular clip leaves that part's centre inside or outside the shape, that remaining part counts as wholly shown or wholly hidden; and scrolling text into view takes the unmeasured axis of a container that scrolls on one axis only from computed transforms, or as perpendicular where those do not give its drawn bounding rect, which misses a skew they do not show. Rejected: computing the target's whole clipping chain from overflow styles, which misses one-axis overflow, escaping positioned children, clip paths, and frames. An asynchronous observation crosses a rendering update and expires old stability evidence; the synchronous exposed-fragment path preserves safe same-frame reuse. The inViewport check alone controls scrolling, even when receivesPointer is disabled. A target the pointer check finds covered is scrolled by that check, not this one (A covered target is scrolled to another alignment, below). Rejected: treating coverage as a viewport condition, and requiring manual scrollIntoView for ordinary nested scrollers. With pointer checks enabled, the browser hit-tests fragment centres in order, and L1 selects the first reaching the target or a descendant and its iframe in every parent document. For a target other than a form field or editable element, the element that must be hit is its nearest enclosing `button`, `[role=button]`, `a`, or `[role=link]`, itself included, found in the flat tree through shadow roots and slots: the browser hands a click on a `pointer-events: none` descendant to that ancestor, as it does for a person. Playwright follows the same rule but searches only the light DOM, stopping at a shadow root; Strider departs from it there, since the browser hit-tests the flat tree and delivers a click on a slotted or shadow-root target to that button or link. Rejected: requiring the target itself, which refuses such a click until the deadline though the button receives it, and Playwright's light-DOM search, which refuses the same click across a shadow root or slot. If none reaches it locally, the first geometric candidate preserves local Covered; if all locally reachable candidates are blocked by parents, the first parent Covered is retained. Candidates are fresh on each round and under the input permit. This permits a later uncovered line when an earlier line is covered. Disabled pointer checks use the first geometric candidate without probing coverage; explicit offsets are never substituted. Parent candidate probes use each document’s engine across origins and processes. Rejected: restarting at the first child candidate after a parent rejects it, which never reaches an available later line, and carrying candidate coordinates across attempts or permit acquisition, which could reuse stale geometry. Rejected: inferring ancestor clipping from computed overflow and containing-block styles, which duplicates an incomplete layout model and misclassifies inline boxes, SVG, and top-layer elements. An explicit position's point is scrolled by measurement on the same ground: an ancestor with scrollable overflow counts only when scrolling it moves the point, the move gives its scale and direction on each axis, and the point is placed in the part of it the viewport and parent frames leave in view. A rotated or skewed scroller's offsets don't move the point along one page axis each, so where the move shows that, both offsets are measured against both page axes and solved together, at the cost of extra scrolls that an upright scroller never makes; refusing turned scrollers was rejected. Offsets that already exposed the point are kept, and goals are chosen on the page, where coverage and pointer delivery are: aligning at corners of the box's own coordinates was rejected, since a turned box can have its start, middle, and end all on one line under the same overlay. A scroll that brings the point no closer is put back. The viewport check's scroll of the point precedes stability sampling, since that scroll moves the box, so it doesn't spend a stability pass that the scroll would start over. With InViewport on, the point itself must lie inside the viewport and the parent frames' clip, tested as the scroll tests an exposed point, so a point no scroller brings into view, as on a fixed target partly off the screen, waits with `OutsideViewport` whether or not ReceivesPointer is on; the test is geometric, and coverage stays the pointer check's. Rejected: passing InViewport on the element's visible part alone, which answered Ready at an offscreen point with pointer checks off and left the browser to refuse the dispatched input. Each scroll target inside that visible interval `[low, high)` is placed at a whole pixel on the top-level page viewport grid (`page = local + origin`, using the accumulated ancestor iframe origins from L1's frame preparation where every frame on the way is only moved) whose frame-local coordinate `page - origin` stays inside `[low, high)` whenever one fits (trying `Math.round(pageGoal)`, `Math.floor`, `Math.ceil`, `rounded + 1`, `rounded - 1`, then falling back to the unrounded `goal`, with `end` clamped to `Math.max(low, high - 1)` for sub-pixel intervals), so browsers that keep sub-pixel scroll offsets and deliver pointer events at whole CSS pixels on the top-level page grid (Firefox) don't round a `.5` scroll target onto an adjacent CSS pixel and drift `offsetX`/`offsetY` by 1 px in odd-sized scrollports or fractionally positioned frames. Rejected: snapping on the child frame's local pixel grid alone (which maps a whole local pixel to a half page pixel inside a half-pixel iframe and drifts Firefox clicks by 1 px), leaving `.5` scroll targets unsnapped (which drifts clicks by 1 px in odd-sized viewports and scroll containers on Firefox), or rounding `scrollBy` deltas instead of the landing coordinate (which still leaves half-pixel targets unsnapped when the initial point is fractional). A point already exposed, in view with the target in the browser's paint stack there, is read first and tries no scroller, so an unrelated ancestor sees no `scroll` event. Rejected: choosing those scrollers by their overflow styles and sizing them by unscaled client boxes, which scrolls for a fixed target an ancestor doesn't move, and misplaces the point in a transformed scroller. Rejected: inspecting `window.parent` for same-origin frames, which would give cross-origin frames different pointer behavior, and selecting the first fragment before translating it, which can aim outside the page's visible viewport.

Bounding-box reads use the browser's axis-aligned rect in top-level viewport CSS pixels, composed through
frames, rather than reconstructing layout or original corners. Native frame conversion is used where
reliable. Stock Firefox has none, so it composes the 2D linear part of the transforms and zoom on a frame and its
ancestors and takes the translation from the browser's own bounding rect. It refuses, with a descriptive typed
Unsupported, only what that can't give: perspective or preserved 3D depth that takes the frame out of its plane, a motion
path with an automatic angle over a shape other than `path()`, at a corner of one, or at a distance other than a length, a percentage, or `calc()` of one of each,
and a composed size that the rect doesn't have. This isn't a layout solver: it reads each
element's computed transforms, never positions or sizes it would have to lay out, and checks the result against
the rect. Target camera clipping and motion paths retain the browser rect. Stock defaults remain unchanged, without
a launch-profile prerequisite. Rejected: refusing every turned frame, layout solvers, handwritten CSS grouping and
layout rules, original-corner accuracy as the rect contract, and enabling a page-visible native-quad preference for
unrelated contexts.

**A frame's place is a map, not a point.** Input, captures, and the visible part of a frame go through the frame's
plane, read with the same geometry as a bounding box, so a click lands in a scaled, turned, or zoomed frame. A frame
that is only moved costs no geometry read. Firefox takes a point sent to a frame's context as if CSS had moved no
frame between it and the outermost frame of its site, since a site shares a process whatever the origin, so pointer
input goes to that outermost frame, at the point mapped into it. Rejected: summing each frame's content-box origin,
which aims a transformed frame's input elsewhere; and sending to the frame's own context where nothing moved it, which
needs CSS movement to be detected, and a closed shadow root hides that.

**Stability measures from the current rectangle across the requested rendering updates.** The first rectangle is
sampled immediately; the following samples still require native rendering. Checks run again after acquiring the
input permit, so a queued action never uses the preliminary check's stale geometry or element.

- **Why.** Waiting for rendering before taking the baseline adds one frame to each of the two checks without
  adding a rendering update between samples. A changed rectangle or replacement element still resets stability.
- **Rejected:** skipping the check under the input permit, since another action may change the target
  while this one waits for the permit.

**Readiness waits for a drawn frame by default only for pointer actions.** Per-call `checks.rendered` keeps
pointer routing aligned with what was drawn, while fill and other non-pointer actions check current layout
immediately. Stability sampling, retry waits, and the check under the input permit remain independent. A frame
is no hydration guarantee; callers can wait for application readiness or opt one action into rendering. With
rendering disabled, timeouts retain readiness reasons rather than a no-frame hint. Rejected: a uniform default
on, which delays ready fills; a uniform default off, which risks pointer routing; and a suite-wide switch, which
hides the choice from the action that needs it.

**Any unqueued action that requires stability may reuse it within the same rendering frame.** Its preliminary check
returns a single-use token whenever `checks.stable > 0`. Under the input permit, the engine resolves the locator again
and checks every condition; only the stability wait can be reused, and only for the same element, rectangle, and
requested frame count. The next rendering update or another action attempt invalidates the token, and an attempt that
paused to draw an `overlay.actions` annotation withholds the token. The engine retains at most one such record.

- **Why.** Repeating the observation window for a target just observed to be stable adds two frames to every
  stability-checked action (`click`, `dblclick`, `tap`, `hover`, `dragTo`, `check`, `uncheck`, `scrollIntoView`, and
  actions with explicit `checks.stable`). Immediate revalidation retains that observation while checking the conditions
  that could have changed. Check and uncheck still read the initial state and confirm the result after input. A queued
  action or an annotated attempt always takes new samples; an expired token, moved target, or replacement also takes new
  samples.
- **Rejected:** limiting reuse to `click`, `check`, and `uncheck`, which left `dblclick`, `hover`, `tap`, `dragTo`, and
  `scrollIntoView` paying a duplicate two-frame wait; dropping the second check; sharing evidence across rendering
  updates; or treating matching rectangles on different elements as the same observation. Each of the latter can
  dispatch input using stale readiness. Moving the entire wait under the input permit would also block other actions
  while a target isn't ready.

**Stable covers the iframes around the element.** A box read in the element's own document doesn't change when an
iframe around it moves, so each iframe on the way is held to the same rule in the document that holds it. An action
watches it there: a reading before the element's checks takes its box as a baseline and samples it at the same number
of rendering updates without holding up its answer, and a later reading collects the result. That later reading is the
one that maps a point through the iframe, or one the round makes where it maps none, and a round that acts or arms a
guard in the page collects before it is sent when it has no earlier boxes to compare with. A watch counts rendering
updates only: two samples taken on a timer may have none between them and would call a moving iframe still. A round
with too few updates before its cap expires isn't ready, saying the page rendered no frame only where the element's
own check would. A watch that is gone counts as movement, and one that expires or is replaced cancels its frame
callback. A round with the stability token compares with the boxes the first round saw, each kept with its iframe's
identity, so another iframe in the same place starts over. A capture samples its iframes beside the element instead,
on the element's own rule, and carries the samples between rounds, so it leaves nothing in the page. Rejected:
sampling beside the element in an action's round, whose two answers arrive on the same rendering update, which stock
Firefox on Linux holds back for about 40 ms, and whose timer is wrong for input; sampling the iframes before the
element in every round, which adds their whole wait to every action in a frame; and comparing only the two readings,
which can fall within one rendering update.

**A value means the same on every backend.** Where backends measure differently, Strider measures once itself. HAR
timings are an example. Chromium, Firefox, and WebKit each time a response on their own base, so `wait` and `receive`
are measured on the library's monotonic clock. Recording each backend's own timings would make one HAR mean three
things.

**The page clock is a main-world shim, not Chromium's virtual time.** Virtual time exists only on Chromium, and it
stops rendering, which actionability's frame-based checks depend on. The library's isolated world keeps the real
timers and frames on every backend.

**The page clock's shim owns every timer in every mode.** A fixed or offset clock's timers are the shim's own, due
on a timeline of real time plus a skew it can move, and one real timer drives the earliest; a running clock's
animation frames wait on one real frame. That is what lets `adjust` and `setTime` move a running clock, `adjust` step
a fixed clock's timers, and `pauseAt` take a running clock's timers back into controlled time. Handing those modes'
timers to the browser was rejected: a real timer can't be moved or taken back, which made `resume` one-way and left
running clocks unmovable. A document restored from the back/forward cache takes what it missed in one jump, so each
timer that came due meanwhile fires once, an interval too, and reads the clock as it is now. Replaying every operation
was rejected: the list would grow for as long as the clock is installed, and one restore could run thousands of
callbacks.

**A page clock declares what moves it before sending it, and sends what stops or starts it before declaring.** A
step that moves the clock (`adjust`, `setTime`, and `pauseAt` on a paused one) can fire timers that open documents,
such as an iframe or a redirect. Declared first, such a document starts at the new time from its first script, ahead
of the page that opened it until the operation returns; declaring afterwards was rejected, since a redirected page
would load with a time earlier than the page it came from. A step that stops or starts the clock (`resume`, and the
pause that `pauseAt` makes of a running or fixed clock before it moves it) reaches the open documents first:
declaring takes time, in which their timers and frames would go on as they were, so a timer past the pause could
fire, and one waiting on a resume would read the wrong time. A document listed only after a step was sent is brought
to the timeline before the operation returns.

**A route's change can't set or remove a header the browser owns.** The Fetch standard's forbidden request headers,
such as `Cookie`, `Origin`, `Host`, `Trailer`, and any `Sec-` or `Proxy-` header, are the browser's to send, as a
page's script can't set them: a change to one is ignored without an error, as `Content-Length` already was, and the
request keeps the browser's value. A cookie a test needs goes in the context's cookie jar. Firefox attaches none of
its store's cookies to the headers a continue gives, so its adapter sends back the `Cookie` Firefox chose when the
request paused, which may be older than the store.

- **Rejected:** failing the decision, which would drop a route's other changes over a header Playwright ignores too;
  and Strider choosing Firefox's cookies itself from its store, which loses the request's credentials mode, `SameSite`,
  and partition eligibility, and sent cookies Firefox wouldn't.

**A challenge no route answers gets the server's response, in a context the library creates.** Headless, a
browser's own answer to an authentication challenge is a prompt nobody sees: headless Firefox waits on the prompt,
stock WebKit either waits on it or cancels the challenged navigation before the `401` commits, and Chromium fails a
navigation with `net::ERR_INVALID_AUTH_CREDENTIALS` and leaves a `fetch` waiting. A timeout that stands for a prompt
tells a test nothing it can act on, while the server's `401` page is what a visitor without credentials sees. So a
context the library creates pauses the challenges its backend can, and one no route answers is canceled: by default on
Firefox, and on Chromium only with `cancelChallenges`, since pausing its documents keeps request interception on
(Chromium's request interception, below).

- **Why only documents on Chromium.** Chromium asks about a challenge only for a request it paused as it started, so
  asking about a subresource's would pause every request, a round trip each: about 0.17 ms over a local pipe, and a
  network's over a remote endpoint. A navigation pays one.
- **Rejected:** leaving the browser's answer, which turns a missing route into a timeout; pausing every request on
  Chromium, for the cost above; and canceling challenges in contexts the library didn't create, where a person's
  browser shows its prompt.

**Chromium sent headers wait for attribution, not merely arrival.** CDP reuses a request id across redirects,
allows ExtraInfo before the corresponding main event, and does not emit ExtraInfo for every hop. A main request
followed by request ExtraInfo therefore cannot tell us whether those headers belong to that hop or to its
unannounced successor. Early headers wait in `ahead`; outstanding expectations in `owed` retain the hop and
phase, so a late report satisfies the earliest expectation for its phase without changing another hop's headers.
The redirect flag determines whether the preceding hop expects both phases; for a final network response,
`hasExtraInfo: true` registers both expectations and holds the response for its headers. A final response from
a cache, service worker, or route does not wait even if that flag is true, and uses the request event's headers
when sent headers have not already been reported. A failure assigns already-queued headers to the last hop, which stays eligible for late request headers, with
earlier redirect expectations taking precedence.
Correct attribution takes precedence over prompt publication for slow or outstanding Chromium requests.

The wait uses the operation's deadline. A hop's end, including failure or cancellation, or its page's removal
settles it promptly with the available sent headers, otherwise the request snapshot's headers. Page removal
need not produce a network terminal event, so it releases header waiters without inventing one. Code that awaits
`headersSent` before allowing the same response to proceed waits until its deadline; callers can instead let
the response proceed first or use the immediate snapshot with its possible omissions.

Rejected: eager publication followed by correction, because a caller can already have received another hop's
Cookie header; matching main-event headers or connection timestamps, because CDP supplies no reliable per-hop
match there before the response; and returning a provisional snapshot as definitive before termination, because
it can omit the network additions the caller requested. An earlier protocol hop identifier or presence flag
could remove the wait; current CDP does not supply one.

## The public API (L2)

**Decision types describe where they apply.** A dialog handler gets `Dialog.Pending`, whose shapes carry only
the decisions valid for that dialog: an alert can't be dismissed. A route decision's type, `Decision<in P>`, carries
the phases where it is valid. Contravariance allows a decision valid at more phases where fewer are required:
`Decision<Phase>` is assignable to `Decision<"request">`, while `Decision<"auth">` is not. With an explicit `phase`
option, a route handler must produce a decision compatible with that phase.

<a id="effectful-handler-decisions"></a>

**Handlers produce decisions through Effects.** Route's constructors and the decisions on `Dialog.Pending` and
`FileChooser.Pending` provide `Effect<Decision<…>>`, so a handler can return `Route.abort()` or `dialog.accept`
directly. A generator that does other work ends with `return yield* Route.abort()` to produce the decision rather
than another Effect. This keeps handlers consistent with Effect's own callbacks and removes the
`Effect.succeed(…)` wrapper from one-line handlers.

Rejected: allowing a handler to return either a plain decision or an Effect of one, because the union return is
unlike Effect's own callbacks; and making a decision itself an Effect, as `Exit` is, because that requires Effect's
internals. The decision remains a plain value produced by the Effect; `isDecision` checks that produced value.

**A wait is an `Effect`, not a `Deferred`.** See [conventions.md](conventions.md#a-wait-is-an-effect-not-a-deferred).

**Users' operations are kept as the library's are.** `Operation.fn` and `Operation.named` give a user's helper what a
click has: one deadline for everything inside, a span named for it, and a `Timeout` that says how far it got. The
maintainer: "If we add an Operation module, the user should be able to use it too."

- **What leaves an operation is its own `Timeout`.** One a step ran out with keeps the step's phase, history, and
  hint, which are true of the operation too; it takes the operation's name and budget, its steps as `progress`, and
  the furthest dispatch any step reached. Inside the body, a step's `Timeout` is still the step's. Rejected: the
  step's `Timeout` unchanged, which says neither that the operation was what timed out nor what it had done.
- **`named` is the primitive, `fn` the convenience.** Library members that are values, such as `page.title`, need
  an operation without a function, as `Effect.withSpan` sits beside `Effect.fn`. `fn` is documented as `named`
  around the body, with its pipeables around that, so a `Deadline.within` among them sets the deadline it reads.
- **Recording needs the operation.** `markSent`, `observe`, and `bound` require `Operation.Current`, which only `fn`
  and `named` provide, so recording outside an operation doesn't compile, and a helper that records says so in its
  requirements. The library reads it where it is optional, since its operations also run outside any user's.
- **Rejected:** keeping the module internal; `Deadline.fn`, since the record is more than a deadline; and a
  `step(name, effect)` combinator, since a step is an operation and `named` makes one.

**Locator positions follow Effect's collection indexes.** `nth(index)` counts from zero, and negative indexes
are out of range, as in Effect's Array and Chunk. `last` is a separate selection so a caller can still select the
end of a list. Both it and `first` match nothing on an empty list. Rejected: counting negative indexes from the
end, which makes the same index mean something different from Effect's collections, and rejecting `last`
along with negative indexing, which removes a useful selection.

**A CSS locator's combinators cross open shadow boundaries.** `>` and the descendant combinator step from a shadow
root's top-level element to its host, so `my-host > .child` and `section .child` find content in a host's shadow
tree, as Playwright's CSS engine does; `+` and `~` stay among the siblings of one tree, and a pseudo-class's argument
keeps the browser's own meaning within one tree. A list member that names `:scope` or `&` keeps the browser's
matching in each tree, since both mean the element a query runs from, which a compound tested on its own can't say.
The engine matches a selector's last compound in each root and tests the ones to its left with the browser's
`matches`, so each compound keeps the browser's grammar. Rejected: running
the whole selector natively in each root, which can't relate a host to its shadow content, so a selector written
across the boundary matches nothing; and a CSS parser of Strider's own, which would trail the browsers' grammar.

**Locator diagnostics preserve the selection the caller wrote.** The step model keeps `First`, `Last`, and
`Nth` separately, so errors and traces say `nth(0)`, `nth(-1)`, `first`, or `last` without guessing from an
index. Rejected: canonicalizing `nth(0)` to `first` and `nth(-1)` to `last`, which hides the call a user
needs to find and, for a negative index, would name a different selection.

**Options a caller writes carry no `_tag`.** A choice with no data is a string literal (`area: "fullPage"`,
`format: "jpeg"`); one with data is told apart by its keys (`area: { clip }` or `{ element }`, a cookie's
`scope: { url }` or `{ domain, path }`, a test's `attach({ trace })`), each member ruling out the others' keys with
`?: never` where a caller could write both, so the union stays exclusive. Outputs keep `_tag`, since a caller matches on them. Rejected: tagged objects, which made callers spell
`{ _tag: "FullPage" }` for a choice with nothing in it; and constructors (`Screenshot.fullPage`), which add a module
to import for plain data.

**A cookie set without `sameSite` leaves SameSite unset.** The browser then applies its own default, as it does
for a page's `document.cookie`, and `list` reports the cookie with no `sameSite` (WebKit, which stores it as Lax,
reports `"lax"`), so setting back what `list` reports, with `sameSite: Option.getOrUndefined(cookie.sameSite)`, gives the same cookie, as an omitted `expires`
gives back a session cookie. The browsers' defaults differ, so a caller who needs one SameSite on every browser
names it. Rejected: keeping Lax as the default and also accepting an `Option` to ask for unset, which gives the
field a second shape and makes a round trip pass the `Option` rather than the value `list` holds.

**Checked and selected are independent states.** The seven supported ARIA checkable roles share checked parsing across reads, expectations, filters, actions, and snapshots. ARIA keywords `true`, `false`, `mixed`, and `undefined` are recognized ASCII case-insensitively, without trimming. `mixed` is false on radio, menuitemradio, and switch; on checkbox, menuitemcheckbox, option, and treeitem it matches neither boolean filter and reads false for boolean reads and actions. Absent, empty, undefined, and unrecognized values read false on all seven roles, as Playwright reads them, so `check` on an option or treeitem without `aria-checked` clicks it and then requires `aria-checked="true"`, failing with `StateUnchanged` when the page doesn't set it. Snapshots mark checked for boolean true and `checked=mixed` for mixed. Keyword recognition follows HTML enumerated keyword matching without trimming; role-specific mixed behavior follows [WAI-ARIA checked](https://www.w3.org/TR/wai-aria-1.2/#aria-checked). Native checkbox/radio checked and indeterminate properties retain precedence; native options keep selected independent from checked. Rejected: refusing check and uncheck on an option or treeitem without a valid `aria-checked` before input, which keeps a click from changing the selection of an item that only toggles `aria-selected` but blocks widgets that set `aria-checked` only once an item is checked, while the click-then-verify failure is loud either way; mirroring Chromium's arbitrary-invalid-to-true accessibility mapping, which reads malformed markup as checked and is not evidence of cross-browser parity; treating mixed identically on all roles, which loses the two-state roles' false state; using selected as checked or suppressing checked snapshots on selectable roles, which conflates or hides independent states; one `mixed` snapshot marker whose meaning is read from the role, which loses a native indeterminate checkbox's checked state when its role is button. Snapshots mark `checked=mixed`, from the checked reader, and `pressed=mixed`, from the pressed reader, so ARIA patterns can state them; each comes from its own reader, and the role isn't used to tell them apart.

**Checking a label prefers its own checked state and clicks the label.** `check` and `uncheck` read the
selected element's own checked state first, preserving ARIA checkable labels even when an associated control has
a conflicting state. Only when the label has no checked state of its own do the before and after reads use the
browser's native label association. Pointer targeting, actionability, and
positions still belong to the selected label, so native activation decides whether the control changes; a prevented
activation yields `StateUnchanged`. Public `isChecked` and checked expectations read the same way: the selected
element's own checked state, or else the control a label stands for, as every state read does.
Rejected: always preferring the associated control, which changes existing ARIA label behavior; refusing labels,
which prevents normal label activation; redirecting the pointer to the control, which
changes the requested target and coordinates; and keeping checked reads on the selected element, which made a
label's checked state readable through check but not through isChecked.

## Agents

**Page-provided tools (WebMCP) are designed, and built once a browser ships the API.** A page registers tools with
`navigator.modelContext.registerTool`, and only the browser lists them. The design is a main-world init script that
wraps `registerTool` and `unregisterTool` before the page's scripts run. `Page.modelTools` is a watchable of the
tools. `BrowserToolkit` gains `pageTools` and `callPageTool`, which checks the model's arguments against the tool's
input schema and marks every result as the page's untrusted input.

**CLI segments declare their argument schema before running.** A default export is `Segment.make(schema, run)`:
the CLI parses `--arg` strings and JSON files, decodes them with the schema, and only then invokes the callback
with the decoded type. This makes malformed inputs fail before browser actions and removes the need to generate
a source file per payload. A plain Effect default export is rejected with a migration hint, keeping one segment
contract. Return values use evaluation's serialization rules; JSON adds explicit type tags where JSON alone loses
information. Plain output bounds its preview, while JSON preserves the complete captured result. Strict capture
masks arbitrary returned data as a whole: a value no longer identifies the editable field it came from, so applying
snapshot-text masking alone would let a segment expose that field. Page handles retain their names and IDs.

**The CLI and the toolkit press chords; the library takes modifiers as an option.** A tool's `press` takes one
string, which agents and Playwright users write as `Modifier+Key` (`Meta+k`, `Control+Shift+P`), so the toolkit reads
every part but the last as one of the library's modifiers, `Alt`, `Control`, `Meta`, or `Shift`, and a `+` with
nothing before it as the key. `Keyboard.press` and `Locator.press` keep `{ modifiers }`, so a key has one spelling
in code, and exported tests replay a chord with it. Rejected: a `--modifiers` flag beside the chord, which writes one
press two ways; chords in the library too, which parses strings where the type already names the modifiers; and
`ControlOrMeta` or aliases such as `Ctrl` and `Cmd`, which would need a platform-dependent default the library
doesn't have, or a second name for a modifier. They are refused as `InvalidInput`, naming the four.

**The agent tools' navigations wait for the parsed document; `Page.goto` returns at commit.** `newPage` and `goto`
in the toolkit, which the CLI and `strider mcp` share, wait for `domContentLoaded` unless their `waitUntil` says
otherwise, and `find` reads the page on every call. Agents run commands back to back and read an empty result as
"not on the page", not "not yet"; parsed HTML is the first point at which the document's own content is in the tree,
so a snapshot straight after sees it, while what a script adds later stays `expect`'s to wait for. The exported test
writes the same `waitUntil`, so a replay waits as the session did. Rejected: `commit`, the library's default, which
returns before the content is parsed, so the first snapshot can come back empty; and `load`, which also waits on
images, fonts, and slow third-party resources that a snapshot doesn't need. `Page.goto` keeps `commit`, since a program states what it waits for.

**The `strider` client loads Effect, and talks to its session's daemon through one `effect/rpc` group.** Each caller,
the command, `strider mcp`, `strider sessions`, and `start --fork`, uses the same RPC client over the session's Unix
socket, so what crosses it is a Schema: a command's output and exit code, a tool call's parameters and result, the
session's description. Interrupting a call interrupts the command in the daemon, which is what Ctrl-C and an MCP
client's cancellation need. A forwarded command loads only the client, about 175 ms, against about 45 ms for the
Effect-free client it replaced. Rejected: keeping that client, a hand-written JSON-lines protocol with an untyped
parse at each end and a second, Effect-based copy of it for `strider mcp`, `sessions`, and `--fork`; its saving
didn't pay for two protocols.

## Testing

**`Browser.layerTest` emulates no DOM.** A fake browser with a DOM would be a second engine to keep honest, and real
browsers are cheap to launch.

**The scheduled integration run guards Strider's own rules.** Each case tests a rule of Strider's code, or a bug that
escaped once, as Strider's own test on every backend, within the run's time goals, and only that run decides a
release. Ports of Playwright's and Puppeteer's suites measure parity and find bugs: they run apart, on request, and
what they find comes in as a native test of the rule it broke. Rejected: running the ports each night, which would turn
the run into a parity scoreboard whose flakes and runtime block releases on behavior Strider doesn't claim; and copying
ported cases in, which brings upstream code, and the assumptions of another implementation, into Strider's tests.


## Document observation and delayed attribution

A browser can report an error document before a navigation command reply supplies its identity.
Document observation is immediate, with explicit `UnattributedErrorPage` provenance when ownership is unknown.
Only unresolved terminal correlation waits for command replies; later starts, commits, readiness, requests, and
downloads proceed in receive order. Their handlers must see the same current navigation and document state.

Use `NavigationEnded`'s `Failed.errorDocument` to associate the original document when its outcome is still pending.
That relationship cannot add a document to a `Failed(None)` already published: another `NavigationEnded` would
produce a second outcome, and mutating the first would change a fact its consumers already saw. Only that case
uses `ErrorDocumentAttributed`, an immutable relationship naming the original document and the ended navigation.
The L1 fold does not derive document lifecycle state from that relationship. Its document and readiness state
already came from observation; the relationship must not reopen or replace anything.

Rejected: guessing ownership from a matching live reservation, because identical event prefixes can have different
command replies; holding every navigation event, because downloads and network consumers must observe starts at
once; delaying or replaying a document commit until attribution, because it would restore an old document after a
newer commit and reset readiness; and mutating published provenance or publishing a second outcome. Command-scoped
correlation is released on completion or interruption, and all correlation state is cleared on navigable removal.
The one retained completed failure is not a live reservation and is cleared when its document arrives or a normal
commit supersedes it after outstanding correlation finishes. No public operation or policy is added.

BiDi wire navigation identities do not alone prove logical supersession. Firefox can restart a navigation under
another identity that sends no document request of its own and commits the first identity's response, as after a
delayed load of the current document or over an interrupted load. A later start for the same destination, while one
navigation is active with its document request, not aborted, and no competing reservation, is that navigation
restarted: correlate it with the active logical navigation. A distinct document request for the new identity
separates the navigations, since a real second navigation fetches its own document, even when Firefox sends that
request before the identity's start; command reservations always retain their separate ownership. This keeps
request, commit and terminal outcome consistent without delaying observations. A load stamped no later than a start
of the identity it names belongs to the document before that start, since Firefox's timestamps are whole
milliseconds. Starts older than an observed start or commit cannot supersede it. Release live aliases with their
navigation's terminal correlation; document readiness keeps the correlated start bounds for the document's lifetime,
and the retained completed failure keeps its identities until attribution. A `navigationFailed` with no cause of its
own (no fetch error but an abort, 204 or 205, download, or navigate command waiting) is not by itself the end of a
navigation, since Firefox also sends it just before it names the navigation that interrupted this one. The
navigation stays open while one evaluation is asked of the page, whose answer comes after any start the page had
already sent: with none, it failed. One that started supersedes it at once if a command started it or the first sent
no document request or had it dropped, and otherwise once the first's request is dropped or the second commits or
ends. Until then the first may restart, as its URL starting again after the second was interrupted too, which
supersedes the second once the first ends. The restart is provisional: a distinct document request for the new
identity undoes it. A dropped request is one Firefox aborted, or failed as
`NS_ERROR_DOCUMENT_LOAD_LISTENER_NO_PARENT_CHANNEL`, as it does a document response its page no longer has a channel
for. It is no load failure, and Firefox may send nothing more for it, as after `window.stop()`, so once the navigation's
command, if it has one, has been answered with an error, or at once if it has succeeded or there is none, the page is
asked in the same way, and with none started it failed, with the command's error or else the request's. An abort is no
cause either, since Firefox can send it before the failure of a navigation that another
replaces; it only rules out a restart, which would reuse the request. While two overlap, Firefox can label one's
document request with the other's identity, so a request for the other's destination and not its own is the other's.
Rejected: treating every new wire identity as
supersession, matching destinations alone, requiring one trigger of the restart (a delayed load) as evidence for it,
and using response status, retries or longer deadlines to hide the error.

Nor does a navigation command's error prove that its navigation failed. Firefox can send the command's document
request before starting its navigation, labeled with another navigation in flight that isn't going there, and then
fail the command. The command keeps that request and stays open: its navigation takes the request as it starts, or
ends superseded by a navigation that is ahead of it, or failed with the request's own error, or with the command's
error once the page shows that nothing replaced the other. It ends at its request's failure without waiting for an
error page, since Firefox may send none. Its request was sent before the navigation it shares an identity with could
be replaced, so a command holding one is not a command waiting to start that supersedes another. Failing it at the
error reply was rejected, since Firefox then loads the page.

A commit with no start can also be an earlier load's, so the identity alone doesn't say whose it is: Firefox
registers a `navigate` or `reload` command's identity before its load starts, so the load the command replaces can
still commit its document under it. Where Strider has such a load to account for, the commit takes neither the
identity nor the command. Firefox keeps one navigation per tab, and labels every start with a command's registered
identity until that navigation finishes or a later command replaces it, so a start under another identity settles the
command: it goes with the command or supersedes it. Firefox can also drop the command's load for the earlier document.
That document's `load` alone doesn't prove it, since Firefox can commit and load it and still start a reload, so the
page is then asked whether a start is coming, and asked twice, since a reload first asks Firefox's parent process
about session history. Rejected: telling a waiting command's start by its URL alone; reading every commit with no
start as an earlier load's, since a command whose identity does commit with none would wait out its deadline; reading
the earlier document's `load` as proof of a drop; and retries, timers, or longer deadlines.

The replaced load's document can also commit under the identity once the command's navigation has started. A
document can't commit before its response starts, so a commit at the replaced load's URL is that load's where the
command never went there or its request, which an `http(s)` URL takes, has no response yet, and the command stays
open for its own. A 401 or 407 that credentials may still answer is not that response, nor is one a route still holds.
Several loads can have replaced one another, so each navigation keeps the one it took over from until it commits.
Rejected: taking the commit as the command's, which ends it on the page it replaced; superseding the command there,
since Firefox goes on to load it; waiting for a new start to show that, since Firefox can commit the command's document
under the same identity with none; and remembering only the last load replaced.

A failed BiDi navigation with its `navigate` or `reload` command unanswered ends when Firefox has finished it, not
at its document request's `network.fetchError`: at its error page's commit under its own identity, at
`navigationFailed`, or at the command's reply. Firefox still loads the error page after the fetch error, so a
navigation sent at the fetch error races that error page, which Firefox can then commit under the new navigation's
identity instead of the new document. A navigation with no command ends at the fetch error, since Firefox may send
nothing after it, as for a request a route failed or a redirect to a scheme it shows no error page for. Firefox may
still commit the earlier navigation's error page under an overlapping navigation's identity, when a user's
navigation overlaps one Firefox hasn't finished; that identity stays pending for its own document, but one whose
own document request was aborted gets nothing more, so its command's failure ends it with that failure.
Rejected: ending every failed navigation at the fetch error and waiting before the next command, which hides the
race behind a delay; waiting for a later signal with no command, which leaves those failures to their deadline;
and taking the overlapping navigation's commit as its own outcome, which loses its own document when Firefox commits
it next.



## Chromium viewport restoration as bounded cleanup

CDP viewport release explicitly waits for the original renderer dimensions after clearing emulation.
Chromium can acknowledge clearing device metrics before its native-view resize reaches the renderer: immediate
release reproduced a successful clear followed by the overridden width. A clear reply alone cannot implement the
restoration contract. Each target attempts to record its original width and height before its first viewport override; nested
and replacement registrations retain those dimensions until the last override has been cleared and restored.
A page with no opener that is paused for the debugger when it attaches, while a viewport is already in force,
queues its reading of `innerWidth`, `innerHeight`, `screen.width`, and `screen.height` in its main world before the override, and nothing is awaited
before it resumes. It reads what the restore compares, because the layout viewport's client size leaves out a
scrollbar and at a fractional device scale rounds 1 px away, so a page back at its size would never match. The main
world is read because no page script has run there before the page resumes. A renderer that answers the reading
only after the override applies, as the headless shell does, shows the override in its size or its screen: a
desktop override sets the size, and a mobile one lays the page out at another size but reports the override as the
screen. So a reading whose size or screen equals the override's width and height, or one that fails, leaves the
dimensions unknown, and the restore clears the override and warns without waiting. The cost is that a page whose
own size, or whose own screen, equals the viewport's is not confirmed.
A page given its viewport later, or one attached already running, as on connecting to a browser, is measured in the
measurement world before its first override, as any other target is. Rejected: awaiting the measurement before the
override and the resume, which costs every page opened under a viewport a renderer round trip before it starts,
the common path; queuing `Page.getLayoutMetrics`, which measures the layout viewport rather than what the restore
compares; and comparing the layout viewport at the restore instead, which a scrollbar on the released page breaks.
While an override remains, release reapplies the current effective override. Per-target serialization recomputes
that effective override when the command runs, including when registrations are released out of order.

The viewport is applied, measured and cleared on top-level page targets only. Chromium refuses the commands on an
out-of-process iframe's target, whose size comes from its frame in the parent page, and an iframe waiting for the debugger
resumes only after its setup, so a measurement there waits for a reply the paused renderer can't send.

A page with an opener never takes its own first measurement as its original dimensions. Chromium starts a tab's
renderer at its opener's layout, which is the override's while the opener emulates a viewport, and lays it out at
its window's size only once the override is cleared, so a popup's gate can measure a size it never returns to, and
its restore would wait for it. Only a page of its window says what that size is. A window that `window.open` opens
as a popup holds no tabs, so a popup that shares its window, read with `Browser.getWindowForTarget` while it waits
for the debugger and kept for each page, with another page of its context that has recorded dimensions is a tab,
and takes them, since tabs in one window have one size. Any other popup's dimensions are unknown: one alone in its
window, beside no page with recorded dimensions, or whose window can't be read. Its release clears the override and
warns that the restore could not be verified, without waiting. The cost is that a `window.open` popup window, such
as a sign-in flow's, open when a viewport is released is no longer confirmed, though it measures its own size.
Rejected: taking the size after the clear as the baseline, which would confirm without the renderer having taken
the original size; keeping a popup's first measurement when it's alone in its window, which a tab opened alone in a
new window breaks; comparing that measurement with the configured viewport to detect an inherited size, which mobile
emulation breaks by laying the page out at another size; telling a popup window from a tab by window bounds, whose
platform chrome differs; reading the window's type from `Page.windowOpen`'s features alone, which aren't tied to the
target they open (the next paragraph confirms them by the popup's window); and skipping a removed context's restore,
which would leave a released `context.emulate` waiting on the same popup.

A popup whose opener asked `window.open` for a width and a height gets that size, not its context's viewport:
Chromium sizes the popup's window from the call's `width` and `height` (or `innerWidth` and `innerHeight`), and its
override is set to them, with the context's scale and `mobile`. A call naming one side only leaves the window at its
default size, so it counts for nothing, as Playwright applies features only when both are given. `Page.windowOpen`
reports the features on the opener's page or out-of-process frame session before the popup attaches but names no
target, and arrives for a call the browser blocks too, so each owning page keeps its calls' sizes in order, and at
its gate a popup in a window other than
its opener's takes the oldest that its window's bounds confirm (`Browser.getWindowForTarget`: the asked width, and
the asked height plus the headless window's measured frame — 34 px on Linux headless Chromium 155 and 62 px on macOS
headless Chrome for Testing 155, chosen from `Browser.getVersion`'s user agent), dropping the older ones. Headed
windows and unmeasured platforms skip recording and confirmation altogether and take the context's viewport. A tab
in its opener's window, a popup whose window confirms none, as one the browser clamped to the screen, or one whose
own or live opener's window can't be read, also takes the context's viewport. The
confirmed size is kept on the popup whether or not its context has a viewport at its gate, so a viewport the context
declares later leaves it too. A viewport declared on the popup itself still sizes it. Firefox keeps the context's
viewport for such a popup, since WebDriver BiDi reports no features. Rejected: taking the opener's oldest call by order
alone, which a blocked call shifts onto the next popup; checking only that the popup has a window of its own, which
can't tell two popup windows apart; leaving the popup's size to its window alone, which comes out a pixel short of the
asked height on Chromium and far from it in headless Firefox; and telling a sized popup on Firefox by its hidden
location bar, which also hides for a popup opened with features but no size, and whose window's own size is wrong
anyway.

Apart from that queued reading, which runs in the main world before any page script can, measure in the named
`__strider_viewport` isolated world for the target's main frame, as the restore and a page already running do,
passing the returned execution context id explicitly to `Runtime.evaluate`. Create or retrieve that world for each
measurement rather than caching an execution context across navigation. Main-world lexical bindings and numeric
or nonnumeric shadows must not supply the baseline. Missing, rejected, or nonfinite measurements do not prevent
sending the viewport command. Record an explicit unknown baseline on the first unsuccessful attempt; do not
recapture after emulation has started, even across nested/replaced overrides or an unverifiable clear. Final release
still sends clear, then warns if the original size is unknown, without claiming verification. A clear that fails
because the session ended stays quiet. A successfully verified clear releases the saved known baseline.

A native window resize during emulation can make the saved original size stale. Navigation can reject a measurement
or replace a renderer without the resize event the wait needs. Such cases warn or reach the cleanup deadline;
there is no retry or promise to track external window resizing, and an unknown baseline persists for the target's
remaining lifetime. This policy preserves viewport application when verification is unavailable.

Subscribe to resize events before clearing, measure immediately after its reply, and remeasure on resize until the
original dimensions return. There is no sleep, polling timer, or command retry. Cleanup runs detached from the
expired operation with its own `Deadline.DefaultBudget` (30 seconds by default), measured on the browser clock.
The bound includes acquiring the target's viewport lock, the clear reply, and the restoration observation. A hidden
page or absent compositor frame cannot hold cleanup indefinitely: at the deadline the subscription and pending
reply wait are released, a warning records the incomplete restoration, and scope cleanup continues. Session end
also closes the wait and is quiet. The original dimensions remain recorded after incomplete restoration so a
later override does not mistake stale dimensions for the native viewport.

A context the library created and removes as its scope closes skips releasing the overrides it holds for its life,
its emulation and its focus emulation, as it skips its file chooser, challenge, credential and download
declarations: the removal follows, so nothing can observe the restore, and the wait is the one cleanup that can
last its whole budget, on a renderer blocked by a script or whose size never matches its recorded baseline. If the
browser refuses the removal, those overrides are released after all. A context handed off and left open, and an
`emulate` registration released with its own scope, still restore and wait. Rejected: restoring on close with a
shorter bound, which still spends it on every close that cannot be confirmed and warns for a page about to go.

Rejected: `dontSetVisibleSize: true`. It passed restoration and viewport/full-page capture checks, but Chromium
screencast frames remained at the native 780x493 instead of an overridden 640x480. Keeping native resizing preserves
that existing rendering behavior. The bounded wait accepts that a hidden page might not complete restoration;
that exception is explicit and warns, rather than silently changing the surface size or waiting indefinitely.

Release errors are handled per target and per download context. A quiet ended session cannot cancel another
target's restore or hide its rejection. Other protocol failures and restoration deadlines warn without failing
scope cleanup. Capture checks cover dimensions and pixels beyond the native view and at the full page's far edge;
screencast coverage checks overridden frame dimensions. This closes the reproduced ordering gap; it does not
establish the cause of the earlier unrecorded failure.

## Launched WebKit verifies its inspector listener through Linux procfs

A connection to a selected port is not evidence that the child started its inspector. In the traced
failure another MiniBrowser accepted the connection before the child reported its failed bind. Starting an
Automation session on that connection could interfere with someone else's browser.

Launched WebKit therefore requires Linux with readable child procfs. Before connecting, the exact spawned PID must
hold the loopback LISTEN socket inode; after connecting, it must still hold the same listener and be running before
any inspector write. The stock inspector binds exclusively, so retaining the same listener across connection
establishment excludes a different server accepting that connection. A wrapper must exec MiniBrowser, not merely
fork it. We do not search descendants or fall back when the proof is unavailable. Refusal explains why and directs
the caller to attach to an externally managed inspector HTTP endpoint. The descriptors are read only once the
namespace's table shows a listener on the port, because the first read of a live child's descriptors after it was spawned was
seen denied, and never on later reads. If no listener appears on the selected port, the TCP table remains readable, and no child exit is observed before the deadline, launch ends at its deadline with the operation's `Deadline.Timeout`, without reading descriptors. A procfs read failure, including permission
errors, can precede the child exit event, so it stops ownership attempts and closes any rejected connection before
waiting for the actual event within the remaining launch deadline. No later collision report restarts ownership
attempts. If no exit is observed, `ConnectionFailed` retains the original access error and uses `stage: "refused"`.
This deliberately allows a genuine access refusal to take the rest of the launch budget; it does not use a fixed
grace period or guess the child's state from another kernel file. A process still starting at the deadline of the
operation that starts it (`Browser.launch`, or `newContext` for a later context) fails with that operation's
`Deadline.Timeout`, with the startup stages it reached.

Stderr ending alone is not an exit; a live child may still start successfully. An observed exit retains
`ProcessExited` with its exit code when available; the code can be absent, such as for a signal. Stderr contains
only what was collected within the same launch deadline, since descendants may hold it open. Exits before ownership
also explain that wrappers must exec MiniBrowser and name attach, without assuming every exit was caused by a fork.
Attach keeps its existing requirements. The existing deadline, 100 ms polling, and five reported-collision attempts
remain the policy.

Rejected: checking port availability then releasing it (another process can bind in the gap), a launch mutex
(other processes do not participate), delaying for stderr (there is no bounded time that proves success), and
checking ownership only after connecting (a replacement listener could then be mistaken for the connected server).
Pinned WebKitGTK's launch interface accepts only a fixed nonzero IP port, with no success acknowledgement or
inherited listener, so a private Unix socket and socket activation are not available. A portable ownership service
or native helper would need another design and dependency; the owner approved the narrower Linux procfs requirement
for launched WebKit. Procfs inaccessible under a sandbox is a refusal, not permission to write to an unknown server.

## Confirm stock WebKit viewport requests against the renderer

Stock WebKit sizes a native window. Its reply can follow a native target-size wait that expired, and renderer
geometry updates are asynchronous. A successful command therefore needs an observed match, not an assumption
that the reply is a completion fence. Confirm immediately and on resize events through Automation, with a
browser-enforced default limit of five seconds capped by the operation deadline, and one final measurement at
that confirmation limit. Report `Reason.ViewportMismatch` with numeric requested and actual dimensions if the
target was not observed. This does not assert permanent inability or prevent a later window-manager change.

A launched WebKitGTK MiniBrowser's viewport is its window, so it can't be narrower than the window's minimum width or
taller than the display it opens on leaves room for. The height limit is the display's, not WebKit's, so a larger
display raises it. Creating a page or declaring its viewport with a size outside those bounds fails with the requested
and the measured sizes, so a layout test learns that the size was clamped instead of passing at one nobody asked for.
For explicit viewport requests, rejecting a clamped size keeps layout tests from proceeding at an unintended
size. Honoring arbitrary sizes would require a patched build (Principles: Strider drives stock browsers).

Pair a page before applying its explicit override. Confirm defaults on pages created by an operation; close a
failed page before returning the failure. Pair a popup with a declared viewport as it is discovered and attempt
confirmation before using the window. Retry once if the document navigates. Log a warning if confirmation fails
because there is no creation operation to fail. Waiting for the first subsequent Automation command would let
inspector operations observe the default window size. A synchronous read by the opener can still see 0 by 0
before GTK realizes the window. Restore failed overrides under a detached five-second cleanup
budget, and expose failed rollback alongside the initiating failure rather than claiming the old size was restored.
Reserve the last second of this shared budget for a final measurement, including when multiple pages restore at
once. Nested cleanup cannot extend it. Ordinary release retains non-failing teardown: confirmed gone resources need
nothing, and other release errors are warnings rather than restoration claims. Callback disposal likewise preserves
the primary result, ignoring vanished windows and logging other failures. Failed-creation cleanup prefers the page
paired to its Automation handle and waits only for that page, independent of popup labels, unrelated popups, or
other pending creations. Without a pairing it waits for newly observed non-popup candidates within the same bound.
Popup labels come from the pending creation count: a popup arriving first can consume that count and leave the
actual created page labelled as a popup. If an unpaired popup-labelled candidate remains, cleanup reports identity
ambiguity rather than waiting for that popup or claiming the failed page was removed. An unrelated page wrongly
labelled as a creation can still exhaust the bounded wait when no pairing exists. Concurrent unpaired creations
and a creation count whose announcement never arrives remain ambiguous; no identity is guessed from those labels.
Context-wide restoration is fail-fast: a non-gone failure can interrupt sibling restoration, and the rollback
failure or release warning does not claim that every sibling was restored.

Rejected: treating the resize reply or an arbitrary number of frames as completion; polling or resending the
resize; using screen dimensions as a universal preflight limit across window managers; reporting `Unsupported`
for a bounded observation; and enlarging the test display without retaining the constrained-display regression.

**CLI HTTP attachment identifies the server before choosing a layer.** One `/json/version` response supplies
validated Chromium discovery or the exact `WebKitInspectorHTTPServer` Server-header product token, which the
pinned inspector sends even on a 404 and with no targets. The discovered Chromium WebSocket is reused, avoiding
a second discovery request. Startup bounds this probe to five seconds and Chromium's body to 64 KiB, rejects
redirects, and reports unsupported responses or failures. The selected backend remains in the session and its
exported tests. A new protocol flag would duplicate information these servers already provide; HTML matching
would trust page titles controlled by a site, and treating any 404 as WebKit would misclassify unrelated servers.
Proxies removing the inspector identity are rejected rather than guessed. This detects compatibility, not server
authenticity. An attached inspector uses scoped control of its existing default context, rather than
creating a context the inspector cannot supply. Startup state and viewport defaults are rejected in this mode;
existing tabs remain available for explicit control, and stopping releases control without closing them. The
session keeps the supplied endpoint, and an exported test connects to it too, reading it from a variable when it may
hold a credential or came from a variable (`--attach-env`); the discovered socket is connection state for this startup alone, since Chromium's browser socket
identity changes when the browser restarts. Every exported attachment supplies
its required WebSocket constructor.

Shared-context tabs are listed as held pages only while explicitly controlled. Digest subscriptions in this mode
belong to each controlled page's scope, including waits for failed requests, instead of the shared context: the
fold publishes context events for uncontrolled tabs too. Subscriptions start at control without replaying history
and stop at release, covering page events and workers attributable to that page. Context-wide digest subscriptions
remain appropriate for sessions with their own context. Filtering the context stream only when draining it could
admit events queued before control or after release; page scopes enforce the same lifetime as control.

## Capture invalidation on document replacement

Chromium 155.0.8059.79 left every forced capture/navigation overlap unanswered in the recorded fixture: 11 raw CDP and 16 Playwright captures, with all eight no-navigation controls completing. The destination committed within about 4–7 ms. Source inspection supports an originating-widget callback lifetime gap, but does not dynamically prove the exact lost callback. The unrecorded October 29 sightings have no traffic establishing this cause.

Firefox 158.0 rejects `browsingContext.captureScreenshot` with `unknown error` ("Unable to capture screenshot", or its own rect code finding `documentElement` null) when the page commits a document after the command is sent: in 8 rejections over 10 runs of a page navigating to itself, each had a `navigationCommitted` and a new realm on that context before the reply, with the document and viewport origins alike. Captures that returned an image in those runs had commits land during them too, so an image says nothing of which document Firefox painted. Firefox sends no `navigationStarted` for a page's own same-URL navigations, so the binding follows the committed document, not navigation ids.

Bind Chromium and Firefox `page.screenshot` to the current main document before L1 geometry preparation, register without a subscription gap, and recheck before native dispatch. A committed replacement before a terminal native capture reply fails with `Page.CaptureInvalidated`, carrying old and replacement document IDs. Reply receipt, rather than completion of decoding, decides precedence against replacement; receive sequence accounts for document events still queued in the event worker. Same-URL reload qualifies; same-document navigation and canceled provisional navigation do not. Preserve already terminal closure/crash and deadline failures and remove the binding on every exit.

The policy applies to `page.screenshot`; trace screenshot collection is outside this contract. This policy cannot cancel the browser's pending command or prove temporary capture settings were restored. The pinned Chromium 155.0.8059.79 regression explicitly captures again immediately after invalidation and observes replacement pixels at 1100×1000, without waiting for load, repair, or retry. That successful observation is no general repair or completion guarantee. Keep stock WebKit unchanged; a subframe-only change or a hang without a committed main-document replacement remains bounded by the existing deadline.

Rejected: retaining a 30-second wait for this observed race; retrying or returning replacement-document pixels; waiting for destination load; increasing deadlines; silently restoring viewport or browser state without evidence that this repairs the pending native work; reusing `NavigationSuperseded`, which describes a navigation operation; and, on Firefox, replacing only its rejections while returning whatever image it sends. The upstream report remains independent of the workaround and is not posted externally.

## Screenshot animations restore on a best-effort bound

`page.screenshot({ animations: "disabled" })` stops animations through the engine in every document of the page, and its release asks each of those documents to resume them on every exit, success, failure, timeout, or interruption, apart from the operation's deadline. Before the capture, the engine walks each document an animation frame at a time, finishing or cancelling what is playing, until a walk finds nothing playing and no new shadow root, within the operation's deadline, so what an end event's handler starts or plays again is stopped too. Each resumption is bounded at 5 seconds on the browser's clock, all at once, so cleanup adds at most 5 seconds to the capture, and a failure or an unanswered resumption is ignored, leaving that document's animations stopped. Before the capture, each stopped document counts the child frames it needs stopped, a cross-origin one or a same-origin one with animations, and the capture waits within its deadline for the browser to report a document for that many, so a frame an end event's handler adds is stopped too. A document keeps one record of the captures holding its animations stopped, so overlapping captures share it and the last to finish plays them again.

Rejected: an unbounded resumption, which lets a page that stops answering after the capture hold its release, and an interruption, forever; failing the capture when the resumption fails, which would discard a capture the page already gave for cleanup it can't guarantee; keeping each capture's cancelled animations apart, which let the first of two overlapping captures play what the second was still capturing; serializing captures of a page, which would make one capture wait on another for no reason the browser imposes; and counting every child frame (`window.length`), which made a frame still loading, which has no document on Chromium and WebKit until it commits, hold every capture to its deadline.

## An element capture waits for its element to be visible and still

`page.screenshot({ area: { element } })` waits, within its deadline, for the element to be visible, its own box with a positive width and height (so a `display: contents` element, which has none, never passes on what its content shows), and its box, and that of each iframe around it, to hold still across 2 animation frames, then captures the box the passing check measured, as Playwright's element screenshot does: a capture of an element just shown, or still moving, gave a different image on each browser (hidden, mid-move, refused as empty on Firefox, or transparent on WebKit). `checks: { visible, stable }` turns either wait off, and with both off the box is read once, as it is; a locator that matches nothing then fails at once with `NoMatch`, and otherwise waits, since nothing is visible yet. The capture scrolls nothing, as a clip is captured off-screen without scrolling, and a `ReadonlyPage` can capture. A document that renders no frame, as Chromium's and Firefox's out-of-view cross-site iframes and a page in the background, still runs its timers, which can move the element, so a capture waits 100 ms for each frame at most and then samples the box on a timer, each sample a full 100 ms after the last, even across rounds of checks; each round answers its samples and the capture sends them with the next, the element's and each iframe's, so a timer the browser throttles still adds up while the page keeps nothing between rounds; samples of another element, or from a document since replaced, are ignored; a box that keeps changing times out as not stable. Actions keep refusing a page that renders nothing, since their input needs it rendered.

Rejected: measuring now, which a capture did before, and which made visual tests flaky per browser; Playwright's wait with no way to turn it off, which leaves no way to capture an element mid-transition; scrolling each iframe on the way into view, as actions do, which moves a page the caller may only read and departs from capturing off-screen areas without scrolling; passing `stable` at once when the document renders nothing, since its timers can still move the element; and keeping the samples in the page between rounds, since they belong to the capture: the page would have to be told when each capture ends, which a capture that fails or is interrupted may be unable to do and would have to wait for on an unresponsive page, and any limit on what it keeps would drop the samples of captures still running.

## A clip is a rectangle of the page

`page.screenshot({ area: { clip } })` takes its clip in page coordinates, in CSS pixels, and captures it whole, beyond
the viewport where it reaches there, without scrolling. The same clip therefore names the same part of the page
wherever the page is scrolled, and a caller can capture something below the fold without moving a page that lazy
loading or a sticky header would change. `beyondViewport: false` cuts the clip to the part the viewport shows, and
fails with `InvalidInput` when it shows none.

A clip that reaches past the document gives an image of the size asked for on every browser. Beyond the viewport,
Firefox captures only within the root element's box (a clip inside the viewport, its scrollbars included, is taken
from the viewport), so there Strider captures the part on the page as PNG, draws it onto a transparent canvas
of the full size in its own sandbox, and has Firefox encode that in the format asked for: the browser's own pixels and
encoder, with no codec in the package. The rest is transparent, black in a JPEG, and so is what lies left of or above
the document's origin, which Firefox can't capture, though WebKit draws it. Where Firefox alters what a canvas reads,
under `privacy.resistFingerprinting` or `privacy.fingerprintingProtection`'s canvas randomization, such a capture fails
with `InvalidInput` rather than return an altered image. Rejected: refusing a clip that crosses the edge, which the
other browsers capture; leaving Firefox's smaller image; painting the rest in the page's background color, a guess
wherever the background is an image or a gradient; and composing the image in Node, which needs a codec.

Chromium reads a negative `x` in a capture's clip, measured from the left end of what the page scrolls to, as no
position at all, and gives whatever the page is scrolled to, at a scale of 1. No parameter gets around it. So for a clip
that starts left of the page, Strider captures the background alone, from far above the page, and the part on the page,
and joins them on a canvas in its isolated world. What lies left of the page, a fixed element's part included, is the
background color, as Chromium paints past the other edges. A clip wholly there is the background capture, with no
canvas. Rejected: refusing such a clip, which an element hanging a pixel off the left would meet, and leaving
Chromium's image, which is wrong with no error.

Rejected: Playwright's clip, which without `fullPage` is measured from the viewport's corner, cut to the viewport, and
refused when wholly outside it. The same numbers then capture another part of the page after a scroll, and an area out
of view needs a scroll or `fullPage` first. `beyondViewport: false` cuts and refuses as that does, but its coordinates
stay the page's, so the two agree only on a page that isn't scrolled.

## No drawing wait for Chromium's cross-site iframes

A Chromium screenshot doesn't wait for out-of-process (cross-site) iframes to draw, so it can show one as it last drew, without a change the capture just made there: its `style`, masks, or hidden caret. `Page.screenshot` documents this as a gotcha, and the capability table marks `screenshot.crossSiteFrames` partial on Chromium. `Page.captureScreenshot` redraws only the top-level renderer and is refused on an iframe's own session, and no protocol command makes such an iframe draw or reports that it has. A wait has nothing to end it on an iframe Chromium has stopped drawing, and it would turn a stale iframe into a screenshot that hangs to its deadline.

Rejected: a wait for two animation frames inside each such iframe, which fixed the stale pixels but never ended for a settled `visibility:hidden` iframe, one with an open dialog, or one whose page replaced `requestAnimationFrame`, and failed the capture when the iframe navigated during it; and deciding which iframes to wait for by copying Chromium's throttling rules (displayed, visible, of nonzero size, in the viewport, for each enclosing frame), which would track Chromium's internals by hand, with a miss again a hang or a stale iframe.

## Chromium screenshot and screencast renderer synchronization

Read `Page.getLayoutMetrics` once for every Chromium screenshot and reuse it for full-page and CSS sizing. For `page.screenshot`, it runs inside the existing document guard and operation deadline. Keep the wait interruptible, then drain observed events and check the document before native capture dispatch. A rejected or malformed metrics reply drains observed events and checks the guard before returning its typed failure, so an earlier observed replacement wins; metrics receipt never counts as native capture receipt. Lost sessions, unanswered commands, timeouts, and interruption keep their existing behavior. Per-action and polled trace captures use the same adapter metrics read and incur its renderer/layout cost, without acquiring the public screenshot document guard. No new timeout default, option, retry, or delay is added. The operation already marks dispatch before adapter preparation, so a readiness timeout remains `dispatchedUnconfirmed`; cancellation prevents later dispatch but cannot cancel commands already sent.

In Chromium 155.0.8059.79 (revision `a49e2e3d4addfd84e765b52afe230bedb81096db`), `PageHandler::AssureTopLevelActiveFrame` rejects a screenshot when its top-level render frame is not active. Renderer `frameNavigated` is emitted in `InspectorPageAgent::WillCommitLoad`, before it establishes browser-side activation. Browser-handled screenshot commands run immediately, whereas the renderer's layout-metrics command queues behind tracked navigation processing in `DevToolsSession`. The renderer updates style/layout for that read. This adds a round trip and renderer responsiveness/layout cost to viewport screenshots that previously skipped metrics. A paused renderer or slow layout can consume the existing deadline.

A native immediate replacement capture rejected once in five bounded trials without the adapter. The metrics candidate returned expected replacement pixels in five native and five public-path diagnostic trials. That small sample supports the source reasoning, not a reliability or latency bound. A response carries neither document identity nor an activation lease; another navigation can intervene. The original full-run rejection's internal lifecycle state was not instrumented.

Rejected: relying on `frameNavigated`, execution-context creation, or loading events as activation acknowledgments; tab focus, which is unrelated to the lifecycle check; waiting for a screenshot of the replaced document to be answered before capturing its replacement, since that capture remained unanswered through the bounded observation in four of five waiting trials; and transient-error retries or fixed delays. Successful replacements also occurred with an unanswered earlier capture. Keep the replacement-pixel regression and its immediate second call unchanged.

A Chromium page has one native screenshot at a time. Chromium 155.0.8059.79 applies a `Page.captureScreenshot` clip to the whole page for the length of the capture: overlapping captures of one page with distinct in-viewport clips returned byte-identical images, the last clip's. Every capture, clipped or not, takes the page's permit before its layout-metrics read. Before dispatch, interruption or failure releases it. Once the command is sent, the permit belongs to that command, not to its caller, which can't take the command back: a connection-scoped fiber holds it until the command settles (its reply or error, the session's loss, or the protocol's command timeout) or the page's main document is replaced, whichever comes first, and then resets the `omitBackground` override. Replacement releases it because, as above, Chromium can leave a replaced document's capture unanswered and captures the replacement with it outstanding; the same document-replacement signal as the screenshot guard covers trace captures, which have no guard. Rejected: concurrent captures, where the last clip wins; a permit held only by the calling fiber, which an interrupted or timed-out caller released while its capture was still running, so the next one overlapped it; and holding the permit across document replacement, which would make an unanswered trace capture block screenshots of the replacement until its command timeout.

Screencast acquisition uses the same small adapter helper for one `Page.getLayoutMetrics` read after subscribing to frames and before `Page.startScreencast`. It shares the existing acquisition deadline and may fail before start; renderer responsiveness and style/layout work consume that budget. A timeout remains conservatively `dispatchedUnconfirmed`, even if start was never sent. Interruption prevents a late metrics reply from starting acquisition. The subscription remains in the caller's scope and successful start registers the existing stop finalizer. Screenshot document guards, error precedence, observed-event draining, native reply receipt ordering, and sizing reuse remain specific to screenshots and unchanged.

In the same pinned Chromium revision, `PageHandler::StartScreencast` calls `AssureTopLevelActiveFrame` at `page_handler.cc:1583`, sharing screenshots' active-frame check. Native acquisition rejected with `Not attached to an active page` after both the navigation reply and `frameNavigated` in one of five bounded trials; a second native diagnostic that started from the frame event rejected twice in five. All five direct public-path trials succeeded. With exactly one successful metrics read before start, all fifteen trials across these three paths acquired frames. The native setup has fewer initialization commands than the public path, and its rejection rate is not the public path's rate. These traces and the renderer-dispatch source reasoning support the ordering change, without establishing an activation lease or a reliability bound. The instrumented full baseline's screencasts succeeded, so these trials do not reproduce the earlier full-run failure itself.

For screencasts, rejected alternatives are retaining direct start after navigation replies or `frameNavigated`, which the native traces show can precede activation; duplicating screenshots' synchronization rule; and retries, fixed delays, focus changes, or load waits, which do not establish the required renderer-dispatch ordering. A metrics reply grants no protection against another navigation, detach, or target change. Native trace recording uses this capability under its detached acquisition budget; its existing policy ignores acquisition errors and marks each page seen before acquisition, so a failure can leave that page without frames for the rest of the trace, without another attempt. This read does not change that trace failure policy or the existing post-start cleanup behavior.

## Experimental Chromium claims and internal handoff

Keep durable tab identity separate from connection-local public ids. The experimental subpath issues opaque,
serializable branded claims only for targets the connection owns: a control grant on a discovered page is not
ownership, and control of the default context never grants its removal. Disposable contexts and their pages
cannot issue claims; default-context pages are exempt from disposal on disconnect. Page and context claims
carry distinct kinds, checked on use before target lookup. Chromium claims bind the browser
WebSocket GUID, the native tab target, and its native context. Tab-level attachment identifies the active page;
URLs cannot distinguish two tabs and page targets can change during prerender activation. Identity lookup uses
a separate short-lived CDP client so it does not change the model's attachment hierarchy. A pipe connection
without the browser WebSocket identity, Firefox, and stock WebKit refuse the capability explicitly.

Persistence is explicit, through the experimental context constructor; ordinary contexts retain
`disposeOnDetach: true`. A reclaimable context uses false but still closes on ordinary scope exit. The internal
Chromium handoff suppresses only owned target destruction while closing the old scope: registrations, paused
request handlers, and access grants still run their finalizers. Reclaim acquires close-on-scope-exit ownership
again. Context reclaim borrows the surviving context during setup, acquiring destruction ownership only after
setup succeeds. Failure or interruption immediately unwinds setup registrations and restores prior model
settings without deleting existing tabs or the context, including when storage application fails. Data already
written by storage application is not transactional. Requested context options apply to existing and future pages; routes and init scripts are redeclared by the host. The default context is never owned for removal.
Reclaim observes before acquiring ownership, so failed observation does not close somebody else's tab. On pinned
Chromium 155.0.8059.79, both a dialog proved open before handoff and one opened after it blocked a new inspector's
`Page.enable`; the existing model's initialization gate also could not complete. This prevents reliable dialog
rediscovery with the implemented protocol path. These observations do not identify a surviving tab's current
dialog state from a later connection.

The approved fallback acquires ownership after an explicit bounded observation and returns a Schema union:
`Observed` carries dialog observations with a closed kind union; `Unknown` carries no current dialog data and
names no inferred cause. Observation defaults to 1000 milliseconds and counts against the caller deadline.
An earlier caller deadline remains `Timeout`, and interruption remains interruption; neither is converted into
Unknown success or ownership. Browser-level close and ordinary scope cleanup work independently of the blocked
initialization gate; ordinary actions remain bounded by their own operation deadlines. Context recovery returns
its context plus per-page observations from before settings application; failure during settings application
still preserves the borrowed context rather than returning partial setup as successful recovery. Empty and
all-Observed contexts use normal setup, including the normal defaults when settings are omitted. Adoption is
restricted to no-settings recovery with at least one Unknown page. It bypasses session setup for the whole
context so ownership and cleanup do not enter a blocked initialization gate. This conservative boundary also
applies to healthy siblings and future pages: adoption installs no automatic dialog policy, unrouted HTTP
challenge forwarding, file chooser interception/cancellation, or temporary download directory with an allow
declaration. Native browser behavior remains, and there is no automatic restoration later. The per-page report
is an observation of current state, not a guarantee that these defaults were installed.

Every supplied setting, including local `dialogs` or `eventLog`, is refused with `UserContext.reclaim.settings`
if any page is Unknown, before any setup or ownership transfer. `observationTimeout` and `lastKnown` are
metadata rather than settings. The host may choose no-settings recovery but accepts these omissions for the
entire context; this trade-off must be stated when presenting the change. Rejected: adoption for empty or
all-Observed contexts, silently dropping requested settings, selectively configuring healthy siblings while
leaving an apparently uniform context, or requiring renderer-dependent defaults before adopting Unknown pages.

Planned handoff captures the model's current prompt before finalizers run and returns serializable snapshots
bound to the exact page or context claim. Context snapshots aggregate historical events for all their pages,
including pages with no individual claim. The caller explicitly carries them to the matching reclaim. Their Schema tag is `LastKnown`,
and they remain separate from the current report even when the current state is Unknown. Active prompt data
is independent of the event-log cap. A killed client cannot supply such a snapshot. Neither empty historical
details nor an observed empty dialog list promises that the page is generally healthy.

Planned Chromium handoff permits a narrowly different action from observational reclaim. The owning page's
release finalizer waits for handler resolution, then dismisses a still-open dialog using its original session,
before context declaration teardown. It has a 1000 ms budget independent of the closing caller. Confirmed reply
and a matching dialog-closure fact are required before publishing a typed `DialogDismissed` event with kind and
message. Failed or timed-out dismissal produces a typed Unknown handoff report and does not fail scope closure.
The new client receives this historical event separately from current Observed/Unknown state. A caller handler
may still accept normally, but shutdown fallback cannot apply an accept policy or beforeunload's ordinary
implicit acceptance. Dismissing beforeunload cancels the pending navigation and leaves the tab/document alive.
A client killed without finalizers cannot perform this handoff action and reclaim never tries it afterward.
`Complete` refers to the dismissal loop at page release, not to the absence of dialogs during later teardown or
on the next connection. Current observation remains separate even when historical handoff completed.

Every handoff declaration release has a separate 1000 ms confirmation budget, independent of the ordinary
operation's deadline and of the dismissal budget. Local registrations are removed immediately. Failed or expired
release logs its unconfirmed outcome and makes the returned handoff report Unknown without erasing confirmed
events or failing scope closure. Expiry can interrupt restoration before every healthy page is restored, including
when the old connection remains open; Unknown explicitly preserves that uncertainty. The number of declarations
determines the total possible teardown wait; there is no implicit 30-second wait per blocked release. Rejected: treating a warning as confirmed cleanup, suppressing
the warning, or making ordinary caller deadlines wait for a fresh cleanup budget. Borrowed-context rollback
still waits for confirmation under its own cleanup lifetime. Connection shutdown can interrupt that background
lifetime; its waiting finalizer records an unconfirmed release rather than interrupting the caller.

Ownership transfer, report registration, and result construction commit together under interruption masking.
Snapshot registration moves to the new scope with the claim instead of surviving in the old scope.

Rejected: automatic acceptance during handoff, including an option or policy enabling it, because shutdown could
confirm a deletion or payment; pretending failed dismissal succeeded; treating a handoff event as current state;
and disabling warnings about unconfirmed declaration teardown. Leaving all dialogs untouched during planned
handoff was superseded: on pinned Chromium a residual dialog prevents file-chooser declaration release, while
dismissal on the original session permits that release to complete.

Rejected: matching by URL; storing connection-local public ids or page-target ids; accepting control as proof of
ownership; changing ordinary context cleanup; a public handoff option; dismissing dialogs during reclaim; and
refusing all ownership when bounded observation cannot complete; calling an observation timeout a confirmed
dialog; returning fresh-looking empty current state; treating historical details as current; and adding a lease
or expiry implementation here. Claim leases and expiry are separate work, and no host may
enable persistent contexts before expiry cleanup ships. Claims are identity tokens, not authentication or a
mutual-exclusion mechanism. A browser debugging endpoint remains the trust boundary.

Identity discovery must not interpret an ended observation stream as target destruction. Actual transport loss
already fails subscriptions with SessionEnded; a subscription ending without an active page now fails as
modelUnavailable instead of returning Gone for a known live tab. Native absence still permits Gone. Recovery
snapshots exist only for issued page/context claims; unclaimed pages have no claim-bound recovery record. The
separate, scoped identity WebSocket per candidate tab is unchanged; no performance improvement is claimed here.

## Declaration cleanup lifetime and caller wait

Removing a declaration updates the registry synchronously, then starts the browser reapplication in a
connection-owned fiber with its own cleanup budget. Its lifetime must outlast the operation that registered it:
an expired registration deadline must not prevent restoration. Its caller's wait is separately bounded by the
operation doing the cleanup. A caller timing out stops waiting without canceling that connection-owned work.
Borrowed-context rollback explicitly requests confirmation, so prior settings are not reported restored before
its setup registrations have been released. Finalizers preserve their registration environment for browser work,
but read the closing caller's deadline and confirmation policy before entering that environment. Firefox's
releases follow the same rule, each under five seconds of its own, a viewport's for each target: its caller usually
has no deadline to stop waiting at, so a silent browser would otherwise hold it for `CommandTimeout` per
declaration.

A page that doesn't answer, as one with a dialog open, costs the removal of a declaration, binding, WebSocket route,
or observation one command timeout in all, not one for each command it holds. What is left runs on. The init script
CDP adds in place of the one being removed is waited for until the target or connection ends: added after its reply
was given up on, it would be removed again, and the removal of the old one would then leave the page without the
scripts that stay. Other commands only wait past the caller, so that a reply Chromium never sends holds no lock for the
page's life; a removal left unanswered is sent again by the next write. One wait is kept
because a dialog is usually decided at once, and the removal has then happened when `remove` returns. Rejected: no
wait for such a page, a separate timeout for each command, and waiting without limit for every command left
running.

Rejected: retaining an expired protocol deadline for release; waiting for a fresh full cleanup budget inside
every ordinary operation; cancelling restoration when the caller stops waiting; discarding release failures;
and returning borrowed-context rollback as confirmed while browser restoration is still pending.

## A CLI session's close is limited in all

`strider stop` gives closing the session's context, pages, and registrations 10 seconds together, then closes the
browser under it. The daemon launched that browser, so it can end it, and nothing of the session outlives it: `stop`
succeeds. An attached browser is only disconnected from, so `stop` fails, as what the session made there may remain.
The browser has a scope of its own, closed after the session's, so that the limit can end it. Rejected: a limit per
release, which adds up with the pages open; raising the limit for a slow browser; and succeeding for an attached one.

## Stability determines release bumps

Strider follows Effect's stability-based changeset policy, including its November 2026 rule that compatible additions
to unstable APIs ship in patch releases. The [release policy](../.changeset/README.md#release-policy) is the source for
bump selection. The CLI's commands and data contracts are explicitly unstable, just as the default public TypeScript
API is before 1.0. This lets compatible features ship without consuming the minor release boundary that signals
breaking changes to unstable APIs.

Rejected: treating every addition as a minor release regardless of stability, which gives compatible features and
unstable breaks the same version signal; treating every pre-1.0 change as a patch, which removes that signal; and
inferring CLI stability from its implementation's location under `internal/`, which says nothing about its public
contract.


## Each Strider minor sets the supported Effect minors

From 1.0, the declarations whose signatures use Effect types that Effect marks unstable, such as the launch and attach
layers, `Route`, and `SocketConnector`, stay stable and say which native types they use. Because Effect may change
those types in a minor release, the `effect` and `@effect/platform-node` ranges of the published packages admit only
the tested Effect minors (`~4.2.1`). A Strider minor may admit a newer Effect minor, preferably by widening the range
when one build works on both, and may drop an older one with a release note; a patch never changes the range. The
[release policy](../.changeset/README.md#effect-versions) states the rules.

Rejected: an open caret range, under which a new install could pick up an Effect change before Strider could react;
keeping every admitted Effect minor for a whole major, which would test about six at once and make a feature needing a
newer Effect wait for the next major; and making the launch and attach layers experimental, which would leave no
stable way to start a browser.

## Error and close reasons are open outputs

From 1.0, the error-reason unions of stable modules, `Target.CloseReason`, and literal fields labelled open one by
one, starting with both `BodyUnavailable.why` fields, may gain a case in a minor release, and callers keep a fallback
for values they don't know. A browser or protocol change often brings a new way to fail, and it can be reported
precisely without a major. Every other union and literal field in a stable output stays closed.

Rejected: closed unions everywhere, which makes each new failure reason a major, as the 0.x changelog treated new
`BrowserError` and close reasons; and opening every literal field, which takes exhaustive matching away from callers
where nothing needs to grow.

## Deprecations and the previous major get 180 days

From 1.0, a stable API is removed or changed only in a major at least 180 days after the first generally available
release that carries both its deprecation notice and a migration path, and the previous major's final minor gets 180
days of security and critical data-loss fixes after the next major ships. An urgent security exposure, or a browser or
upstream dependency that removes or breaks something a stable contract needs, so that the contract can't be kept on a
supported combination, may shorten the window, only in an expedited major with notice when feasible.
Experimental APIs break in minors with a release note and no window.

Rejected: removing in the next major whatever the notice, which gives users no guaranteed time to migrate; and longer
windows or supporting more than one older major, which Strider can't test and maintain.

## BiDi viewport precedence belongs to the declaration registry

BiDi viewport declarations use the shared registry's Page, Context, Browser precedence for both dimensions and
device scale. A broader change first sets each affected user context's effective default for future pages, then
reapplies the effective value only to existing pages with page overrides. Page release explicitly applies its
remaining effective value, or null when none remains. Creating a user context initializes only that context.

Firefox 158.0 applies a user-context viewport command to existing pages, overwriting page settings; clearing a
page restores the implementation default rather than an outer declaration. Native layering therefore cannot
implement the declaration contract. Rewriting all contexts during creation also overwrites unrelated declarations.

Rejected: relying on native scope precedence; applying only page commands, which leaves future pages without
defaults; and redundantly writing context defaults to every page, which adds commands without changing their
effective value and can address startup contexts Firefox announces but rejects by ID. Broader writes and page
reapplication are sequential protocol commands; successful installation has its effective state when it returns.

Release skips closing pages and removing contexts. Every remaining native context or page write has an independent
five-second budget on the browser clock, detached from the releasing operation and with a fresh protocol deadline.
A typed failure warns and marks cleanup unconfirmed; only an ended session is quiet. One failure cannot stop another
target's restoration. Installation keeps propagating failures on active resources instead of treating them as cleanup.

A failed or interrupted context removal resets its in-progress flag and restores that surviving context's current
viewport default and page overrides. A failed page close resets only its own closing marker and restores that
surviving page's current effective viewport. This repairs declaration changes skipped while the resource was
closing; retaining the skipped native value or replaying the old declaration would leave stale state. Recovery
uses the same independent target budgets and connection ownership as release, preserving the original close or
removal outcome even if restoration rejects or times out. An ended transport skips these recovery writes.

Viewport release runs in a connection-owned fiber. Read the releasing caller's operation before supplying the
registration's captured context: a finished installation's operation is not the releasing caller. An active caller
waits only within its own deadline and marks cleanup unconfirmed if it stops waiting. Ordinary release outside
an operation, or release requiring confirmation, joins the cleanup fiber. Registry removal happens synchronously
before any caller returns. A closing connection performs cleanup inline if its scope can no longer own a fiber.
Keeping the native cleanup budget separate from the caller's wait avoids extending an expired operation by five
seconds while still retaining ownership of restoration work.

A context create reply is owned until initialization has installed its rollback path. The context is announced
before viewport initialization so pages observed during initialization have a known parent. Failure or interruption
of initialization attempts removal under a separate five-second detached budget, preserving the primary error or
interruption. Confirmed removal ends any remaining pages before removing the context's tables and emitting its
removal fact. If removal fails or times out, retain its known state and addition fact, reset the removal-in-progress
flag, warn, and mark cleanup unconfirmed. A native command may have taken effect without confirmation; neither a
warning nor a missing reply establishes that the context ended.

Rejected: aborting all release work on the first failure; swallowing install errors; reporting a context removed
without a successful native removal reply; and borrowing the initialization deadline for rollback, since it may
already have expired; and waiting for that independent cleanup budget inside an expired caller's finalizer.
Cleanup does not retry, and unexpected defects remain defects.


## Strict capture matches the redacted snapshot

Use one structured redacted tree for toolkit snapshot output and find matching, including names and paths.
Matching hidden content and masking only the response confirms guesses at field values, so strict find must
search what it can show. Preserve label searches and role filters; keep local capture unchanged.

Carry optional field editability separately from role in engine and public snapshot data. Semantic articles,
paragraphs, and headings can be contenteditable, including plaintext-only. Native and ARIA fields count even
when disabled or read-only: capture concerns their data, not whether an action may edit them. Absent editability
can mean that metadata was not collected or that the node is not a field; older snapshot data remains valid. Accessible names derived from editable content carry
optional text provenance without changing local text rendering. Track field contributions through the chosen
accessible or inferred name, including ancestor content, embedded values, referenced controls, nearby fields,
and image-alt inference. Optional `fieldContent` on names lets shared redaction mask these copies outside the
field subtree while retaining genuine public labels. Inspecting only the finished tree loses those origins.
Labels, semantic roles, states, and refs survive.

For non-full console capture, exception digests and history retain a library-authored event marker and monotonic
occurrence time, with no page-provided name, message, stack, or origin text. Error names and origins are no safer
than messages. Full local capture keeps its previous diagnostics.

Rejected: matching original text while redacting output, which leaks guesses; masking by role alone, which misses
semantic editables; replacing semantic roles with editable, which loses meaning; mandatory false flags on every
node, which enlarge every snapshot and reject older data; and masking exception messages alone, which leaves
other page-controlled exception details visible. Strict remains a bounded capture policy: ordinary page text,
labels, URLs, dialogs, and other metadata remain available, so it is not a secrecy or inference guarantee.

Assertions such as `expect --text` and action selectors continue matching original page content and can confirm
guesses at masked values. Restricting those operations is a separate contract decision; this change restricts
snapshot/find capture and does not change assertion or action semantics. Name provenance is limited to field
contributions during name construction, not general tracking of sensitive data across arbitrary page scripts.

Field-content provenance follows the contributor's flat-tree ancestry through assigned slots and shadow hosts,
including native/ARIA field ancestors whose descendants do not inherit DOM editability. Keep explicit public
label precedence; do not infer privacy by checking only the named element or a role-limited descendant walk.
Mixed names are masked whole, and native select/ARIA listbox options follow field-subtree masking. This
conservative choice can hide public portions of a derived name or option labels; separate unmasked nodes
remain searchable. It avoids treating a copied private contribution as a public label.

Memoize field classification, field ancestry, and inferred-text provenance only within each tree walk. Cache
both positive and negative ancestor paths to avoid repeating a full walk per contributor. Clear these caches
with names, roles, and text before every engine request, expectation observation, and action revalidation round;
role changes, slot reassignment, and reparenting must be observed by the next walk. Caching across walks would
retain stale privacy decisions; DOM-only closest checks miss slot/shadow ancestry. This bounds the additional
provenance traversal, not the existing cost of constructing all nested accessible or inferred name strings.

Field editability and name provenance are requested only by redacted snapshot capture, including custom policies with the same masking
setting. Ordinary library and full/local snapshots omit that masking metadata, skipping field classification,
field-contribution ancestry, and subtree analysis. Ordinary rendering and queries do not consume the editability
flag. The optional public codec can carry it and diff can compare it when supplied, but neither requires
automatic collection. The masking request is internal operation context, forwarded to each frame; it is not inferred
from a preset's identity. Clear naming caches between requests and scope cached toolkit snapshots to their
policy, so switching modes cannot reuse an unannotated tree for masking. Always computing provenance imposed
material cost on ordinary snapshots without benefiting their output. Keep the same precise naming algorithm
when requested rather than introducing separate name strings or speculative optimizations.

## One-shot event waits keep their first terminal outcome

An event being published is not a completed match: delivery can load and decode a response body or wait for a
navigation, and a caller predicate can reject it or still be running. A one-shot wait commits exactly one outcome:
completed delivery accepted by its predicate, delivery/predicate failure, its registration-time deadline, target end,
loss of events by its source, or acquiring-scope cancellation. A delivery or predicate already running when the target
ends may be blocked on it, so then the wait fails with `TargetGone` at once, committed in the channel's end path.
Otherwise it first checks what is queued, since the queue ends after it: a match wins, and with none the wait fails with
`EventOverflow` if its source lost events before the end, and with `TargetGone` if not.
A channel that already ended commits `TargetGone` at registration.
Scope cancellation commits before stopping workers; completed results, errors, and timeouts remain latched.

The model's end path only commits immutable terminal data and signals the waiter; it runs no delivery, predicate,
or effectful finalizer. A separate deadline waiter commits independently of blocked delivery on the browser's clock.
The delivery worker observes the committed outcome and cancels its work through Effect interruption. A user effect
that is already uninterruptible can finish its own work, but cannot replace the committed result or cause a new
predicate to start. Closing a scope never drains queued work. A terminal outcome releases the queue and subscriber immediately; the delivery worker releases its internal child
scope only when it exits. The acquiring scope therefore keeps owning any still-running delivery or predicate,
even after Timeout or TargetGone notification. A deadline waiter must not close and detach that child scope while
its delivery worker is still using caller resources. Prompt terminal notification does not imply that acquiring-scope
release has finished. The caller can keep the latched result. Streams retain their existing ordered
buffer-draining contract on normal target end.

Rejected: making target failure wait on a delivery or predicate already running when the target ends, which can
hold the wait on work blocked by the ended target and return success after it ended (entries still queued, with
none running, are the accepted exception above: they were published before the end, and are delivered and checked
first); treating publication as a match, which bypasses effectful delivery
and predicates; draining or evaluating queued work during scope closure, which delays cancellation and starts user
work after ownership ended; retaining completed subscriptions until their acquiring scope closes, which keeps
unusable entries and callbacks alive. This is a correctness rule, not an observation optimization.

## An action's own input may close its page

An action races its page's end only until its input may have reached the browser; from then, the input's answer is the
action's outcome. So a click whose release runs `window.close()` completes, and the page reports its close, while input
the browser refused because its page had already gone (Firefox's `NoSuchFrame`, a CDP session that ended before the
gesture's own last event was written) fails with `TargetGone` and the page's reason. Only the page's own end counts: a
lost connection or model fails the call with that reason however much of the input was answered, since a remote browser
may still run the page with a key held. Chromium never answers a release whose page it
closes, so a release written before the page's session ended counts as delivered, even with modifiers still to be put
back, which isn't part of the gesture's own input. A key press's last event of its own is its key down there, not its
release: the release is written only once the key down is answered, and a page that its `keydown` closes can end the
session with no answer. A release sent alone is its own, and a character of several strokes is delivered at its last key
down. Firefox and stock WebKit close such a page before the release, and the press can fail there. Writing the release
together with the key down was rejected, since a `keydown` handler that opens a dialog, moves the focus, or navigates
would change where the release goes. A crashed iframe is no evidence that input landed, since its session
stays open, except under a call's last command. Firefox runs a command's actions one at a time and refuses the whole
command where the page closed partway, in the same words as for a page already gone. So
a touch's end goes in a command of its own, sent once the touch down is answered: that answer says the touch landed.
From just before the touch down is sent until the touch up is answered, the gesture owes a touch up, and one that fails
or is interrupted while it owes it writes the touch up without waiting for its answer, so no tap leaves the touch down
for the next. Firefox ignores a touch up where nothing is down. Once the touch has landed, or once all of a click's
pointer input is answered, the page's certain end completes the action, whichever later step meets it: the touch's end,
a held modifier's release, or what a removed iframe leaves to send. A close that the page's `beforeunload` prompt can
still refuse isn't certain. Rejected: completing whenever the page closed during a command, which would report a tap on
a page that closed by itself before the touch; and a report from the guard for every press, which would add a message to
every click. Also rejected: writing the two together, since Firefox on Linux holds the second of two consecutive answers
for about 40 ms, which every tap would pay; and writing the touch up only where the touch down's own command failed,
which misses a tap stopped between that answer and the touch up. Firefox answers a call into a page after reporting that
the page closed, and stock WebKit's answer can be read after the page's end, so text inserted by such a call is
delivered when that answer says it went in, never because the page closed: an insertion that Strider's guard stopped
isn't delivered, and an answer that misses its deadline is the action's `Timeout`. A page canceling `beforeinput` is its
answer to text that reached it, so that `fill` is delivered, whether the page stays open or closes. A guarded fill (one
of an element other than an input or textarea in a `designMode` document, where Strider's guard checks the focus and
selection) whose text the browser inserts is delivered unless a guard reports that it stopped it, from the event itself
in the target's document or an ancestor's, since a canceled insertion sends nothing else to go by. The Delete key, which
`clear` and an empty `fill` press, is judged so on Chromium only: on Firefox and stock WebKit the guard must also have
seen it go in, by its `input` or its release, since a page that its handler closes can have answered for both keys all
the same. A call that applies the action in the page without input, as clearing a date field does, is waited for the
same way. A guarded insertion that was stopped while its page has begun to close (read from the browser's own
`window.closed` getter—where the engine shares the page's world, kept before page scripts run on bootstrapped documents,
and on initial documents snapshotted after page scripts either verified native or borrowed from a same-origin top window
or opener, never calling a page-defined getter) is settled by the page's end, since the guard can answer first; one
whose text reached the page completes without waiting for the page to end. Delivery is each input call's own: an action
of several, as `pressSequentially` is, completes only once the last was taken, and fails when its page closes with
characters still to send. The actions that complete this way are those that send input and return nothing: `click`,
`dblclick`, `tap`, `hover`, `dragTo`, `check`, `uncheck`, `fill`, `clear`, `press`, and `pressSequentially`.
`selectOption` returns the values it selected, which went with the page, so it fails with `TargetGone`. Rejected:
failing every action whose page ends while it runs, which made a click that closes its own popup fail always on Firefox
and now and then on Chromium, though the browser had taken all of its input; treating any session end during a gesture
as delivered, which would report a press the page closed before as a completed click; counting a canceled `beforeinput`
as undelivered, which made the outcome depend on the browser and the kind of field; and permanently wrapping
`window.open` in WebKit's bootstrap script, which mutates a page-visible global and still misses unbootstrapped openers
and adopted pages.

## Validation observation during toolkit clicks

Keep snapshot invalidity as current state, including before interaction. Observe native invalid events only
over the toolkit click operation and report “validation observed during click”, rather than claiming a refused
submission. Trusted invalid events also arise from scripted validity checks, and user-invalid state cannot
identify repeated attempts or attribute a change to a click. Neither is submission-specific evidence.

Use the existing per-document engine lifecycle, with a token per observation. Collect optional feedback in the
click's interruptible use phase under its existing deadline. Awaiting a detached stop in an uninterruptible release
would extend that deadline when the page is busy, so a release finalizer only starts idempotent cleanup in the
toolkit's scope, apart from the caller. Cleanup bypasses the read's dialog refusal, allowing a queued stop to
execute when the dialog closes. It never publishes feedback. A busy document may retain listeners until its
queued release executes or the document ends; neither the caller's return nor interruption waits for that reply.
The cleanup fiber uses the ordinary operation budget, with no retry or extra grace period. Deduplicate controls
within one observation only.
Read current messages without invoking validation methods, changing focus, cancelling events, patching page
functions, or waiting for later timers. Cleanup addresses the original document, never its replacement; document
loss, an open dialog, or expiration of the click's deadline may lose observations, and cleanup errors must not
replace click errors. Late cleanup replies are discarded, so they cannot enter another call's digest.

The bounded scope is the top document and existing open shadow roots, tested on the pinned Chromium, Firefox,
and stock WebKit. Child frames, closed roots, and newly created roots are excluded. Expanding scope would need
explicit lifecycle and target-routing work; a public event API is unnecessary for this digest. Strict capture
omits all control names and masks messages because accessible names may themselves contain editable values;
local capture includes the engine's accessible name and current message.

## Chromium captures leave `CDPScreenshotNewSurface` off in automation and concurrent

The shared Chromium `automation` launch arguments omit `--enable-features=CDPScreenshotNewSurface`, and
`concurrent` inherits that setting while adding its three throttling switches, so both profiles use Chromium's
default `RequestForceRedraw` screenshot path until Chromium fixes
[upstream issue 590196353](https://issues.chromium.org/issues/590196353) and Strider rolls past it.

PR #73 had enabled `CDPScreenshotNewSurface` in `automation` and `concurrent` after paired off/on runs on
Chromium 155.0.8059.79 suppressed the slow viewport mode: order-stratified p95 fell from 58–71 ms to 37–41 ms,
and repeated five-capture batches fell from 255–265 ms to about 170 ms. Those mixed distributions supported lower
tails, not a fixed median saving, parity, a general element benefit, or a dense image improvement, and renderer,
encoding, and transfer costs remained unsplit. However, in Chromium's `CDPScreenshotNewSurface` path,
`RenderWidgetHostImpl::GetSnapshotFromBrowser` calls `ForceRedraw(base::DoNothing())` and immediately calls
`CopyFromSurface` without waiting for the redraw, exhausting its five immediate retries and rejecting
`Page.captureScreenshot` with `-32000 "Unable to capture screenshot"` when the compositor frame sink or first
frame is not ready yet. With the feature off, Chromium waits for `RequestForceRedraw` before copying. Reliability
on fresh or just-navigated pages outweighs the ~20 ms viewport PNG p95 tail-latency trade-off; Strider keeps its
capture guards, layout-metrics reads, and `"Chromium returned an empty image"` error clarification for attached
browsers and callers who opt in.

Captures can drive rendering and are not promised to be unobservable. With both paths on Chromium 155.0.8059.79,
genuinely minimized windows under private Xvfb/Openbox remained natively minimized while capture transiently
emitted visible/hidden page events and animation callbacks; matched no-capture controls emitted neither. All
bounded captures returned exact interior pixels within ten seconds with live connections. The new-surface path
changed observed duration and callback counts without isolating a new scheduling rule. Only Chromium 155.0.8059.79
on Linux was validated; other Chrome/Edge builds and desktop configurations remain unverified. Browser rolls must
check whether Chromium has fixed issue 590196353 (or enabled `CDPScreenshotNewSurface` by default) before
re-evaluating re-enabling it, and recheck capture, navigation, and genuine minimization, as the browser-pin notes
require.

`stock`, independently constructed custom profiles, and attached browsers keep their behavior. Caller arguments
remain verbatim after preset arguments, and Strider does not merge feature lists. Callers who want the opt-in
new-surface path can pass `--enable-features=CDPScreenshotNewSurface` in `args`; Chromium replaces repeated
`--enable-features` and `--disable-features` lists with the last occurrence, and the effective disable list wins
over enabled features.

Rejected: keeping `CDPScreenshotNewSurface` enabled by default and waiting for upstream, which leaves sporadic
empty-image failures on fresh or cold pages in default launches; adding hidden retries in the CDP capture adapter,
which hides a feature-flag race behind extra latency on real empty-image failures; waiting for
`requestAnimationFrame` in the page before capture, which deadlocks on open modal dialogs, fails with JavaScript
disabled, and erases the latency gain; changing `automation` without `concurrent`, which breaks `concurrent`'s
inheritance; rewriting caller feature lists, which changes raw argument semantics; and removing navigation
synchronization or repairing native screenshot pixels. No runtime version gate or assumed fallback for unknown
feature names is introduced. Changing the unstable default launch profile requires a minor release under the
release policy.

## Checked actions on ordinary label descendants

Check and uncheck prefer the selected element's own checked state. When it has none, a directly selected label
or an ordinary descendant's nearest DOM label supplies the associated control. Pointer input and relative positions
remain on the selected element; already-correct state sends nothing, and post-click verification uses the same
checked-state lookup. When input is needed, Enabled applies to both the selected target and its current
checked-state source, resolved on every readiness pass including under the input permit. This uses the existing
native, fieldset and ARIA predicate and honors the explicit enabled-check override. Reject checking only the
pointer target: a label can receive trusted input while its disabled control cannot change state.

Every other state read and form action follows one rule for which element it evaluates: a field, a link, a button,
an ARIA button, checkbox or radio, or editable content stands for itself, and anything else inside a label stands for
the label's control. Enabled, editable, checked and value reads, their expectations, the Enabled and Editable
checks, fill, clear, selectOption, setInputFiles and selectText all use it; Enabled also climbs to an enclosing
button, and a label that is itself an ARIA checkable keeps its own checked state. Visibility, the pointer target and
the hit test stay on the selected element. A label has no enabled, checked or value state of its own, so reading
its control's hides nothing, and one rule for every member means a caller never learns which ones follow a label;
Playwright retargets labels the same way.

Association follows only DOM parents, without crossing a shadow root. It uses the label's control, never the
ancestor label's own ARIA state. A selected element inside a shadow root cannot borrow an outside label.

For descendants, check both DOM ancestors and the path through assigned slots and shadow hosts, up to, excluding,
that associated DOM label. Interactive ancestors above the label remain outside this guard. The slot-aware walk
adds refusals without introducing associations or replacing the DOM guard: a shadow label encountered along that
path must neither choose another control nor hide a DOM interactive ancestor. Refuse
buttons, inputs, selects, textareas, details, summaries, frames, embeds, objects, links with href (including
SVG links with namespaced xlink:href), images with
usemap, audio/video with controls, ARIA widget roles (button, checkbox, combobox, grid, gridcell, link,
listbox, menu, menubar, menuitem, menuitemcheckbox, menuitemradio, option, radio, radiogroup, scrollbar,
searchbox, separator, slider, spinbutton, switch, tab, tablist, textbox, tree, treegrid, and treeitem) and
editable content. This conservative boundary keeps separate controls from receiving
input meant for the associated checkbox, including when that checkbox already matches. Association uses the
browser's label.control; missing or non-checkable controls are refused.

Slot-added controls can be inspected only in open shadow roots. A control inside a closed shadow root can
receive input before the action fails with `StateUnchanged`.

Rejected: clicking the associated input directly, which loses the selected target and its relative coordinates;
following labels only for some members, which leaves a boundary between members a caller has to learn; refusing
labels everywhere, which would break selectText and value-list expectations on labels; using a slot-aware path to
choose the label, which would create associations across shadow roots; replacing
DOM guards with slot traversal, which can skip DOM ancestors; and copying Playwright's activation
of links before reporting unchanged state, which sends input to a separate control unnecessarily.

**Actions accept transparent controls; visible means a person can see it.** Action readiness ignores opacity on the
element and its ancestors and requires the other action checks. Styled controls commonly put a transparent real input over
their decoration. Pointer reception establishes whether pointer input can reach them. Non-pointer actions such as
fill also accept transparency and require enabled, editable, and not inert, without a hit test.
With `opacity: 0` on an element or any ancestor, `isVisible` returns false, `Expect.toBeVisible` waits,
and visibility filters count the element as hidden. Opacity alone does not make an action wait for a fade-in.

- **Rejected:** ignoring opacity in the shared visibility observation, which would make assertions and filters
  count unseen elements as seen; requiring callers to disable the visible check, which also drops useful checks
  for CSS visibility and missing boxes; and limiting the exception to pointer actions, which would leave transparent
  text fields unusable by fill despite being enabled and editable.

**Focus and scrolling don't wait for a visible element.** `focus`, `press`, and `pressSequentially` check only not
inert by default, and `scrollIntoView` only stability, as Playwright's do: a zero-height `tabindex` sentinel focuses,
and a `visibility: hidden` or zero-height anchor scrolls. `checks: { visible: true }` opts back in.
Pointer actions, `scrollIntoView`, and the `inViewport` and `receivesPointer` checks require a layout box on
the target and on every ancestor iframe. They wait with `NotVisible` when a box is missing, even with
`checks: { visible: false }`. A `display: contents` target uses the boxes of the content it renders.
With `inViewport` on, a zero-area box such as a `<br>` or a zero-size element still reports `OutsideViewport`
when it leaves no nonempty fragment in view.

- **Rejected**. Requiring visibility by default for focus and scrolling would make a zero-size focusable element or
  a hidden scroll target time out where the browser can act on it. Allowing geometry without a layout box could
  report a scroll as done or dispatch input at the viewport origin. Reporting `OutsideViewport` for a missing box
  suggests scrolling could bring it into view.

## Local upload transport follows launch and attach

A connection records only whether Strider launched or attached to the browser. Launched `FileInput.local`
retains native path upload, including absolute paths without caller services, relative paths resolved through
captured `Path`, and mixtures with Remote paths. A Local path with no file is `FileUnreadable` naming it, through
`Locator.setInputFiles` and a file chooser's decision alike, checked through captured `FileSystem` before the
browser is asked, so every browser follows one rule; without `FileSystem` the browser decides, and Firefox's
refusal is mapped to the same `FileUnreadable`. Leaving a chooser's native paths to the browser was rejected
because Chromium and stock WebKit put a missing file on the input while Firefox refused it. Launch ownership is a
practical storage assumption, not proof: container or wrapper launches with a different filesystem must use
`FileInput.bytes`.
An attached browser may be local, but always transferring there makes remote files work without further
connection classification. Copying every launched upload was rejected because it adds many commands and browser
storage to the common native-path case.

Transferred selections consisting entirely of Bytes with a combined raw size of at most 64 KiB (including an
empty selection) encode the complete files as base64 and construct and assign the Files in one evaluation call.
This library-owned function reuses the engine's utility world rather than creating another isolated world;
stock WebKit uses the page world where an isolated world is unavailable. This bounded exception avoids collector
setup and serial acknowledgements for small in-memory uploads without changing selection validation or deadlines.
Using it for larger files was rejected because it would construct unbounded encoded files and messages.

All other transferred selections, including any Attached Local file, use a sequential collector transfer in the
isolated world (or the page world on stock WebKit). Local descriptors open in a scope and use open-file stat
metadata followed by reads of at most 64 KiB. Bytes use views of their existing input. Each chunk is independently
base64 encoded, sent, and acknowledged before the next is read; this path constructs no complete encoded file or
message. A remote collector holds chunk parts and completed Files through an owned handle. The upload scope closes
local files, clears the collector, and releases the handle on success, failure, or interruption; remote cleanup
has its own bounded budget. Browser backing storage grows with the files. There is no arbitrary library size cap
or constant browser-memory promise: browser resource limits still apply. A disk sink and hard quota were rejected
as new capability and compatibility contracts without an established requirement.

Native paths and transferred files cannot coexist in one selection, because their two setters each replace it.
Preparation rejects such mixtures before any selection changes. Attached Local therefore combines with Bytes,
while launched Local combines with Remote. Empty lists use page-side construction: Chromium can retain synthetic
files after an empty native-path command. The collector validates live input type and cardinality before transfer
and again before final assignment. The one-call Bytes path validates before constructing and assigning Files.
Neither path mutates selection or dispatches events before validation and construction succeed. Locator native
selections also check live cardinality before dispatch, since native backends do not uniformly refuse several
files on a single-file input. Identified
detached chooser inputs take native paths only where the backend can address them; stock WebKit's Automation makes
no node handle for a disconnected element, so it refuses them. Stock WebKit currently appends native paths on
multiple inputs, an existing replacement limitation.

The caller's basename and available open-file stat modification time survive transfer. Effect MIME lookup infers
MIME from the extension, falling back to `application/octet-stream`. Missing timestamps and Bytes use page-side
creation time. Local open, stat, and read failures retain `FileUnreadable` for locators; chooser failures use the
existing decision failure report and cancellation policy. Missing caller services fail explicitly.

A chooser's user handler, preparation, and staged application run in one registration-scope fiber under the
original absolute browser-clock deadline. Reads and chunk acknowledgements consume time left after the handler;
preparation cannot reset its budget or apply after expiry. Decision failures report in the resolving fiber, and
staged decisions retain their existing count-before-application ordering. Scope interruption cancels stalled work;
cleanup cannot leave a chooser waiting without a bound.

Chooser transfer preparation runs before the registration's handled count advances. The internal decision has
its own scope spanning preparation and staged assignment, so failed reads or acknowledgements stay uncounted,
while a prepared decision is counted before its final application as before. The user handler retains its
registration scope; introducing a temporary scope around that user callback would close resources the handler
intends to keep. The collector is released even if the deadline expires between preparation and application.

Launched stock WebKit keeps its native file path, though `File.lastModified` there reads the current time instead of
the file's modification time. The cause is WebKitGTK's sandbox, which hides the file from the web process that reads
the date. Keeping the native path gives an upload trusted `input` and `change` events, doesn't copy large files through
the page, and leaves the sandbox around page content. Rejected: transferring every launched upload through the page,
which keeps the date but gives up the trusted events and copies every byte; turning the sandbox off by default, which
exposes the host's files to the web process and removes its system call, namespace, and D-Bus limits; and staging
uploads in a directory on `LD_LIBRARY_PATH`, which the sandbox exposes, but which puts uploaded files on the browser's
library search path.

A caller who accepts the risk of running without the sandbox gets the file's own date by setting
`WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1` through the `env` launch option. `env` replaces the whole environment, so
spread the rest in: `{ ...process.env, WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: "1" }`. Transferred files preserve
available open-file stat times. Native timestamp expectations are explicit in the integration capability table,
including exact disk-time assertions for Chromium and Firefox and exact transferred-time assertions for attached
Chromium.

## Password snapshot designation

Password inputs have no implicit ARIA role, but agents need a ref to fill them. When inferred interactivity is
enabled, the engine represents a roleless password input as an inferred editable node with password evidence,
including disabled and read-only controls. The designation describes its kind rather than promising an action
will succeed. Accessible names remain intact; controls with no accessible name remain unnamed. Password nodes bypass
inferred names so nearby text cannot become a false label. Their values are absent from snapshot and find data, including embedded-control values used to name other
elements. Explicit ARIA roles remain intact.

Find matches the literal designation `password` under its existing case and exact rules, separately from the
accessible name, and filters these nodes as `editable`. Snapshot diffs already compare role evidence.
Exported named password refs use `Expect.that` to wait for a snapshot containing inferred password controls
whose computed accessible name matches exactly, then combine their ref locators. This uses the engine's naming precedence without duplicating it
in generated selectors or inventing a role. A missing name waits under the current deadline and check interval; duplicate names remain ambiguous rather than
choosing one control. The first matching ref supplies the frame context, so a single framed match is supported;
combining matches from different frames still requires manual narrowing. Unnamed refs retain a password input selector and can require narrowing.

Rejected: dropping every name, which makes ordinary new/confirm forms ambiguous; treating every name as a label,
which misses title and placeholder names; and joining label/title/placeholder queries, which can match another
field's overridden hint even when its accessible name differs. The snapshot reads use the existing expectation wait rather than freezing an empty result before a late field
appears. Returned refs retain their normal stale-ref guarantees if a field is replaced after resolution.

Rejected: inventing an implicit textbox role, which would change ordinary role queries; naming the field
"Password", which would replace or invent an accessible name; and including its value, even under local capture.

<a id="launch-profile-replaces-ignored-defaults"></a>

## Configure a launch's default context at launch, borrowed and never owned

A launch takes `defaultContext`, the options `newContext` takes, and applies them to the default context before the
layer gives out the `Browser`, for the connection's whole life. The context is borrowed as a reclaimed context is:
its declarations are released when the layer closes, and the context, which the browser owns, is never removed.
Options only creating a context sets are refused before the browser starts, except accepting insecure certificates,
which each backend sets at launch for the default context alone. Options on `defaultContext.control` were rejected:
control lasts only for the caller's scope, so the startup page would lose them midway, and it comes too late for the
options a launch must set. A separate `ignoreDefaultArgs` was rejected too: the launch profile already states every
flag a launch adds, so `LaunchProfile.stock`, or a profile with some arguments filtered out, says the same.

## Firefox preferences are a Firefox launch option, written over Strider's

`Firefox.layer` and `Firefox.layerConfig` take `prefs`, Firefox preferences written to the profile's `user.js` after
the launch profile's and Strider's own, so where they name the same preference, the caller's value is the one Firefox
uses, as Playwright's `firefoxUserPrefs` and Puppeteer's `extraPrefsFirefox` do. The option is on Firefox's layer
alone, in `Firefox.LaunchOptions`, so Chromium and WebKit can't be handed preferences they would ignore. Putting it on
`Browser.LaunchOptions` was rejected for that reason; so was leaving preferences to a custom `LaunchProfile`, which
replaces the whole profile and can't override what a launch writes after it. Strider's own preferences, such as
`dom.testing.testutils.enabled`, give way rather than refuse the launch: overriding one turns off what it gives, which
the option's documentation names. A preference Firefox can't read, such as a decimal number, fails the launch rather
than being dropped without a word. Writing `1.5` as `"1.5"` was rejected: `2` for the same preference would still be
ignored, so whether the option worked would depend on the number. Firefox ignores a value of another type than the
preference's own, so `layout.css.devPixelsPerPx` takes `"2"`, not `2`.

## Firefox's startup cache is kept only in a directory the caller names

`Firefox.LaunchOptions.startupCacheDirectory` keeps what a new profile would otherwise build again: Firefox's compiled
code. A launch copies it into its temporary profile before Firefox starts, and a launch Firefox can't use it in saves
it anew after quitting. It's off by default, since the library writes nothing outside temporary directories unasked; a
cache in the user's cache directory, on by default, was rejected for that. Only `compatibility.ini`, `scriptCache.bin`,
`scriptCache-child.bin`, and `startupCache.8.little` are kept, with a record of their sizes, which turns away a set
cut short since, as by a partial restore: checking only for empty files would pass those. The four files come from the
build alone. The rest of a profile holds IDs and state that launches would then share, `webext.sc.lz4` among them with
its add-on UUIDs, so keeping a whole prepared profile was rejected. Strider may replace or remove a set only
while it contains nothing but files Strider wrote. Clearing out every other set was rejected because the cache
directory belongs to the caller.

## A Firefox launch takes back its preferences as it closes

In a profile directory the caller keeps, the preferences a Firefox launch writes last as long as the launch, as
Chromium's switches do. Firefox takes a `user.js` line for a preference the user set and saves it into `prefs.js` as it
quits, so after it exits the launch gives each preference back the statement it had there, or removes it, and takes its
blocks out of `user.js`. What the session itself saved stays: cookies, storage, history, and any preference that has
another value than the launch wrote. The block in `user.js` records the statements it replaces, so when a program is
killed first, or taking them back fails, the next launch in the directory takes them back. Leaving the preferences was
rejected: a headless launch's pointer, or a proxy setting, would change what a later launch, or Firefox opened by hand,
does there, and a value of the caller's that the launch overrode would be lost. Restoring both files byte for byte, as
Puppeteer does, was rejected too: it would also undo the preferences the session changed.

## Profile preparation has its own launch failure reason

Strider reports `ProfileUnavailable` when it can't create or resolve a profile directory or read, restore, or write
a profile file before starting the browser. A valid path can still fail because the filesystem denies access, and
creating a profile in the system temporary directory can fail without a path supplied by the caller. `InvalidInput`
is reserved for invalid options. `ConnectionFailed` would describe a connection failure before any browser process
exists to accept a connection. The dedicated reason carries the path, a hint about the failed operation, and the
filesystem error when available.

## Chromium reports the process exit when it starts with a read-only profile

Chromium can start with an existing read-only `userDataDir` because preparing the directory can succeed without
writing to it. If Chromium then exits before it is ready, Strider reports `ProcessExited` and includes available
stderr. An upfront writability probe was rejected because it would substitute a filesystem check for Chromium's
own startup result and lose Chromium's diagnostic output.

## A launch's environment replaces the launching process's

`env` is the browser process's whole environment, as in Playwright and Puppeteer, not variables merged over the
launching process's. A replacement says everything the browser sees in one value, so leaving a variable out,
such as `DISPLAY`, is ordinary object code, `const { DISPLAY, ...env } = process.env`. Merging was rejected: it needs
a second rule, such as `undefined` meaning remove, to take a variable away, and it leaves what the browser sees
depending on the launching process as well as on the option. Stock WebKit's launch still sets the few variables it
needs to run, which the option's documentation names. Off Windows, unless core dumps are on, the browser starts through
`/bin/sh`,
which turns them off, so it also gets the variables the shell sets for itself, such as `PWD` and `SHLVL`. Running the
browser through `env -i` was rejected, since `env` reads an executable whose path holds `=`, as Nix store paths can, as
a variable; so was starting without the shell when `env` is given, which would report a crash late, after its core is
written, in exactly those launches.

## Chromium's startup window is a launch option, off by default

`Chromium.LaunchOptions` has `startupWindow`, `false` by default. Without it, a launch passes
`--no-startup-window` and starts with no page; callers open one with `newPage`, and a page among `args` (or custom
profile `args`) is refused with `InvalidInput` before the browser starts. With `true`, the launch keeps Chromium's
first tab in the default context—at `about:blank`, or at a page among `args` in place of `about:blank`—listed in
`defaultContext.pages` at launch, and the default context's session cookies last while that window is open. `true`
with `--no-startup-window` (or `-no-startup-window`) in `args` or a custom launch profile's `args` is refused with
`InvalidInput` before the browser starts. The `strider` command
launches with the window, so `strider tabs` and the `tabs` tool still list the first tab. Firefox and stock WebKit
keep their first tab.

Measured on CI (`benchmarks.yml`, Chromium 155.0.8059.79 against Playwright 1.64.1, 40 pairs per case), the window
cost about 125 ms of launch plus first page: without it, launch took 0.641× and first page 0.743× as long, and
launch plus first page went from about 1.56× Playwright's to 1.07×. The cost is Chromium creating the window, not
Strider's work on the startup page: a build that sent no command to that page measured 1.003× [0.983, 1.023] of
launch and 1.006× of launch plus first page. Without the window, the default context's session cookies are cleared
when its last page closes while the browser runs; isolated contexts keep theirs.

The sandbox stays on. Turning it off, as Playwright does with `--no-sandbox`, saved about 23 ms of launch and
nothing on the first page, while letting a page that exploits a renderer bug run with the user's full file and
network access.

Rejected: keeping the window by default, which pays about 125 ms on every launch for a first tab and default-context
session state most callers don't use; leaving `args: ["--no-startup-window"]` as the only way to skip it, an untyped
flag with no stated trade; and deferring Strider's attach work on the startup page, which recovered nothing and
would have dropped that page's early events.

## An owned Chromium, or a Firefox on a kept profile, is asked to close before termination

A successfully connected, owned Chromium launch, or Firefox launch on a `userDataDir`, sends its protocol's close
command (CDP's Browser.close, BiDi's browser.close, before session.end, which it ends itself) while the protocol
client is alive and waits for actual process exit for up to five seconds on the browser clock, independently of the
caller's deadline. Both adapters share the one finalizer. The wait is on the exit, not the reply: Firefox 158.0
answers browser.close before it writes the profile's cookies and localStorage. The existing signal termination and
five-second force-kill fallback follow, so a hung process can take roughly ten seconds plus process-group cleanup.
This best effort helps preserve recent supplied-profile storage without promising durability on crashes or forced
termination. A Firefox on a temporary profile is signaled in place of being asked, under the same five seconds: the
profile is deleted once it exits, so quitting saves nothing, and takes about 300 ms longer than the signal does;
`browser.close` still asks it, for a program that wants its shutdown. One launch on a temporary profile is asked too:
one that is to save its startup cache, which Firefox writes as it quits. Signal-only teardown of every profile was
rejected because the reproduced normal shutdown lost a recent write on both browsers; an unbounded wait could hang
scope closure, and a caller-configurable budget would add public configuration for a bounded internal cleanup policy.
Attached browsers and failed connections retain their existing release behavior.

On Linux, Chromium's crash handler, which runs outside the browser's process group, can deadlock with a renderer that
exits while the handler attaches to it, and signals to the group end neither. When a cleanly exited browser's group
doesn't empty, Strider ends the crash handler that traces one of its processes. That trades the crash dump the handler
was writing for a close that ends at once and leaves no process behind. Rejected: leaving it to Chromium, where each
such close takes ten seconds and leaks processes; turning the handler off, since the switch that does also stops pages
from loading; and finding the handler by name, which would end other browsers'.

## Owned process exit classification has a 50 ms window

On unexpected transport loss for a process Strider launched, use an exit status already known or wait up to 50
ms on the live browser clock before disconnect cleanup can signal the child. An exit code gives `BrowserClosed`,
a confirmed signal gives `BrowserCrashed`, and expiry with unknown status gives `ConnectionLost`. Explicit close
and attached clients skip the wait. The same rule ends an independent stock WebKit MiniBrowser's context and its
targets while the main connection stays open. Classifying immediately would miss exits when the pipe or socket
closes before the child exit notification. Waiting indefinitely could leave those lifetimes open forever when
the connection breaks and the process survives. A PID liveness probe can still see a dying child as alive at
transport loss and cannot supply its exit code or signal.

## Only an explicit close ends an attached browser

Closing the scope of a layer that connected to a running browser disconnects from it and never closes it, while
`browser.close` ends the browser for every client, attached or launched: CDP's Browser.close, BiDi's browser.close,
then a wait for a launched browser's exit, or else the connection's end. On a launched browser it is the close the
layer would send as its scope closes, run early, or, for a Firefox on a temporary profile, the quit the layer skips
for a signal; either way the release then has nothing left to do. An attached browser is often someone else's, such
as a developer's Chrome or a shared remote browser, so ending it as a side effect of a scope closing would surprise
its other clients; closing it is an action the program asks for. Closing attached browsers on release was rejected
for that reason, and a `close` that only disconnects an attached browser, as Playwright's does for `connectOverCDP`,
was rejected because disconnecting is already what the scope does. Stock WebKit's inspector and Automation protocols
have no command that ends the browser, so its capability table lists `browser.close` as unsupported rather than
`close` doing nothing there.

## Declarations belong to the connection that made them

A viewport, a route, or any other declaration belongs to the connection that made it. When two programs attach to one
Chromium, `page.viewportSize` gives each the size it declared itself, and `None` where only the other program set one.
So a program can trust what it reads back, releasing a declaration restores its own earlier one, and sharing a browser
takes no extra process beside it. The cost is that the programs still affect the same page without Strider saying so:
the page has the size the other set, which only measuring in the page shows, and a request can pass through both
programs' routes. The protocols have no command that lists another client's overrides or routes. A server between the
programs and the browser, which is how Playwright's clients can share a context and its state, was rejected: every
program would have to connect through that server, rather than to the browser itself, to share its declarations.
Guessing the other program's settings from the page was rejected too: a measured size doesn't say whether it was
declared, or by whom.

## What a connection creates closes with it

A page or context closes with the scope that acquired it, at the latest as its connection's layer closes, on an attached
browser as on a launched one. Pages that were already open stay open. A program that attaches to someone's browser
therefore leaves no tabs behind when it finishes, fails, or is interrupted, with no cleanup of its own to write. A
process killed outright runs no cleanup, so what is left is up to the browser: Chromium removes the contexts the
connection created, with their pages, unless the experimental API made them reclaimable, but keeps a page opened in the
default context, and Firefox removes nothing. The cost is that a program can't open a tab and leave it for someone when
it exits: such a tab has to be one it didn't create. Leaving created pages open on disconnect was rejected, since every
run that didn't close its own would add tabs to a browser others use.

## Chromium screencast ownership belongs to the session

CDP's parameterless Page.stopScreencast stops the session's stream, not one acquisition. Pinned Chromium
155.0.8059.79 rejects another start with `Screencast is already active`, so consumer counting alone does not
support overlapping acquisitions. Reuse a confirmed stream without another start, while keeping each acquisition's
metrics read. If an earlier owned start is still unconfirmed, a newer acquisition sends its own start; only the
specific already-active reply (-32000) can confirm joining the earlier stream. Other errors keep their mapping,
and an already-active reply with no earlier owned attempt remains a failure. An unknown start is not silently
assumed to be a working stream. Native overlapping-consumer coverage requires newly sized frames after the
first scope closes, so frames buffered before closure cannot establish delivery. A consumer reserves
ownership before the renderer metrics read and start, and registers its idempotent scope release before either
can run. Acquisition failure releases the same reservation without waiting for cleanup. Scope closure requests interruption
of a still-running acquisition before releasing ownership; it does not wait for a held metrics reply or transport
write. The start claim checks that its reservation is still open immediately before marking the command pending,
so scope closure cannot leave a later dispatch outside the abandoned-start cleanup path. The protocol client
reports a command's wire outcome synchronously, before a waiting fiber can consume the reply, including when
that waiter was abandoned. The adapter can therefore track a successful start without transferring ownership
after reply consumption. Rejection and session end are distinct outcomes; neither creates a stream to release.
This preserves the existing session-loss error mapping rather than introducing a new error contract.

A session's live and acquiring consumers suppress stop. Confirmation for sharing is separate from uncertain
start evidence requiring best-effort cleanup. The last release stops a known stream; an abandoned
unconfirmed start releases its reservation and supplies uncertain-start cleanup evidence immediately, unless
another stop was already attempted after it. Abandonment, last release, reply outcome, and session end drive
cleanup; no grace interval or reply wait precedes the cleanup claim. This retains no consumer count indefinitely
and cleans even a start that never replies. A later rejection adds no cleanup, but cannot undo a stop already
issued for uncertainty. A stop before a future consumer reserves ownership is valid; a stop while that consumer
is acquiring or live is forbidden. A later success can establish another cleanup need; it still
cannot stop a newer consumer. Sharing requires confirmation from a start with no stop dispatched since it;
a late reply from before a cleanup exchange cannot prove the stream survived that stop. Command metadata retained for a late reply lasts until that reply or session end,
as it does for other resource-creating commands. Session end clears the ownership state.

Stop claims the session synchronously before its exchange begins. New consumers may reserve and read metrics,
but cannot send start until that exchange finishes. The whole exchange, including writing to the transport and
waiting for confirmation, runs interruptibly under a fresh one-second browser-clock budget; it clears the
acquisition's protocol deadline. A canceled caller waiting behind stop needs no start cleanup. Cleanup is best
effort and does not retry a failed stop. A transport that ignores interruption can outlive the budget; bytes already
accepted by a transport can still reach the browser. Missing confirmation does not prove native release.
The built-in pipe and WebSocket transports preserve command order on their connection. Frame delivery and acknowledgements are coordinated across the session's consumers.

Rejected: issuing another start for every confirmed-stream consumer, which Chromium rejects; independent finalizers or unconditional late-success stops, which stop another consumer's stream;
counting abandoned acquisitions until their reply arrives, which can retain ownership forever; waiting a grace
interval for an unknown outcome, which adds a hidden delay without proving success or failure; serializing entire
start/reply exchanges, which blocks a newer acquisition behind an abandoned start; registering cleanup after
consuming a reply, which needs a separate interruption-safe ownership transfer; and timing only stop's reply
wait, which leaves a blocked write outside the cleanup budget. The acquisition's renderer readiness read and
deadline remain in force, with no retries, activation lease, or public options added.


Video shares this session stream with user screencasts. A frame is acknowledged once after every current consumer
has taken it, or released its scope; a fast consumer cannot acknowledge for a slower one. The session retains its
latest image for a consumer joining an idle confirmed stream, without another acknowledgement. An acquired
consumer that stops reading holds back new frames until its scope closes. This bounds native frame production
without blocking the page's renderer. Rejected: acknowledging separately per consumer, which bypasses backpressure,
and restarting the native stream for an idle join, which disrupts existing consumers.

Viewport overrides do not restart an active Chromium screencast. When a viewport changes, Chromium discards the first
frame at the new size while reconfiguring capture and relies on a passive refresh frame to deliver the resized image.
In Chromium before 160 (fixed in upstream commit `af45de43c371`, `crbug.com/216815984`), a failed initial readback
before first paint or across a navigation leaks Viz's pending-frame count, suppressing passive refresh frames for the
rest of that stream; no resized image then arrives unless a later repaint supplies a new frame, while passive
refreshes remain blocked. Rejected: issuing `Page.stopScreencast` and `Page.startScreencast` on viewport changes,
which couples viewport emulation to screencast ownership, resets Chromium's in-flight frame backpressure across
resizes, can fail active-frame checks during concurrent navigation, misses non-resize dropped refreshes, and becomes
obsolete once Chromium 160 rolls out. Callers on Chromium before 160 wait for first paint before starting a screencast
or trigger a repaint after resizing.

## Capabilities extend through explicit services; emulation stays separate

A capability is native or `Unsupported`: native support uses a browser channel Strider speaks, and the capability table records why unavailable support is refused. A backend gains support only through an optional service explicitly provided to its browser layer, with the table reflecting that service and the caller's capability handle unchanged; Chromium's optional `VideoWriter` is the existing precedent. An emulation must be a separate capability with documented fidelity limits. A fallback between native and emulated capabilities must be the caller's explicit choice, and its result must identify which one it acquired. Separate capabilities preserve the meaning of native support while optional services let callers supply backend extensions consistently. Rejected: silent emulation fallback, which hides a fidelity drop and violates nothing implicit; and refusing all layering, which leaves callers to build inconsistent extensions themselves. Emulated authenticator and fallback APIs remain unbuilt, with their shapes undecided. This rule adds no Firefox channel: virtual authenticator acquisition on launched and attached Firefox remains `Unsupported`. Re-encoding a backend's own capture with that browser's own encoder is native, not emulation: stock WebKit's JPEG or WebP screenshot is the PNG `Page.snapshotRect` writes, re-encoded in the page by WebKit's `createImageBitmap` and `OffscreenCanvas`, so its pixels and its encoder are both WebKit's. Rejected for it: an optional encoder service, as `VideoWriter` is, which would make those formats need setup from the caller; and a codec in Node, which adds a codec to the core package, as bundling an image decoder was rejected before.

## Firefox turns scripts off and cancels downloads through its own internals, only when the launch allows system access

Firefox has no WebDriver BiDi command to turn scripts off (`emulation.setScriptingEnabled` is unimplemented, Mozilla
bug 1982564), so Strider sets Firefox's own per-tab switch, `BrowsingContext.allowJavascript`, through its privileged
channel, and only on a launch whose caller names `Firefox.LaunchOptions.allowSystemAccess`. It is the one
non-standard channel Strider speaks, kept to fixed scripts for this one setting, and it gives Firefox's own behavior
(scripts actually off, `<noscript>` shown), not an emulation; a check at connect reports the capability unsupported,
naming what is missing, when a Firefox release removes the internals it relies on. Rejected: opening the channel on
every launch (it turns the remote endpoint into a way to run code as the user, which no caller should get unasked);
waiting until Firefox implements the command (no one at Mozilla is working on it); and a CSP header through
interception (an emulation, which the rule above keeps a separate capability). Media emulation doesn't use the channel.
Canceling a download uses the same channel and the same option, since WebDriver BiDi has no command for it either:
Strider finds the download in Firefox's own download list by its tab, URL, start time, and a target path in the
folder Strider set, and discards it with `Download.finalize(true)`, which BiDi then reports as `canceled`; when that
doesn't pick out exactly one download it fails and cancels nothing, rather than risk canceling another. The connect
check covers each use apart, so a missing internal refuses only the capability that needs it. Rejected: matching by
start time alone (another download can share it); `Download.cancel()` (it keeps the partial file as a paused download
that BiDi never reports ended); and leaving cancel `Unsupported` until the specification adds a command.

## Video files use an optional writer service

`VideoWriter` consumes timestamped JPEG or PNG images and a destination with fixed dimensions, and completes with
the finished file. Chromium reads it optionally when connecting and advertises video only when one is provided;
Firefox never reads it. `layerFfmpeg({ path })` requires `ChildProcessSpawner`, installs nothing, and never searches
PATH. The video consumer keeps source timestamps relative to recording start, prepends the first picture at zero when its normalized capture time is later, and sends the last picture once more at stop time so a still ending lasts until stop. The zero-time copy gives files a picture from recording start and avoids FFmpeg end-relative seeks adding a nonzero start offset. It belongs in the core so custom writers and polled WebKit receive the same timeline. An already-zero or cached first capture needs no additional copy. Both boundary copies reuse their image without another source acknowledgement. Shifting every capture timestamp to the first capture is rejected because it loses recording-relative trace alignment; changing only the ffmpeg writer leaves other writers with different timelines. Each native Chromium stream anchors its first timestamp to local monotonic receipt time and maps subsequent browser timestamp differences, capped at each frame’s local receipt time; a missing timestamp uses local receipt time without changing the anchor. The core holds backward times at the preceding frame time, including transitions from receipt fallback, until source time catches up. This preserves later timestamps without asking ffmpeg to repair decreasing input. Initial capture/transport latency cannot be measured from these events and is included in the first-frame alignment. Capping at receipt prevents a forward browser-clock jump from extending the recording past stop. Since the anchor includes the first delivery’s latency, ordinary decreasing delivery latency can also reach the cap and shorten source intervals. A backward clock jump can flatten frames until source time catches up; heuristic re-anchoring is rejected because the events do not distinguish clock corrections from delivery latency and no threshold is required by the recording contract. Mapping browser epoch time through the client epoch is rejected because connected browsers can have different host clocks. WebKit uses its sample completion time. `layerFfmpeg` streams Matroska images with millisecond timestamps and encodes VP8 with timestamp passthrough. Fixed 25fps pacing is rejected as the default because idle copies spend CPU and file space and delay a paint by up to 40ms; a caller who wants a constant rate opts in with `fps`, which `Destination` carries. `layerFfmpeg` resamples to it itself, each frame showing the latest image at or before its time and the file ending at stop rounded up to a whole frame; leaving the conversion to ffmpeg is rejected because its end is inferred, and was wrong for both slow and fast sources. Firefox records natively, so there `size` is a box the page fits inside with its shape kept and no padding, and `fps` a ceiling, not a constant rate: padding or re-encoding its file would emulate a native capability, which the capability rule rejects, and the docs state the difference instead. Strider fixes
the output dimensions in `Destination`: the caller's `size`, or by default the viewport in CSS pixels at acquisition scaled down to fit 800 by 800, as Playwright does, rather than the first image's device pixels, so a file's size doesn't depend on the device scale factor or on what the first image happened to be. Without an emulated viewport it is read where a navigation can't interrupt it, Chromium's `Page.getLayoutMetrics` on the page's session and an 800 by 800 box Firefox fits the viewport inside, and on WebKit, whose window size through Automation includes its toolbar, from the first picture; measuring `innerWidth` in a page realm is rejected because a navigation started with the recording destroys the realm and fails acquisition; the writer must output every frame at exactly those dimensions,
scaled to fit, centred, and padded black. The writer owns pixel fitting because it has the codec; Strider owns
that policy, timestamps, acknowledgements, and lifetimes. `layerFfmpeg`'s quality is fixed rather than an option: constrained-quality VP8 (CRF 8, quantizer 0 to 50, a 4 Mbit/s average target that bursts allow exceeding) in real-time mode with `-cpu-used 8` keeps small text legible at desktop size, where libvpx's 256 kbit/s default does not; Chromium's screencast asks for JPEG quality 90, which also enlarges native trace frames. An option is rejected for now because a caller with another trade-off can provide a `VideoWriter`, and adding one later is additive. Reusable writer conformance checks decode changing and odd-sized
inputs to verify output dimensions and padding. Its file lives at the caller's `path`, written beside it and moved there at the end, or else in the context's downloads directory on Chromium,
or the explicitly named output directory on WebKit. Scope closure
or normal source termination ends input and allows `Deadline.DefaultBudget`, as read when the capability is
acquired, on the browser clock to finish a started writer, even while the caller scope stays open. The finish stays
bounded because scope close waits for the writer; a fixed five seconds is rejected because what is left to encode
at the end depends on the machine's load, not on Strider, and a limit only while input is read is rejected because
the writer's progress after input ends is not visible. A recording that ends before its first image while its source is live gets one, a Chromium screenshot or WebKit's capture in flight, within the same budget and stamped no later than the stop time, so a static page or a short recording still writes a file that runs from start to stop. Chromium's screenshot wins over a screencast frame that arrives while it is taken, which is kept only for when there is no screenshot, and dropped when the connection was lost: the screenshot makes the page draw, while the frame can be a copy of the surface from before the first paint; taking whichever arrives first is rejected for that reason, though it would end the close sooner; failing at once is rejected because whether a frame has arrived is a race the caller can't control. A source that ended before any image fails without starting a writer; source failures
retain their errors. A failed or unfinished writer fails
`file` with `BackendFailure`. Native traces select video when available. Rejected: adding the writer to the
capability's requirement channel, which would require Firefox callers to provide an unused service; naming the
whole file-writing service `VideoEncoder`, which clashes with the DOM's WebCodecs name; and baking ffmpeg into
the adapter, which would prevent later WebCodecs, key-frame, and PNG/polled-source implementations from using
the same boundary. In-browser preparation is rejected: even an isolated world shares the page's renderer main
thread, so base64 transfers, decoding, canvas drawing, and re-encoding at 25fps compete with the page under test;
navigation destroys the realm and JPEG re-encoding loses quality. Core fitting in Node would require an additional
codec dependency; no implicit external image tool is introduced.

WebKit reads it only with an explicit polling interval and output directory on its layer; a writer alone
leaves video unsupported. PNG polling has renderer cost and misses intermediate states, so it is never
inferred from writer availability. The interval is finite and positive with no hidden default: the library requires the caller to choose it, while `strider start --ffmpeg`, the caller here, chooses 100 ms and says so in its help. A writable directory owned by the caller keeps video independent of unsupported WebKit downloads. The first PNG is
immediate, subsequent serial captures wait the configured interval after completion and any backpressure, and
navigation target replacement does not end the page proxy recording. Actual page, context, or connection end is
observed independently of writer reads. Rejected: enabling polling whenever a writer is supplied, claiming
polled output is a native capture, and enabling downloads merely to supply a video destination.

## A tap needs no touch emulation

`tap` sends a touch start and end whether or not the context emulates touch. Sending a touch and making the page
believe it has a touchscreen are separate: `emulation.touch` is for a page that looks for touch support before it
listens, and a page that simply listens for touches gets them without it. A test can then tap on Firefox, whose
WebDriver BiDi takes touch input but has no touch emulation. A backend that can't send a touch, as stock WebKit can't,
refuses the tap with `Unsupported` (`input.touch`). Rejected: Playwright's rule for its page, frame, and locator taps
and its touchscreen, which fail unless the context was created with `hasTouch`: on stock Firefox no context could meet
it, so `tap` would be lost there.

## Touch emulation applies from the next document

`emulate({ touch: true })` on a loaded page gives touch event handlers, such as `ontouchstart`, to its next document,
as turning JavaScript off waits for one, and the document already open keeps its DOM, its form values, and its
scripts' state. A caller who wants touch from the first document sets it in the context's options, and one who wants it
on an open page reloads it, in code a reader can see. Playwright has nothing to match here: its touch is a context
option, `hasTouch`, set as the context is created. Rejected: reloading the page when touch changes, as Puppeteer's
`setViewport` does, which discards state the caller didn't ask to lose.

## Expectation observations

Expectation history contains observed values and diagnostic error entries, and `last` is its final entry.
For locator expectations, page values must reach Strider before the deadline; with neither a page value nor a
diagnostic error recorded, history is empty and `last` is absent. Late replies do not update a returned failure.
A page can evaluate a value without delivering it in time, so a strict deadline cannot guarantee a page value.
`Expect.that` on an effect keeps the last value a check returned as `last`, and starts no check once the deadline
has passed. Only when no check returned a value does it record `{ error: "a check was still running at the deadline" }`
for the unfinished check; this diagnostic describes that check rather than a value. A check cut off by the deadline
says less than the value before it, which is what the caller needs to see why the condition didn't hold.
The deadline bounds the first check as it does the later ones, so an expectation inside a step with two seconds left
stops checking when they run out, even when the page has stopped answering. A deadline shorter than one round trip to
the page can therefore fail with no observation though the condition already holds. Explaining a locator's failure (its
`nearest` and `suggestions`) may then take up to a second more, under a budget of its own. To check once, now, use a
read (`read*`, `is*`), which never waits for the condition.
Rejected: inventing a page value Strider never received, and waiting past the deadline for a reply, which breaks
the caller’s budget. Playwright does the second for its first check, which runs outside the assertion's timeout: a
condition that already holds passes under a timeout of 1 ms, but a page that doesn't answer holds the assertion past
its timeout. Changing how observations are collected is not required by this contract.



## Page-function expectations

A predicate that runs in the page is one named expectation, `Expect.toSatisfy`, over a locator's one match. Each
check finds the match and calls the function in the caller's isolated world, as `locator.evaluate` does, and the
engine waits for the next page change between checks; user code never runs in the engine's world. A throw fails
it at once, as an evaluation's throw fails a read. Rejected: locators found by a function and predicates as source
text, which would put user code into every resolution of a locator and leave locators that can't describe
themselves in errors, traces and suggestions; an `Effect` form, which would overlap `Expect.that`; and retrying
while the function throws, which hides the page's error until the deadline. Locator handlers run on each change
signal while the function is pending, and one still running when it answers finishes before the answer counts, with
no second check: the answer is an observation of the page when it was made, as a holding check is for the other
matchers, and the function may be waiting for exactly what the handler does, such as an overlay's dismissal.
Rejected: checking again after any handler ran during a check, which never ends when each call reveals what a
handler dismisses.

## Diagnostic evidence at failure

An error's diagnostics are a snapshot of what its operation and steps know when it is built. A write starts
uncertain even after an earlier write was confirmed; a successful adapter reply or explicit browser rejection
records acknowledgement of that call. Evaluations explicitly sent as writes use the same reply recording;
read-only evaluations cannot confirm an earlier write. Engine actions record their applied answer, and a guard's proof that
input did not reach the page remains `NotSent`. Adapter methods may send several protocol commands; their overall
reply is not a delivery ledger for those commands.

Cleanup reports evidence owned by the operation: completed or failed input recovery, and pending abandoned
creation cleanup. It preserves existing resource owners and cleanup budgets. A summary gives known failure
precedence over pending work, pending over completed, and completed over no cleanup; the first known failure
supplies the cause. A step contributes its cleanup before the enclosing operation builds its error.

Rejected: waiting past the deadline to obtain a final cleanup answer; transferring ownership to diagnostics;
letting future scope finalizers rewrite earlier errors; treating any adapter failure as a browser rejection;
and preserving an earlier acknowledgement across a later unanswered write. These would respectively change
timing, lifetime, snapshot semantics, or the evidence available to decide whether repeating an action is safe.

Overlapping calls and steps retain uncertainty until each write has an acknowledgement. Ending a wait without a
reply, including interruption, leaves that outcome uncertain when another overlapping call replies later. If all
writes are acknowledged, any rejection takes precedence over successful replies. A later independent write starts
with fresh evidence. A step that succeeds after handling a known missing reply cannot infer confirmation from its
success; a manually marked send can still be confirmed by a successful step. Recovery releases are writes too, so
acknowledgement alone does not prove that the requested gesture was dispatched.

Rejected: counting only calls still running, which loses uncertainty when a wait ends before another reply;
and allowing one reply or a successful error-handling step to confirm the other writes in its operation. Dispatch
bookkeeping is acquired and released with interruption-safe finalizers; it adds no wait, deadline, or resource owner.

Dispatch overlap follows writes, not the lifetime of every enclosing step. A read-only step can remain active
while several independent writes finish; it contributes no dispatch evidence and cannot retain a previous
acknowledgement or overwrite a later guard result when it finishes. Actual call lifetimes propagate through
enclosing operations as they start and end. Manual sends participate until their guard, confirmation, or step
completion settles them. A tracked call takes over its caller's preparatory manual send annotation; confirming
or guarding a different manual send cannot erase a concurrent call's missing reply, even after that call's wait
has ended. Rejected: using every active step as an overlap member, which lets unrelated read waits hide later
evidence and keep already finished write groups alive.

A guard cancels only its source record's tentative send. In that record, it restores `NotSent` for the guarded
gesture. In enclosing records, an overlap consisting only of guarded child sends contributes no new delivery
evidence, so the evidence from before that overlap survives. A completed or unanswered unrelated write in the
overlap still takes precedence. Rejected: forwarding a child's cancellation as replacement of an enclosing
operation's prior evidence, which could claim safe retry after an earlier write had reached the browser.


Generic expectations classify observations from the exact library-produced `page.url` Watchable and `page.title`
effect by source identity, including each fresh title getter and library access guards. Both watching and polling
attach this metadata to the failure when it is created; it follows rethrows of that same object, and each trace
export applies its chosen diagnostics preset. Dedicated matchers retain their expected-value redaction; generic
condition descriptions remain user-authored text. User transformations, including `Watchable.map` and `Effect.map`,
and reconstructed failures do not inherit source classification, because arbitrary transformations can change both
type and meaning. Rejected: guessing from strings, retaining URL/title classification through arbitrary mappings,
and parsing generic descriptions as dedicated matcher syntax. This is source metadata, not general secret tracking.


Vitest failure tracing is opt-in on the browser layer, with recording state owned by each bound callback and its
captured test identity. The shared backend never owns a callback's recorder, so concurrent tests and retries keep
their own metadata and attachments. Adapter recordings default to per-action screenshots, DOM snapshots and
network capture, with screencast off; explicit settings can reduce capture, and disabling network requires
disabling snapshots. These defaults make failed-test traces useful without changing direct `Trace.record` calls.
The adapter's stable parts don't depend on the experimental `Trace` module: `TraceOptions` spells out its own fields,
and Trace is imported dynamically when a context is first enrolled, once per test file (per worker when Vitest's
`isolate` is off), only on a Browser version with the major and minor the adapter was built with, and not lower.
Otherwise one warning says why and tests run untraced with their usual result and attachments, so a change to Trace
reaches only tests that trace.
Rejected: changing the general recording defaults, which adds capture cost outside tests; owning recordings
in the memoized browser layer, which shares one callback's identity with later callbacks; and importing Trace
statically, which would stop every test, traced or not, from loading or type-checking when Trace changes.

A trace captures an action in Playwright's three phases: before it, as it writes its first input, and after it, each
with a screenshot under `screenshots: "perAction"` and DOM snapshots under `domSnapshots`, the target marked in the
last two. A navigation writes no input and has two phases; `Page.screenshot` gets snapshots before and after. The
trace viewer, a trace's only consumer, is built around these phases and shows empty Before and Action tabs without
them. Rejected: one screenshot after each action. A screenshot before an action mostly repeats the previous action's
after, but without all three the viewer can't show the page at the input.

## Operation caller stacks

Capture six caller frames in the operation constructor before calling the formatting helper,
and defer formatting until a recording or failure rendering needs the frame. This keeps construction-time source
links for prebuilt operations while reducing work on every unrecorded successful call. When capture is enabled but
no user caller is available, retain the operation name without a location in failures, and omit unavailable source
locations. The informational name is an accepted trade-off for avoiding eager formatting: Effect's frame contract
cannot lazily omit a node. Reject eager caller resolution on every success and dependency changes to remove that
rare location-free line. Capture remains independent of recording so failures outside recordings and operations
built before recording retain their callers.

## Sent-header waits end with their owner

Sent-header waits end when a hop is evicted or loses its owning frame, worker, context, page, or browser connection,
returning already-attributed sent headers or the immutable request snapshot. Removing a frame includes its
descendants and leaves unrelated owners alone. Owner loss does not imply a network failure. Waiting until the
deadline after the owner is gone was rejected because no further report is assured. Late attributable headers
may still update retained data without reopening settled waits or rewriting flushed recordings; guessing across
redirect hops was rejected because attribution must remain correct.

## Context proxy routing and authentication

Route a context through an HTTP proxy at its creation, leaving omitted proxy settings unchanged. Loopback
(`localhost`, `*.localhost`, `127.0.0.1`, and `::1`) and link-local destinations go through the proxy like any
other, and only the context's `bypass` entries go direct, because a bypass the caller didn't write puts local test
traffic outside the capture and egress control a test relies on a proxy for. Chromium gets `<-loopback>`, which
lifts its implicit direct rules; a launched Firefox's profile lets a proxy carry loopback; stock WebKit's process
environment lists only the bypass entries and its own inspector address, which the browser reaches through the same
resolver. An attached Firefox carries loopback only if its own profile allows it, which a connection can't change.
Rejected: keeping loopback direct, as each browser does by default, and a `bypassLoopback` flag, which would be a
second way to say what a `bypass` entry already says. A launch's default context takes its proxy as the whole browser's (Chromium's command
line, the Firefox session's capability, stock WebKit's first process), because the default context exists before any
context option could reach it; Chromium and Firefox would give that proxy to every later context, so a context
created without one is set explicitly to go direct rather than inherit a setting it never asked for. Rejected: a
separate browser-wide launch proxy that later contexts inherit, which would route them through a proxy nothing in
their own options names. Use native per-context proxy settings on CDP/BiDi and isolated process environment
overrides for launched stock WebKit, whose command-line proxy setting does not apply in automation mode. Keep
proxy credentials separate from endpoint URLs and Redacted through protocol encoding. Answer only positively
identified proxy challenges, once per request, retaining website auth routes. Reject WebKit credentials and
configured credentials on attached Firefox. Firefox reserves each endpoint's credential pair (including none)
synchronously before creation and retains it for the connection lifetime after successful creation or an uncertain
outcome, because its native proxy auth cache crosses context boundaries and survives removal. Each pending creation
owns a share; confirmed pre-creation rejection or confirmed unused rollback releases only that share. Reject both
permanently pinning credentials on a definite unused failure and clearing another creation's pending or retained binding. Reject silently reusing another context's credentials, clearing a shared cache,
preemptively sending secrets, modifying the parent environment, and inserting an HTTP relay or browser-process
shim to disguise unsupported isolation. Bypass host matching stays native and is stated in the API; do not accept
unverified wildcard or CIDR configurations. Accept a SOCKS or HTTPS-to-proxy endpoint only where a backend's native
setting was verified to carry it, with one meaning everywhere: SOCKS4 resolves names at the proxy, so Chromium,
whose SOCKS4 resolves them locally, refuses it; HTTPS-to-proxy stays Chromium's, since Firefox's BiDi settings
can't express it and WebKit's context certificate settings don't reach the proxy; a leading-dot bypass matches
subdomains only, which WebKit's GLib resolver can't express. Each refusal names its capability. Rejected: emulating
SOCKS4a or a suffix rule with a relay, and passing SOCKS credentials through WebKit's process environment. Like
the rest of the proxy support, these are native settings of the context that asks, per [Pay for what you use](#pay-for-what-you-use).

## Native passkey testing

Virtual authenticators use native Chromium WebAuthn and belong to one page's scope, with one live acquisition per page so cleanup cannot disable another caller's environment. Credentials may be explicitly exported and imported into a second page or popup; those copies keep separate signature counters. Chromium's native environment follows a frame tree rather than a browser context, so context-wide sharing is not offered. Replacing `navigator.credentials.create/get` with a shared JavaScript implementation was rejected because it would test our emulation instead of the browser's WebAuthn. Firefox's classic WebDriver commands are outside Strider's BiDi transport, and stock WebKit's declared Automation credential commands are not implemented; these backends refuse acquisition rather than substituting behavior.

## Shared snapshot and role-filter states

Snapshots and role filters use the same pressed, expanded, and selected readers, with positive snapshot markers only for exactly true, and `pressed=mixed` for a mixed pressed state. Preserve the documented query defaults and ASCII case-insensitive keywords without trimming, rather than introducing browser-dependent accessibility error handling or new malformed-token defaults. Native option selection and details open state take precedence over ARIA; open ordinary details is a native exception to snapshot role gating, without admitting group expanded filters or adding summary semantics. Reject independent attribute-only snapshot parsing because it contradicts query results, and reject copying browser accessibility trees because their native/ARIA conflict resolution can differ from Strider's existing native-property query contract.

## Snapshot depth keeps a sole text child

A snapshot's `depth` counts text runs as nodes, but a node at the last level keeps its children when they are exactly one text run, and drops them otherwise. This matches Playwright, and it keeps the leaf text of a list item or paragraph at the limit, which otherwise came back blank while a button or heading kept its label as its name. Rejected: counting every text run as a level with no exception, which loses that text; and never counting a node's own text against `depth`, which is broader than Playwright and would keep text beside dropped elements.

## A snapshot node keeps a name its content repeats

A snapshot node keeps its accessible name even when its content repeats it: a heading that holds only a link shows the name on both. Only a sole text child equal to the name is dropped, white space aside where the name comes from content, which spaces its parts differently from text. So the accessible name read in a snapshot is the one `getByRole` and `Expect.toMatchAria` match, and can be copied into either. Playwright's default `ariaSnapshot` keeps these names too. Rejected: leaving out a name that the printed descendants repeat, as Playwright's AI mode does, which saves a few repeated words but shows a named heading or link as if it had no name.

## A snapshot never waits

A snapshot reads the page as it is, and never waits for an element to appear or for the page to load. A locator that matches nothing fails at once with `NoMatch`, and a page that has only committed can read as empty. So an agent, or a diagnostic taken after a failure, gets a prompt and true answer instead of hanging on a missing element or a stalled resource, and waiting is one explicit step: `Expect`, or the navigation's `waitUntil`. The agent tools' `newPage` and `goto` take that step, since they [wait for the parsed document](#agents) by default; the tools' snapshots don't wait either. Rejected: waiting by default, as Playwright's default locator snapshot does for its element, which makes a missing element cost the whole deadline; Playwright's AI mode tries a locator once and throws.

## A snapshot includes its iframes' content by default

A snapshot places each visible iframe's content under the iframe, cross-site frames included, with refs that act inside them, so one read holds what the page shows. With `frames: false` it stops at each iframe, which keeps its ref and has no children, so a baseline of the host page doesn't change when an embedded page does. Playwright's AI mode includes frames, and its default mode stops at them. Rejected: stopping by default, which would leave a payment form or an embedded editor out of the read with only an empty `iframe` node to show for it. `Expect.toMatchAria` doesn't look inside an iframe either way; a locator made through `page.frame` does.

## A ref names a locator by generating one in its page

`normalize` turns a locator, a snapshot's ref included, into an ordinary locator: the engine in the element's document generates the first of the queries a person would write (test id, role and name, label, placeholder, alt text, title, text, then CSS from an id or `name`, then tag and `nth`) that matches that element alone there, and each iframe on the way is named the same way in the document that holds it, through the runtime's frame tree, so cross-origin frames work. Nothing is stored in a snapshot for it: the ref table is already in the page, and a locator generated at the time it is asked for describes the page as it is then, not as the snapshot saw it. Recording a locator for every node when the snapshot is taken was rejected because it would cost every snapshot the generation for refs that are never normalized, and those locators could already be ambiguous by the time they were used. Returning the chain that reached the element was rejected because a ref, or a positional chain, isn't what a person would write and doesn't survive a re-render.

## Route declaration boundary

A route is in force for requests that start after its declaration returns. On Chromium, requests already underway without response interception may miss a later response route; existing response pauses select the current routes by precedence. On Chromium, a route added while a dialog is open, on a page with no route yet, can miss the request the page's script starts as that dialog returns (Chromium's request interception, below). A document restored from the back/forward cache is an exception too, for the requests it starts before it has the interceptor again (the same section). This follows the browser's selection of interception stages at request start while keeping later handler selection current. Requiring retroactive response interception was rejected because it would require pausing responses from the start even without response routes. On Chromium, a new document in an iframe that joins its page's renderer takes the interception of the session the iframe had, which ends with the move, so the browser's session intercepts while such an iframe moves. Leaving it on whenever a routed page has a cross-site iframe was rejected, since every matching request a route continues, on any page, would then pause twice.


## Removing a route lets its running handlers decide

`remove` on a route stops it claiming new requests, and a handler already running finishes within its budget, its
decision applied as if the route were still there, so a `fallthrough` reaches the routes below; the route's
interception ends once the requests it claimed are decided, as a route bounded by `times` already ended. Closing the
scope a route was registered in still interrupts what runs in it, and an interrupted handler's request falls through
to the routes below without a log, as if the route had never matched. Removal is the user's own act on a request in
flight, and Playwright's `unroute` lets the handler finish; the routes below are still in force, so a request should
not skip them. A handler that interrupts itself while its scope is open keeps the default, `continue`. Rejected:
interrupting on removal, which cut the handler off mid-decision, so the request took the default and went to the
network without asking the routes below, still in force; and continuing the request when its handler is interrupted
by a scope closing, which skips those routes the same way.

## Removing a route or binding that runs handlers

`remove` on a binding or a WebSocket route interrupts its running handlers, all at once, and separates two points:
the registration being gone (unregistered, out of every document but one that couldn't answer while a WebSocket route
was being installed, as with a dialog open, its sockets closed, its name free), and its handlers having ended. Such a
document loses the route when it answers, which can be after the registration is gone. A caller in the handler of any binding or WebSocket route gets the first: a handler waiting
for its own end, from a finalizer that can't be interrupted, never returns, and neither do two that each remove the
other's registration. Every other caller gets the second, one in another kind of handler included, as removing those
registrations waits for no handler. Closing the scope the registration was made in waits for the handlers unless one of
them is closing it, as `addLocatorHandler`'s does. Rejected: never waiting for the handlers, which is simpler and
takes from a caller outside them what it is told today, that they have ended; and waiting only where the caller is
not this registration's handler, which leaves the two-registration case stuck.

## A changed request is read beside the one the page made

A `NetworkRequest` is published when the page sends it, before any route decides, and stays the request the page made.
What a route's changes sent is recorded on the same hop once the browser has taken them, and
`NetworkRequest.continued` reads it, so a test of a rewrite sees both what the page asked for and what went out. The
read never waits, and gives `None` for a request that went on as the page made it, a refused change's included.
Rejected: rewriting the request with the route's URL, method, and body, as Playwright's request object does, because
that changes a value already delivered to subscribers and the history, and loses what the page asked for; and
giving only the request the page made, because then nothing says what a route sent.

## Pay for what you use

Optional browser features do work only when requested, within the owning context or operation. Contexts that
never request a feature gain no interception, injected instrumentation, per-action checks, or retained request
state for it. Additions must include paired default-path benchmarks so review can assess their cost. Reject
always-on preparation for optional features: unused capabilities must not slow existing automation.

## HTTP clients share a context's cookies

A program opts into a context's cookie jar by wrapping its existing Effect HTTP client. This keeps transport
configuration, response body lifetime and request execution with that client while making cookie writes visible to
the browser before the response returns. The browser stays out of these requests, so nothing is installed in a
context and no request state is retained for cookie sharing, following [Pay for what you use](#pay-for-what-you-use).
A separate request service would duplicate the client's configuration and ownership.

<a id="request-routes-fetch-through-the-programs-client"></a>

A request-phase route can explicitly use the same client and cookie sharing while the original request waits for
its decision. A separate host request can apply the effective method, body and overrides on every backend and give
each hop's cookies to the next one. Browser commands that continue the paused request can't leave it available for
the handler's decision. Evaluating a fetch inside the page would re-enter interception and inherit the page's
origin and lifetime. Proxy and TLS settings that a supplied client cannot reproduce, and inherited settings the
connection cannot verify, cause a refusal before the host client sends anything. Launch arguments, preferences
and the effective process environment can set these policies outside context options. The host fetch also needs
the client's body encoding behavior, since headers retained by a decoding transport can describe the bytes on
the wire. The handler declares that behavior at the fetch boundary, so the browser receives headers that match
the body the handler fulfills. A fulfilled body with a `Content-Encoding` means what it means in HTTP, encoded
content the page reads decoded, as Firefox applies it; on Chromium and stock WebKit, whose fulfill commands deliver
the body as content, the adapter decodes the codings browsers decode before the command. Sending such a body
unchanged would give it a different meaning per backend, and stripping the header in `Route.fetch` alone would leave
a direct fulfill inconsistent.

## Console arguments on a scoped subscription

A console message stays a value, kept in the event log, and its arguments come only through a subscription to
calls (`ConsoleMessage.nextCall`, `streamCalls`), which declares them for its page or context, per
[Pay for what you use](#pay-for-what-you-use). As a message arrives, each subscription that could deliver it claims
its arguments; delivering turns the claim into ownership in the subscription's scope, and the browser's object is
freed once no claim or owner remains. Rejected: handles on the message itself, which the log would keep alive and
every context would pay for; and counting owners only as subscribers take a message, which can't tell when all of
them have passed on it.

## Client certificates through a per-context proxy

No browser protocol Strider speaks sets a TLS client certificate for one context, so a context with
`clientCertificates` routes its TLS traffic through a loopback proxy of its own, which ends each tunnel with a
self-signed certificate only that context accepts (per page and its dedicated workers on Chromium, where CDP has no
per-worker or per-context certificate override; per user context on Firefox), and opens its own connection to the
site, presenting the matching certificate and checking the site's. Following [Pay for what you use](#pay-for-what-you-use),
the proxy exists only for that context and closes with it. Rejected: launch-wide certificate stores, browser policies,
or browser-root `Security.setIgnoreCertificateErrors` on Chromium, which reach sibling contexts; and refusing plain
HTTP on Firefox, whose user contexts take no PAC proxy, which would break `http://` pages there.

## Cooperative readiness checks

Opted-in checks use a separate document- and operation-bound execution protocol, sharing the ordinary readiness
and evaluation helpers, following [Pay for what you use](#pay-for-what-you-use). Single-use continuations yield to
the host before checking; callbacks invalidate samples and final checks can restart before application. Sessions
own and dispose their timers, observers and DOM references on every exit. Expired answers are serialized separately
for single-use delivery, bounded by 64 entries, one MiB of estimated UTF-16 string storage and a 30-second retention
period; cancellation, consumption and navigation clear them earlier. The host reports unavailable evidence rather
than silently restarting after eviction on the same document. An in-flight wait reports departure separately from disposal; no departure cache is retained. Otherwise,
disposal triggers rerouting only when resolving the target and ancestor chain proves movement, always under
the original deadline. A bounded read-only finish handoff can collect timeout evidence after the
operation deadline without applying anything. Rejected: retaining live sessions for delivery, which keeps DOM state
and wait resources alive, and discarding an expired answer immediately, which loses observations while the host
holds the continuation. Ordinary loops have no handler branches or continuations. Rejected: host preflight around a whole waiting round, which misses its internal retries; racing
an observer against an already-running check, which cannot prevent that check from passing or applying; and
always-on hooks in ordinary loops, which charge unused contexts for the feature. Cross-frame host probes remain
sequential observations, not an atomic browser snapshot.

## Request failure observations

Request failure reads inspect the existing bounded hop index immediately, using the original request instance,
or the request Strider handed a route handler for that hop, and its live owner. Which navigation or worker owns
the request is read from the retained hop, not the caller's object, which a route may have been handed before the
request event named them. Missing retention and owner loss are unavailable observations, never evidence of network
failure; returned data can be saved independently. This preserves bounded memory and avoids new work in unused
contexts. Waiting, automatic retention, and replaying decoded snapshots were rejected for this read; scoped
retention belongs to operations that explicitly request it. Cancellation is known only from protocol evidence,
not inferred from error text, so BiDi leaves it unknown.

## Editability reads share editing rules

`isEditable` reads the same predicate as editing actions and `toBeEditable`: an enabled text or settable
input, textarea, or contenteditable element that is not read-only. Unsupported kinds return false so callers
can branch on the predicate without handling a type error. Visibility and inertness remain separate checks.
Rejected: a broader read-only definition accepting selects, checkboxes, or ARIA-only textboxes, because a true
read would then describe kinds Strider's editing actions do not accept. This preserves existing action
semantics rather than adopting Playwright's broader kinds and unsupported-kind exception.

## Explicit DOM event constructors

DOM event dispatch explicitly selects a native constructor, defaulting to Event independently of the event name.
Initialization crosses by value under the existing evaluation serialization contract, and the target document
constructs and dispatches the event. This keeps application events and native event fields explicit across
browsers. Reject name-to-constructor inference tables and emulation of missing constructors or touch dictionaries:
those hide browser differences and make the library define DOM behavior. Missing constructors are typed refusals.

Dispatch follows [Pay for what you use](#pay-for-what-you-use): its event function is sent only when invoked.

## Dropping onto an element

`Locator.drop` has the page dispatch the drop's events with a `DataTransfer` made there, and fails with
`DropRefused` when no `dragover` handler accepts, after `dragleave`: a test that drops expects the drop to land,
as Playwright's does. A synthetic `dragTo` to a refusing target still succeeds, since a drag that isn't dropped is
an ordinary gesture. Dropped files are read by the library and built in the page from their bytes, over the
upload's chunked transfer, on launched and attached browsers alike. Rejected: dropping native paths, which a
page-made `DataTransfer` can't hold and only Chromium's own drag input takes, so a drop would differ by
backend; `FileInput.remote` paths therefore can't be dropped.

## Shared DOM roles

Role assertions, role locators, and snapshots use one DOM role computation, retaining HTML-AAM `generic` roles for plain elements such as `div`. This keeps existing locator and snapshot meaning consistent even where Playwright omits generic roles. An implicit `generic` is only HTML-AAM's fallback for an element with no role of its own, such as a bare `a`, a `span`, or an element whose role token is unknown, so it takes the name its author gives it with `aria-label`, `aria-labelledby`, or `title`, as in the browsers and Playwright; only an explicit `role="generic"` prohibits a name (an editor with a non-empty `aria-placeholder` is still named, as under any role that prohibits a name), and a presentation conflict on an element whose implicit role is `generic` is resolved as for an element with no role. Presentation conflicts and required-child inheritance are resolved in that shared computation, including inherited-role exceptions on the child and cancellation on its parent. Tabindex focusability uses HTML integer parsing: skip ASCII whitespace, accept an optional sign and leading ASCII digits, and ignore trailing text. This agrees with native focus behavior for `0.5` and `2abc`; copying Playwright’s JavaScript number conversion would reject `2abc` and accept non-ASCII leading whitespace. Focusable, for that conflict, means what takes focus: an element that isn't disabled and is one of these: an element with an integer `tabindex`; a button, select, textarea, or input other than `hidden`; an `a` or `area` with `href`, or an SVG `a` with `xlink:href`, outside an editor; and an editing host or the body of an editable page. Inheriting editability, having its own `contenteditable` inside another editor, being a link (HTML or SVG) there, or being a `details` doesn't by itself make an element focusable. So unlike Playwright's, a link in an editor and a `details` element with no `tabindex` or global ARIA attribute keep `role="none"`, as in Chromium. Rejected: a matcher-specific role model that changes the meaning of the same element between querying, asserting, and inspecting it; copying upstream inheritance where it conflicts with ARIA's focusability or global-property exceptions; dropping the implicit `generic` role to match Playwright, which would change what role locators and snapshots find; and prohibiting a name on an implicit `generic`, which drops labels the browsers and Playwright keep.

The role computation knows the roles Playwright knows, and passes over the others Chromium knows: ARIA 1.3's newer
ones, such as `comment` and `suggestion`, and those of the graphics and digital publishing modules. Markdown renderers
and document converters write footnote links as `<a href role="doc-noteref">`, and they stay links to a query and a
snapshot, as in Playwright; only [names from content](#names-from-content-follow-the-descendant-rule-of-w3caria1821) go
by these roles. Rejected: giving them as Chromium does, so that `getByRole("link")` would no longer find those links
and a snapshot would no longer call them links.

## Retrying CSS assertion cardinality

CSS expectations retry missing and multiple matches until exactly one element matches, even under negation.
A transient duplicate during a render should settle under the same deadline as a transient wrong style; negating
the value comparison must not let an absent or ambiguous element satisfy it. This follows the existing
single-element expectation engine. Rejected: immediate multiple-match rejection as in Playwright, which treats
transient ambiguity differently from other unsettled expectation states, and negating cardinality together with
the value, which could pass without observing the requested element. The accessible description and error
message expectations' `not` follows the same rule.

## Extra request header ownership

Extra request headers use the existing scoped override registry and native protocol header commands. Each
registration replaces the map within its scope; page headers merge over context headers, with page values
winning when names match. Removal restores the preceding map within the scope, and an empty page map retains
context headers. This matches BiDi's native header merging and Playwright's contract. Rejected: replacing the
whole inherited map, which BiDi cannot implement natively; interception solely to remove inherited headers,
which adds unnecessary request handling. Unset configuration adds no header commands or request state,
following [Pay for what you use](#pay-for-what-you-use). Extra headers that set `Referer` own it: while the
page's effective extra headers name `Referer`, in any case, `goto` with a `referer` or a `referrerPolicy` fails
with `InvalidInput` before anything is sent, as Playwright refuses a `referer`, and a `goto` without them sends
the extra header. Rejected: letting one silently win, which sends a referrer the caller didn't ask for; and
applying the policy to the extra header, which Chromium sends untrimmed against the policy, cancelling the
navigation.

## Scoped overlay dispatch

Locator handlers replace execution dispatch on their page, following [Pay for what you use](#pay-for-what-you-use),
so existing locators observe activation without a registry probe on ordinary pages. A page-local semaphore and
inherited suppression serialize callbacks without recursion. Final checks restart before input; explicit removal
prevents new selections, while scope release interrupts selected work. Dispatch restores only after outstanding
invocations and hidden waits drain, including the last finite invocation. Rejected: a global registry lookup on
every action, which charges unused pages; and restoring immediately at the last selection, which lets concurrent
actions bypass its callback or disappearance wait.

## Bounded redirect evidence

Redirect neighbor access reads the existing bounded hop index through a scoped page or context handle. It
adds no request tracking or cache, following [Pay for what you use](#pay-for-what-you-use). Original snapshots,
or the request a route handler was handed for the hop, and model ownership establish which target can read a link;
the navigation that can end a chain is read from the retained hop. Observed links are authoritative, including canceled
successor attempts. An absent link is a boundary only with terminal evidence; a committed navigation naming the
exact hop can supply that evidence from the existing bounded event log. Insufficient proof is an explicit typed
unknown outcome, separately recoverable from retention, ownership, and lifetime errors. Missing terminal navigation
evidence in disabled or incomplete history is an unavailable-evidence error, so unknown recovery cannot hide
retention loss. Completion alone cannot
settle a redirect on BiDi, which reports it before its successor and exposes no fetch redirect mode. Inferring a
boundary from status, Location, or elapsed time was rejected because it can invent an end. Unlimited object links
were rejected for unbounded retention; another opt-in cache or injected fetch wrapper was rejected because it
would add tracking without supplying the missing native request identity or terminal signal.

## Carried header changes

A header change a route's continue makes is carried to each later hop of the request's redirect chain as a change,
the names set and the names removed, measured from the headers the route saw, and applied to the headers the browser
gives each later hop. The headers the route didn't change follow the browser's own redirect rules: a POST a 303
turns into a GET drops its body's headers, unless the route set one itself. A later hop a route matches is shown
with the change, and the route's own change, measured from what it saw, goes on top. A redirect can go anywhere, so
while a page has a request carrying a change, the page pauses every request at the request stage (on Firefox, one
intercept per page, shared by its records), following [Pay for what you use](#pay-for-what-you-use): a page pays
only while it has such a request. The exception is one of the first requests of a Chromium iframe's document as the
iframe moves to its page's renderer: only the browser's session pauses its redirects, so every page pays until that
request is answered or ends. A record ends at the first of its request's terminal evidence, the page's end, or, on
Firefox, the bounded request history retiring the request, and one whose pause can't be installed is rolled back. On
Firefox, a redirect another hop may follow (a 301, 302, 303, 307 or 308 with a `Location`) that a fetch completes
without following looks like one it follows, which [Bounded redirect evidence](#bounded-redirect-evidence) leaves
unsettled, so its record lasts until the page ends or the history retires the request, a retention bound rather than
evidence that it ended: the page pays a pause per request until then, and nothing grows without bound. Pausing every
request whenever a page has a route, as Playwright does, was rejected: it charges each request of a page with one
narrow route a round trip. Re-applying the whole header map was rejected because it restores the headers a redirect
drops. On Chromium, a page's report that a request was aborted isn't the request's end: the browser goes on with a
`keepalive` fetch after its document, and reports nothing at all for one whose page navigates. So a record is marked
at an abort or at its target's next commit, and Chromium is asked whether it still has a marked one, as the abort is
reported and again as later requests pause: its interception job is there, or a redirect has moved it to the next
one. Asking about every record at every pause was rejected, as a route on every URL that sets a header would ask
about each request in flight for each new one. Keeping an aborted record until the history retires it was rejected,
since a page that aborts fetches as its user types would pause every request nearly all the time. Ending a record
after a timeout was rejected because it could drop the change before a late successor. Stock WebKit pauses only a
redirect's first hop, so there the change reaches only that hop.

## Routes see every redirect hop the browser pauses

On Chromium and Firefox, each hop of a redirect chain is its own request to a route: the route is asked about every hop
its pattern matches, and each counts in its `hits` and toward its `times`. So a test can mock the page a redirect leads
to by routing that URL, and a route that aborts a URL also stops a request that reaches it through a 302.
[Carried header changes](#carried-header-changes) relies on the same pauses. The cost is that a test ported from
Playwright can count more hits. Stock WebKit pauses only a redirect's first hop, so there a route can't mock or abort
a later one, which the capability `interception.redirects` says. Rejected: asking about the first request only, as
Playwright does, which lets a redirect reach a URL the test meant to mock or block, with nothing to say so.

## A route's changed cookies and redirects take effect on Chromium

A response-phase route that continues a response with a new `Set-Cookie`, a redirect with a new `Location` or a new
redirect status, a response turned into a redirect, or a redirect turned into a status that isn't a redirect gets what
Firefox gives: the cookie is stored, and the page goes to the route's `Location` as the new status calls for (a 307
keeps a POST's method and body), or stays where a redirect no longer is one. Chromium has already stored the server's
cookies and worked out its redirect, the target and the method, when the response pauses, and `Fetch.continueResponse`
replaces only the headers the page sees, so the Chromium backend answers such a change with `Fetch.fulfillRequest`,
which stores the cookies and works the redirect out again from the headers it's given. Its response is still reported as
the network's. The trade, on that hop only: Chromium reports no raw headers or blocked-cookie details for it, a
redirect's body is dropped (Chromium won't give a paused redirect's), and any other body is read whole before it's sent,
so the page gets nothing until the server has finished. The read counts against the route's budget, as its handler does.
A response whose body outruns it is reported as too slow and its cookie isn't stored, but the page still waits for the
server to finish the body: once Chromium has begun the read, the continue sent after the budget delivers the body only
then, so an open-ended stream such as server-sent events never reaches the page. That is kept over reading without a
budget, which would let a route hold a response indefinitely, and over not reading at all, which leaves the cookie
unstored on every response. Every other change still streams. Rejected: writing the route's cookies to the cookie store,
which keeps streaming but parses `Set-Cookie` by rules of Strider's own that could store a cookie differently than
Chromium; refusing the change as `Unsupported`, which leaves a route unable to redirect elsewhere on Chromium; and
leaving Chromium on the server's cookies and target while the response reports the route's headers.

## Strider adds no CORS headers and answers no preflight

A fulfilled response is sent without any CORS header the route didn't set, and Strider never answers a CORS preflight
itself. So a cross-origin mock that leaves out `Access-Control-Allow-Origin` fails in the test as the real server's
response would without it, and a request a route continues isn't let past a preflight its server refuses: a test
doesn't pass on a CORS setup that fails in production. The cost is a line in the mock: the caller sets the
header, and, for a request that needs a preflight, can answer the `OPTIONS` request in a route where the browser
pauses it. Rejected: Playwright's two defaults, adding `Access-Control-Allow-Origin` to a fulfilled cross-origin
response that has none, and answering the preflights its routes intercept with permission for whatever they ask.

## Context HTTP credentials

Context HTTP credentials supply one default pair with an optional origin restriction; auth routes select different
pairs for different origins. Keeping origin-specific selection in routes avoids a second routing table and keeps
page and context route precedence explicit. User auth routes run before the configured pair, and submission, of the
configured pair or of an auth route's credentials, is bounded to one attempt across a native request and its whole
redirect chain, including changes of origin, so rejection cannot create an unbounded challenge loop: a later challenge
on the chain gets the server's response. An attempt number on the challenge, leaving the bound to each route, was
rejected: a route that didn't check it would loop.
The alternative of an ordered credential array is left to auth routes, which already express that selection.
Optional interception follows [Pay for what you use](#pay-for-what-you-use).

## Context test-id attribute

The attribute `getByTestId` matches is a context's setting, chosen by the program that creates or reclaims the
context, so sibling contexts never share it. The attribute lives in Strider, not in the browser, so a program that
reclaims a context has no record of its creator's choice and names its own; omitting it keeps the current setting.
A locator copies its context's attribute into its query when it is made, and a relative locator,
which has no context, takes the attribute of the locator whose filter it is placed in. The page's engine reads the
attribute from the query, so a context that keeps the default does no added work, following
[Pay for what you use](#pay-for-what-you-use). Rejected: a global setting that can change at any time, as
Playwright's `selectors.setTestIdAttribute` is, which leaks between tests that share a process and makes a locator's
meaning depend on when it runs.

## Generated reference outputs and curated comparisons

API indexes and the capability matrix's browser statuses and current evidence hashes are ignored outputs,
regenerated during validation; package builds and packing recreate the indexes for publication. Matrix classifications,
requirements, and provenance remain curated, with one stable-ID row per file, so unrelated features in the same
Playwright class can merge independently. Hashes describe current inputs, never an acknowledgement of semantic review;
source symbols, quotations, completeness, decisions, capabilities, and built links are still checked on each PR.
Stored browser-status and adapter-capability snapshot drift gates are removed too: capability changes require
reviewing generated results rather than committed snapshot diffs. Generated code remains tracked with freshness checks.
Rejected: per-module index fragments, which keep redundant output; per-class matrix files, which still couple
concurrent Locator or Page features; and post-merge generation, which delays validation and needs privileged writes
unavailable to fork PRs.

## Explicit script WebSocket routing

Context WebSocket mocking requires explicit `implementation: "script"` consent and replaces only the main-world
constructor. The protocols observe messages but cannot pause or replace them; HTTP interception and a Node-side
socket cannot preserve this browser contract. Directional handlers are installed before open, while passive
observation never changes forwarding. Native passthrough uses the originating realm's saved browser constructor.
Cross-realm capacity is conservative: issued unused credits remain charged, permitting early overflow when credit
is reserved elsewhere, because an asynchronous host grant cannot precede a synchronous mutable-buffer snapshot.
A counted shared outbound pool keeps ordinary replies usable even when browser credits fill their allocation.
Target-specific dispatch and scoped subscriptions install the bridge only where requested; ordinary native events
do not probe optional WebSocket hooks. Host commands use a reference captured at installation, shared across
registrations in that realm and released after their drain or realm destruction. A page-global holder was rejected
because an earlier page definition could intercept route tokens and commands; this does not make the main-world
shim a security boundary. Silent emulation, speculative per-realm capacity, blocking dialogs, and
always-on instrumentation were rejected. A page's own routes rank above its context's in that shared holder, the
newest matching route of the higher rank answering, as a page's request routes are asked before its context's.
Optional installation follows [Pay for what you use](#pay-for-what-you-use).

## A WebSocket route handler returns its decision

A `routeWebSocket` handler returns a `WebSocketRoute.Decision`, which only `open`, `connectToServer`, and `fail`
produce, as a request route's handler returns a `Route.Decision`. A handler that forgets to decide then fails to
compile, where Playwright leaves the page a silently open socket and Strider's earlier void handler gave a run-time
close with code 1006; each surprised someone who expected the other. A returned decision that did not decide this
connection, or a value cast to one, still fails the connection, as the decision deadline does. Rejected: opening the
socket when the handler returns, as Playwright does, which mocks a server no one asked for; and keeping the void
handler with its run-time failure, which reports the mistake only when a page connects.


## Explicit script WebSocket observation

Where the protocol reports no WebSocket frames or close (WebDriver BiDi), `observeWebSockets({ implementation:
"script" })` on a page or a context installs the routing script to report sockets without changing their traffic,
and its reports become ordinary `NetworkConnection`s, on every backend. It is a declaration of its own because the
script must be in place before a socket opens; an option on each subscription was rejected, since a subscription
made after the socket opened couldn't see it. It installs on every backend, not only Firefox, so the browser's own
reports check the script's where both exist. A subscription that needs it fails with `Unsupported` naming it rather
than falling back to the script silently, since the script is visible to the page and misses what the constructor
doesn't reach. In HAR and trace recordings, browser-reported connections (`webSocketFrames: true`) attach to their
handshake entry strictly by the browser's handshake hop id, so same-URL sockets on one page stay exact. Script-observed
connections carry no handshake hop id, so they match by normalized URL, page, and frame where both know it; when a
page opens more than one same-URL socket whose handshakes can't be told apart by frame, the recording detaches their
frames and keeps the handshake entries with no messages. Rejected: matching ambiguous same-URL script sockets by
arrival order, which can silently attribute one socket's messages to another handshake when connections and handshakes
interleave or an earlier socket was missed.

When the script loses reports, a `NetworkConnection.next` that could have taken one fails at once, once it has
checked the connections that arrived before, with `EventOverflow`, as a stream does, since a later connection might not
be the first match; waiting out the deadline for a `Timeout` with a hint was rejected, because nothing can complete the
wait and the caller loses the whole budget to learn less.

## Existing-context storage replacement

Native protocols cannot enumerate closed origins across backends, so every context the connection controls records
the origins its documents commit at, with their ancestors, and those of the state imported into it: from creation for
a context it creates, from when control begins for any other. `exportStorageState` reads every recorded origin, an
origin no document has open from a page whose documents routes fulfill, and leaves out an origin that holds nothing,
as Playwright does; reading only open documents exported an imported state as empty and dropped an origin a login
navigated away from while keeping its cookies, which breaks saving a login. History was first kept only for contexts
that opted in, under [Pay for what you use](#pay-for-what-you-use); that was reversed because the export needs it in
every context, and recording an origin costs a map entry. Replacement still requires creation-time
`storageStateTracking` and preserves live pages. Replacement refuses live authenticator handles and unreproducible
histories, and clears origins before cookies. Running writers and open storage handles can cause typed partial
failure; pending deletions cannot be cancelled. Exporting only open documents' origins, context replacement, silent
merging, and atomic rollback were rejected.

## Origin-private files in storage state

Storage state carries each origin's private file system whenever the browser has one, as it carries IndexedDB:
directories and files as a flat list sorted by path, with files' bytes redacted like other stored values. A file
the export can't read fails it, and a backend without the file system refuses a state that has files, so nothing is
dropped silently. Rejected: an opt-in flag, as Playwright's `storageState({ opfs })` has, since an option that
leaves part of a login behind by default is a hidden default.

## Read-only event admission on the protocol reader

Optional event scopes may synchronously inspect adapter ownership state on the protocol reader to reject events
before queueing and parameter decoding. All adapter state changes and fact application remain in the worker, which checks
the scope again before decoding queued events. This keeps disabled contexts from paying for optional chunk
collection while preserving per-session isolation. Rejected: queueing every optional event for a worker-side check,
which charges disabled contexts, and a browser-wide enabled switch, which charges unrelated contexts.

## Malformed browser-reported URLs

Convert malformed browser-reported URLs to `about:blank` across adapters, including network and obligation events, so one unparseable string cannot end the connection's event fold. Show the reported string according to Diagnostics.CurrentPreset (REDACTED under default strict, exact under local) in a warning and an event on its own short-lived span, using the ingestion context's tracer and respecting tracing suppression. Reject throwing as an adapter defect at this boundary: browser data is outside the adapter's control. Use the same span naming and suppression settings as operations, with browser.operation identifying the original operation or diagnostic name. Keep the warning visible when tracing is suppressed. Reject raw malformed strings under strict because they may contain secrets. Keep empty and colon placeholders silent and optional script locations absent when unparseable.

## A frame with no URL of its own reads `about:blank`

Where a browser reports a frame's URL as empty, or as Chromium's `":"`, Strider reports `about:blank`, as for an iframe
whose `javascript:""` source a Content-Security-Policy blocks. That is what `location.href` returns in such a frame, it
is the same on all three browsers, and it is a valid absolute URL, so code can parse or compare a frame's URL with no
case for an empty one. Playwright reports `about:blank` for that iframe on WebKit too. Rejected: the empty string
Playwright reports for it on Chromium and Firefox, which would give one page different frame URLs in different browsers.

## Disable Firefox new-tab preloading in the automation profile

Firefox's automation profile disables new-tab preloading with `browser.newtab.preload: false`. Firefox can announce its hidden preload as a top-level BiDi context even though its tab tree omits that browser. Preventing the preload avoids both that unusable context and its background load. Re-selecting a page was rejected because the preload is not a tab hiding it; closing or suppressing contexts by user-context/window identity was rejected because that can affect real tabs. Stock and caller-created launch profiles keep their own preferences.

## Large WebKit evaluations are sent in bounded parts

On stock WebKit, a function whose declaration takes over 96 KiB once JSON-encoded twice, as the attached inspector carries it inside `Target.sendMessageToTarget`, is staged in the realm's helper in parts of at most 64 KiB, then joined and compiled there inside the inspector call, which WebKit allows even under a Content-Security-Policy that forbids eval, with the page's `eval` as of the helper's install. That joins the intrinsics the helper already takes from the page, whose replacement before the install can already change what an evaluation returns: the inspector compiles only what arrives in one message, and a page can't supply a compiler it can't tamper with. A page's wrapper that passes the text on to the browser's `eval` works. A replacement that compiles different text is refused, by checking the compiled function's source against the joined text; one that returns a function with the same source isn't detected. The 96 KiB threshold leaves room in the last call's message for the arguments and wrapping. Capturing `eval` before the page's scripts run was rejected: it covers new documents, not those already open when Strider attaches. libsoup closes the socket on an incoming message over 128 KiB, and the page engine's install is sent this way, so the engine's size no longer has a cap, in any build form. Smaller declarations go in one call, so other backends and ordinary evaluations are unchanged, and the arguments, which go in the last call, keep their own limit; the engine's install costs one more round trip per document. Minifying the engine at generation time was rejected: it still goes in one message, so it only moves the cap, and adds a generated artifact. Splitting the engine into separately installed functions was rejected: a large refactor of one closure, with each part still capped.

## Pointer input into an out-of-process frame goes on that frame's session

On Chromium, pointer input (mouse, wheel and touch) whose points all land in frames of one out-of-process frame goes on that frame's own CDP session, in the coordinates of its outermost frame, from each frame's viewport origin that L1 already computes. Input that names no frame (`page.mouse`, the touchscreen and the wheel) follows the same rule: on a page with an out-of-process frame, each session's frame element boxes are read once in an operation, a point inside one is hit-tested in each session from the page's down (`DOM.getNodeForLocation`, then `DOM.describeNode` and `DOM.getBoxModel` where it lands on a frame's element), and the event goes on the deepest out-of-process frame's session it lands in; from a press until every button is up, mouse and touch input goes where the press went, in the one press state a locator's press uses too, a release outside the frame included, until that frame's session or context ends, its renderer crashes, or, on Chromium and for the mouse alone, it loads another document (a wheel goes by its point); on Chromium a release counts once it is answered, or once it is counted as sent because its frame went, so one owed after a deadline still goes on the session that has the button, as a real pointer stays with the element it pressed. Firefox, which doesn't deliver page coordinates into a cross-site frame at all, does the same with a script call a level in a sandbox. A locator's hover and press go on the session of the frame its element is in wherever its other points land, so a drag from a cross-site frame is pressed, held, and released there: on the page's session, Chromium answered the press with success after the source frame's hover handler had removed it, and never answered a press whose frame went once it had landed, so a drag could succeed with nothing pressed or wait out its deadline. Any other input, such as a locator's drag from the page into a frame, goes on the page's session in its coordinates; a frameless drag that starts in a frame stays with it until its buttons are up, its session ends, its renderer crashes, or, on Chromium, it loads another document. Frameless input is hit-tested in each parent document on its way down, so an element drawn over the iframe takes it; a locator's input on the frame's session relies on the locator's own checks instead. Input sent on the page's session is hit-tested in the browser process from the page's hit-test data, which includes an out-of-process frame only once its first compositor frame has been aggregated; until then, it reaches the parent's iframe element, and a click can split between the two documents. Input on the frame's own session is hit-tested from that frame, and goes to the frame itself while the data doesn't include it yet, so it reaches the frame before it has been drawn, with no wait. The trade-off: the browser doesn't hit-test the parent documents for a locator's input on the frame's session, so an element of a parent drawn over the iframe doesn't intercept it; the locator's pointer check, which hit-tests each parent document at the point, refuses such a click before anything is sent, and an action with that check turned off sends it to the frame's element. Waiting for the frame's `Page.lifecycleEvent` `firstPaint`, as Strider did before, was rejected: Chromium reports it from a presentation callback that also runs when the frame is dropped, stamped with the time of the drop, so it can arrive before the frame is in the hit-test data, and a frame that paints nothing never reports it. CDP reports no event for the hit-test data, so no other signal shows when the page's session can route to the frame. Retries and delays were rejected: a retry can't undo input the parent already received, and no delay is known to be long enough. For input that names no frame, the hit test costs up to three calls for each level of frame it crosses, so it runs only at a point inside a frame element's box, and skipping it once a frame reports `firstPaint` was rejected for the reason above; leaving such input on the page's session, as a real pointer's would be, was rejected because it misses a frame that has just loaded on Chromium and every cross-site frame on Firefox. Neither browser tells a document that the pointer crossed into another process's frame, so each adapter tells the documents the pointer leaves, once it moves on to another session or context with no button held: Firefox's cross-origin frame gets a move to its right edge, and each context above a frame it enters gets the move at its own point, so every document the pointer crosses, nested frames included, fires every boundary event. Chromium's out-of-process frame gets a move outside its viewport on its own session (one that detaches or crashes before it answers took its hover with it, so the input goes on, unless the page went too, which fails it), but the page's documents still miss the pointer entering a frame: nothing in CDP's input moves their hover onto the `iframe` element. A move outside the page's viewport, which would give the element left its `mouseleave`, was rejected: it also fires the leave of every element holding the frame, and a `mouseout` as though the pointer had left the window, false events worse for a page that listens for them than the missing leave. Where the session of the frame that got a gesture's press (or, with no press held, of the one its input goes to) detaches under it, the frame removed or navigating, the rest of the pointer input isn't sent (the keys are, restoring the page's modifiers), and no release of the held button is owed, however the call ends, since the frame took it (as a crashed frame does, whose gesture fails; where the page or another frame holds the press, as under a drag that started there, the move into a frame that goes away fails and the drag goes on), and the locator's guard says whether what was sent landed: a reply can't, since Chromium refuses a press to a frame its own hover handler removed. A guard that decided nothing doesn't show a miss, as the session can end after the press lands and before its verdict arrives: the action is sent again only where no press was written, or where a guard in another document stopped the only one written, and otherwise fails, saying whether the press landed is unknown. A release still owed after a gesture was cut short is likewise dropped once the iframe it was pressed in is gone, or has loaded another document in the same session, which would otherwise get a release for a button never pressed in it. Checking again when Chromium refuses the press outright (`Session with given id not found`), which would prove it never arrived, was rejected: that refusal comes after the detach, when the protocol client has already dropped the command, so using it means changing the client. Sending the rest on the page's session, as a same-site frame gets it, was rejected: some double-clicks still failed, and a second click of `page.mouse` landed on what lay under the frame, which Firefox doesn't do. Firefox can refuse a whole input command when its input navigates the document it goes to, or one above it, with an error it doesn't classify. Such a refusal is taken the same way only where a cross-document navigation started since the input began, in that context or one above, and isn't known to have left the document in place, as a download has: the error alone, or the navigation alone, isn't enough. Rejected: matching the message, which already differs between the two cases seen; sending each action as its own command, which lands the release in the new document and costs a round trip per action; and Firefox's asynchronous mouse events (`remote.events.async.mouse.enabled`), which end a native drag on its first move.

## A held move or release stops waiting when the frame under its point goes

On Chromium, a held move or a release sent on one session, whose point lands in an out-of-process frame below it, stops waiting for its answer once that frame's session ends or its renderer crashes: it counts as sent, and the gesture goes on. Chromium keeps a mouse command unanswered until the frame under the point acknowledges the event, never answers it if the frame goes first, and tells the session above nothing, so a `dragTo` into an iframe the page replaced waited out its deadline, and the page then got a release and a click from the cleanup. Only an end after the write counts, since a command written after it goes to whatever is there now. A held move finds the frame, by the name a locator checked at the gesture's last point and by hit test elsewhere, and can wait for that lookup since it waits for the page anyway. A release takes what the last held move found at its point, and otherwise waits for its answer. This works around Chromium. Whether the old frame handled the event isn't known, as it isn't when Chromium does answer. Failing the action was rejected: the page took the input and the drag can complete. Waiting a bounded time and then going on was rejected: it adds a delay with nothing that says how long is enough. Looking up the frame before a release was rejected: a release can go to a responsive frame while the page above it can't answer, with a dialog open, a script running, or a navigation pending, so the lookup held a release that would otherwise go out at once.

## No requests for URLs the browser answers

A `data:`, `blob:`, or `about:` URL is no network request: on every backend, Strider reports no request, response, or
route pause for one, and a navigation to one commits with no response. Each adapter drops such a request where it
receives it. Chromium's and stock WebKit's continue a pause for one; Firefox's sends nothing, since Firefox announces a
`data:` load as blocked and never holds it. The navigation docs already promised no response for these, Playwright's
`goto` and `reload` resolve to `null` for them, and the browsers disagree: Chromium and stock WebKit report `data:` and
`blob:` as requests, Firefox reports `data:` but not `blob:`, and stock WebKit reports `about:srcdoc` and `about:blank`
error-page loads through `Network.requestWillBeSent`. Reporting each browser's own events was rejected: the same page
would report different requests on each backend, and a `data:` or `about:srcdoc` navigation would carry a response with
no network behind it. `file:` URLs stay requests.

## No requests for the browser's own site icon

After a document that declares no icon loads, Firefox asks for its origin's `/favicon.ico`, and Chromium does after
some loads; stock WebKit doesn't. Strider reports no request, response, or route pause for that ask, on any backend,
for the same reason as the URLs the browser answers: the same page reports the same requests on every backend, and a
catch-all route or a HAR sees only what the page asked for. Each adapter drops such a request where it receives it,
continues any pause for it untouched, and drops its redirects with it. The test is the URL and the browser's mark
together: Chromium's `Network` event gives its ask the type `Other` and the initiator `other`, where it gives a page's
`fetch`, `<img>`, or `<embed>` its own type and a script or parser initiator, and Firefox gives its ask an `image`
destination with no initiator type and no navigation, where a page's `<img>` says `img` and its `fetch` says `fetch`.
Chromium's `Fetch` pause names no initiator and can type a page's own request `Other`, so a pause is decided by its
request's `Network` event, and one that comes first waits for it. The URL alone, as Playwright tests it, was rejected: it hides a page's own `fetch` or `<img>` of
`/favicon.ico`, and Playwright aborts those under interception. Turning the ask off at launch was rejected too: Firefox
has a preference for it but Chromium has no switch, and an attached browser or a stock profile keeps asking. An icon
the page declares with `<link rel="icon">` at another URL stays a request.

## Names from content follow the descendant rule of w3c/aria#1821

When an element is named from its content, a descendant in that content contributes only if its role allows it: the
roles always named from content, no role, and the structural roles w3c/aria#1821 lists, such as `generic`, `list`,
`paragraph`, and `table`. An `svg` with no role of its own counts as a container, as in Chromium, though its role to a
query is `img`, so a button labelled by text drawn in it has that name; one the page marks as an image gives none of its
content. A native label, legend, caption, or figcaption follows the same rule, so an icon marked `role=img` adds none of
its content to a field's name, though its label or title still counts, and neither rule takes a ruby annotation, an
`<rt>` with no role of its own. An `address`, a `details` with no role of its own, an SVG group, `role=math` but not
MathML's `math`, the role lists Chromium reads as `graphics-object`, `doc-subtitle`, or a DPub link role, and, in a
label, what a `<symbol>` holds where it's written count though the list leaves them out, as in Chromium. The role is
the first `role` token Chromium knows, even one a role query passes over ([Shared DOM roles](#shared-dom-roles)), so a
`comment` or a `doc-chapter` contributes none of its content. The element decides some of this, not its role: a native
text field with text in it gives that text, ahead of its own `aria-labelledby`, `aria-label`, and label, and an empty
one, or a password field, which gives none, is named as any other element is, by the first of its `aria-labelledby`,
`aria-label`, label, title, or placeholder that gives a name, as in Chromium (a disabled search or number field with a
presentation role inside a hidden reference counts as empty, unless the reference names it). A combobox, listbox,
menu, or range role follows the same rule: one with a value gives it ahead of its `aria-labelledby`, and one with none
is named as any other element is. A date, time, datetime-local, month, or week input is a `textbox` only to a query
([Implicit roles beyond HTML-AAM's table](#implicit-roles-beyond-html-aams-table)): in a label or heading it adds its
label or title, and nothing when it has neither, as in Chromium, and it gives its value only where its content is read,
as through an `aria-labelledby` that reaches it. That value is the one the input holds, such as `2026-01-02`, not
Chromium's spelling of it, which depends on the browser and its language. A browser without one of these types treats
the input as a text field, so it adds its text ahead of its label, as Firefox does for `week` and `month`. A `<select>`,
`<meter>`, or `<progress>` whose role isn't a control's gives none of what it holds, though a `<progress>` inside
`display: none` does, and so does a disabled `<select>` with a presentation role unless a reference names it itself. A
`suggestion`'s title counts only when it can take focus, and the spaces a `<br>` or a box adds go by the same first
token as the content. Inside an `aria-labelledby` or `aria-describedby` target, every other descendant counts. Chromium
never names a figure from its `figcaption`; Strider does, as HTML-AAM, Playwright, and Firefox do. A `table` with a
`caption` element is the
exception, as in Chromium: it gives its content only when the innermost of those traversals is an ARIA reference, so not
through a native label inside one, unless its role is `none` or `presentation`. Chromium, Firefox, and Playwright
compute names from content by this rule. In Chromium and Playwright, a nested tree item's group or a heading's `alert`
adds nothing; Firefox counts a group or an alert, in a label, a button, and a heading alike. Names keep U+00A0 as
accname's flat string does, while name matching collapses whitespace on both sides and folds it into a space, as
Playwright's role selector does. Snapshot names fold it too, as Playwright's aria snapshot does: a snapshot is text to
read and diff, where a non-breaking space can't be seen. Rejected: recursing into every child, which gave names no
browser reports, counting every descendant of a label, legend, or caption, which the accessible name computation and
Playwright do but neither browser does, so an icon font's ligature text became part of a field's name, and exact matches
that tell a non-breaking space from a space, which would make a name typed with an ordinary space miss a `&nbsp;` the
page author chose for layout. An icon drawn with an SVG `<use>` counts as the copy the browser draws, except where the
page hides the `<use>` or the `<svg>` around it with `aria-hidden`. Chromium reads the copy's title even then, naming
`<button><svg aria-hidden="true"><use href="#save"/></svg> Save</button>` `tip Save`; Strider names it `Save`, since
ARIA leaves hidden content out, the page asked for that, and this is a common way to write an icon.

## `aria-labelledby` doesn't repeat shown text

A name reads an element once from content and native labels. An `aria-labelledby` can read one again: a hidden target
each time (unless hidden elements are included, when its text counts as shown), and each target of the named element's
own list, or of `aria-describedby`, afresh, though the named element only once. Inside content, or a native label,
legend, or caption, it gives nothing for shown text the name already has, as accname 1.2, Firefox, and Playwright have
it. An element that gave nothing, such as a hidden label passed before the icon that points at it, doesn't count as
read. What one name's references meet again is limited to 10,000, counting each element, and each UTF-16 code unit of
the text it gives, once where they nest. First reads and comments aren't counted, so the limit stops text and elements
multiplying, without bounding a name's time on every page. Rejected: repeating shown text as Chromium does, which
lengthens the names of headings with a self-referring link and of options whose checkbox is labelled by their text,
breaking exact matches against one browser's behavior; and reading each element once whatever refers to it, which left
an icon after its hidden label unnamed.

## Native names are the ones Chromium computes where the specifications and Playwright disagree

An element's name from its host language, such as an input's label or value or a table's caption, follows HTML-AAM and
Playwright where they agree, and where they disagree it is the name the pinned Chromium computes. That is the name the
browser exposes to assistive technology, which is what a role query stands for, and which `element.computedName` reads;
the DevTools inspector's name isn't the reference, since it is empty whenever a source is present but empty. So a
submit, reset, button, or image input is named by its label before its value; a `value` attribute names the input when
it isn't empty, even when it's only whitespace, and an empty one leaves the input to its `title`; its default `Submit`
or `Reset` applies only without the attribute; and a table is named by its non-empty caption, or else its `title`, with
its `summary` attribute only where there's no `caption` element. A text field (a text, password, number, search, tel,
email, or url input, or a `textarea`) with nothing else to name it is named by its `title`, then its `placeholder`, then
its `aria-placeholder`, as HTML-AAM and Chromium name it, where Playwright reads no `aria-placeholder`; a native `input`
keeps that order even with an explicit `textbox` role. A field with a label, even an empty one, takes neither
placeholder, as Chromium names it, while its `title` still names it. Rich text editors go past this rule: accname and
Playwright agree on giving an editor no name from `aria-placeholder`, but an element other than an `input` or `textarea`
with a `textbox` or `searchbox` role, or made editable by its own `contenteditable` attribute (`contenteditable="false"`
makes none), is named by its `aria-placeholder` after `aria-labelledby`, `aria-label`, and a `<label>`, and before any
other native name, its content, and its `title`, even under a role that otherwise has no name, because that is the name
Chromium gives assistive technology, and a role query is how a test finds an editor by the hint it shows. The `title`
stays its description, as in Chromium, and the hint is only the editor's own name: an element that contains or
references the editor takes the text the editor renders (all its text when the editor itself isn't rendered), ahead of
the editor's own label or range value, as Chromium gives it. Rejected for editors: accname and Playwright's omission,
under which `getByRole("textbox", { name })` can't find an editor known only by its hint; and keeping `title` ahead of
the hint, which matches no browser. Rejected: the HTML-AAM draft as written, which leaves out names the browser gives,
such as a table's summary and an image input's value; and Playwright's `roleUtils`, which reads no label on a submit,
reset, or button input and names one with a blank value `Submit` or `Reset`.

## Generated text counts beside what doesn't

A `::before` or `::after` that holds a string or a quote mark beside a counter or an image keeps the string and the
mark, in names and in snapshot text, as Chromium's accessibility tree does; the counter's own text and the image add
nothing. Quote marks follow the computed `quotes` and, under `auto`, the language. Rejected: Playwright's reading,
which drops the whole pseudo-element and so loses text the page shows; resolving counters' values, which Chromium
itself leaves out of the names of visible content; and counting quote depth over the whole document, which would read
two styles of every element on the page for one mark. Depth is counted from the element's ancestors, so it is
Chromium's wherever quotes are balanced.

## Skipped content doesn't count in a reference

A hidden element named by `aria-labelledby`, `aria-describedby`, `aria-errormessage`, or a native label, legend, or
caption gives its hidden text, but what the browser skips, under `content-visibility: hidden` or in a closed
`details`, counts as absent without `includeHidden`, so the next source applies. Chromium, Firefox, and stock WebKit
all read nothing there, and the accessible name specification, which counts a hidden target, says nothing of skipped
content. A closed `details` or `content-visibility: hidden` that is itself inside `display: none` skips nothing.
Reading skipped content as Playwright does was rejected: it finds an element by a name no screen reader gives it.

## A role that prohibits a name gives none

An element whose role prohibits a name, such as `paragraph`, `code`, or an explicit `generic`, has none, focusable or
not, as accname 1.2 and Playwright have it, although Chromium, Firefox, and WebKit name such an element from
`aria-label` and `aria-labelledby`, and from `title` (Chromium only when the element is focusable). The specification
and Playwright agree, so tests and snapshots carried over from Playwright keep their results. The exception is an editor
with a non-empty `aria-placeholder`, which is named in Chromium's order: `aria-labelledby`, `aria-label`, a `<label>`,
then the hint. Rejected: naming only focusable elements, which matches neither the browsers nor Playwright; and
following Chromium in full, which changes role queries, `toHaveAccessibleName`, and snapshots away from Playwright's.

## A timer that throws fails the page clock's operation

When a timer that `adjust` or `setTime` fires on a controlled page clock throws, the error is still reported to
the page, as a real browser reports an uncaught one, the remaining due timers still run, and the clock still reaches
its time; then the operation fails with `PageClockError` whose reason is `EvaluationThrown`, carrying the first
error and the document it threw in. Playwright's clock rethrows the first error once time has reached the target
too. Succeeding and leaving the error to the page alone was rejected: a test that moves time past a broken timer
would pass without seeing it. Stopping at the first error was rejected: the timeline would stop short of the time
the caller asked for, with other documents already past it.

## The page clock waits for the page's messages between timers

After each timer a controlled page clock fires, it lets the page's queued tasks run, and decides how long from
evidence: it counts the messages the page posts, to a `MessagePort` or to its own window, and passes a message
through a channel of its own again while the page has posted any since the last one, then waits for one real timer.
So a chain of the document's own messages, as schedulers built on `MessageChannel` hand work on, completes
before the next timer whatever its length. It doesn't wait for work in other documents, workers, or the network: a
document sees only the messages it posts, and a counter of its own can't show that another's work has finished.
Counting same-origin frames' messages too was rejected: it would hold for some frames and not others. The operation's deadline bounds the wait: past it, the remaining due timers run without
waiting, the clock reaches its time, and the operation fails with `Timeout`, so a page that posts messages without
end leaves its clock usable. Playwright's clock waits for one real `setTimeout(0)`, a fixed window that a
browser's timer clamping makes 4 ms after nested timers and that a longer chain outlasts; that was rejected as a
settling window. Waiting for nothing between timers was rejected because a timer a task sets would miss the
adjustment (#343). The cost is real time per timer, so a long adjustment over a frequent interval can outlast the
default deadline.

## Text is inserted with the page's editing command where a protocol has none

`Keyboard.insertText` and `fill` insert text with no key events on every backend (`fill("")` deletes by pressing Delete). CDP has `Input.insertText`;
WebDriver BiDi has no such command, and stock WebKit's Automation inserts only by key (`InsertByKey`), so on Firefox
and stock WebKit the engine inserts with the page's editing command, `execCommand("insertText")`, taken from
`Document.prototype` at install, in the focused document. Firefox's command fires no `beforeinput`, so there the
engine dispatches a cancelable one first, untrusted, and inserts nothing when the page cancels it: every other
backend gives a page that event before the text, and editors that apply text in their `beforeinput` handler need
it. Strider dispatches an untrusted event only to fill a gap a protocol leaves in an event order every other backend
gives, never as a substitute for input it could send; `input.insertText` is `partial` on Firefox to say so. Rejected:
the editing command alone, which would leave a Firefox page's `beforeinput` handler never run, so a rich-text
editor would get nothing from `fill`; typing each character as a key, which sends key events `insertText` promises
not to, loses the text when a page cancels a `keydown`, and runs a `beforeinput` handler once per character; and
refusing `insertText` on those backends, which breaks callers for a gap Strider can fill.

A page script can't see into a closed shadow root: where the focus is in a frame inside one, the script sees only its
host, which doesn't match `:focus`, and the editing command would run in the outer document, on whatever it still has
selected. So before inserting there, in a document with child frames, Firefox is asked for the focused element, which
it gives through closed roots, and stock WebKit's child frames for which has the focus. Where none does on WebKit and
the element the script sees neither takes text nor is the body, the call fails with `Unsupported` (`frames.contentFrame`).
The focus can move between being asked and the insertion, so the page script checks in the same step as the edit. Where
a child frame no longer has the focus it said it had, the walk starts again from the top. Where the active element
changed, the script drops the earlier answer and looks at the new element in place, which can mean inserting there at
once. A move that leaves the active element as it was goes unseen. Rejected: asking the frames on Firefox too, since a
page behind another says it has the focus in none; and inserting in the outer document anyway, which succeeds having
written nothing, or into another field.

CDP's `Input.insertText` takes text that is exactly `"\n"` as pressing Enter, which submits an input's form and leaves
its value as it was. So Chromium is sent `"\r\n"`, the same line break taken as text, where the focus is on an `input`,
and `"\n"` to anything else; `"\r\n"` too where the focus can't be asked, since that never submits a form. CDP says
which element has the focus, closed shadow roots included, at the cost of a few round trips that only a lone line
break pays. Rejected: guessing from the page, which can't see into a closed root; `"\r\n"` everywhere, since editors
read `beforeinput`'s `data` and some handle `"\n"` specially, and a `plaintext-only` element's content changes; and
pressing Delete, as an empty fill does, which sends the page key events that only an empty value should.

A `fill` checks that it went in, since no backend's answer says: CDP's command answers the same wherever the text went,
WebKit's editing command answers `true` when a `beforeinput` handler left it nowhere to go, and no backend says whether
the Delete key of an empty fill deleted anything. A fill with text fails only when the element is unchanged and doesn't
already hold the text, the focus is nowhere that takes text, and the page didn't cancel `beforeinput` (on Chromium, also
with no `input` event, which WebKit fires either way). On Chromium a passive watch knows the insertion by its own
`beforeinput`, on whatever element it arrives, since the text goes where the focus is, and reports the `input` of that
same `inputType` (an edit of the page's own, such as formatting, sends another; only for text that is one line break,
which Chromium takes as Enter, do `insertLineBreak` and `insertParagraph` count too), or a `beforeinput` the page
canceled, through the binding a pointer guard reports its verdict through. A canceled insertion can't wait for the
question, which Chromium holds while a navigation is pending. A fill that has that report once its insertion is answered
sends nothing more; one without it asks what became of the text, as a working fill does where the report follows the
reply. Rejected: documenting the difference, which leaves a script carrying on with an unfilled field; filling again,
since the page may already have handled the input; failing on an unchanged element alone, which would fail
`maxlength="0"` and editors that write the text later; and holding the question back for the report, which adds a wait
that guesses and saved no measurable time. A Chromium page's earlier listener can stop `beforeinput` before the watch
sees it, so a script of Strider's listens in each new document ahead of the page's. Where it didn't run first, as in a
document already open at attach or rewritten by `document.open()`, an unseen cancellation that also leaves the element
unable to take text still fails. On stock WebKit, whose editing command sends `input` only when `beforeinput` wasn't
canceled, that `input` stands in for a `beforeinput` the watch didn't see; where earlier window listeners stop both in a
rewritten document, a fill that inserted nothing succeeds. Rejected: failing only after a seen `beforeinput`, which
would pass a field replaced as it takes focus. Where the focus is comes from the focused element as well as the editing
command's answer: that answer is the selection's, which Chromium and Firefox leave in an editor after the page focuses a
button, while keys go by the focus. A frame's document whose focus left for another has it on its body, as one in design
mode does that kept it, so `hasFocus` tells them apart there; the top document's is false whenever its window lacks the
system's focus, so it isn't asked. The watch can't see an edit in another document, so a fill whose focus moved to a
field in a frame can fail where its own element is unchanged. Rejected: the command's answer alone, which reports
success with nothing deleted. An empty fill, and `clear`, follow the same rule on every backend, where the content
should become empty: stock WebKit's `input`, which fires where nothing was deleted too, counts only where the content
changed or is no longer selected, and a `keydown` the page cancels on the field counts as a canceled `beforeinput` does.
One canceled elsewhere doesn't, since a replaced field's key lands on the `body`, where an application's own shortcut
may cancel it. Rejected: reading the value back, which fails a page that restores or rewrites it. A design-mode fill
follows the same rule: its guard says only whether it stopped an event, so the guard on the target also watches the
element it guards, which adds no message: the browser's own input is answered with the guard's removal, and the text
Firefox and stock WebKit insert by the insertion itself. Rejected: the guard's note that the browser's input went
through, which stock WebKit gives with nothing inserted and a page's canceled `beforeinput` leaves unset.

## A headless launch states a fine pointer with hover

A headless launch of Chromium or Firefox tells its pages they have a fine pointer that can hover: Chromium with
`--blink-settings` for primary and available hover and pointer types, Firefox with `ui.primaryPointerCapabilities` and
`ui.allPointerCapabilities` set to 6. Headless Chromium and Firefox have no pointing device, so a page Strider drives
with a mouse would otherwise match `(hover: none)` and `(pointer: none)` and render its touch layout. The settings go
with `headless`, not with a launch profile: headless is what takes the device away, and `--headless` is added whatever
the profile, `stock` included; a launch with a window reports the machine's own devices. Putting them in the
automation profile was rejected: a `stock` headless launch would still report no pointer, which no desktop browser
does. A caller's own `--blink-settings`, or a profile's own pointer preferences, win, and Chromium's mobile touch
emulation still overrides them. On Firefox they're user values, as a launch profile's are, so in a profile directory
the caller keeps, Firefox saves them into `prefs.js`, and the launch takes them back as it closes. Writing them as
default values with `pref()`, which Firefox doesn't save, was rejected: Firefox 158 ignores them there.

## A route's cache setting on Chromium is confirmed except during a navigation

While a request or response route is in force, the CDP adapter turns a target's HTTP cache off with
`Network.setCacheDisabled`, which the renderer answers. Chromium can hold that reply until a cross-document navigation
under way commits, so a route declared while the navigation waits on a server that waits on the caller would never
return. The declaration waits for the reply unless a navigation is pending in the target; then the command is written
before the declaration returns and reaches the new document once the browser has handled its commit, which can be after
that document's first script has issued requests under the old setting; a route added before navigating avoids it. Continuing
the requests of that window with `Cache-Control: no-cache` was rejected, since `Route.continue` sends the request
unchanged. A declaration that wants the value a
command still unanswered sent waits for that reply by the same rule, rather than returning at once. The reply is awaited apart from the
declaration, under the connection's own command deadline, and one that fails or never comes leaves the setting
unknown, so the next change sends it again. Rejected: always awaiting the reply, which deadlocks with a held
navigation, and never awaiting it, which leaves the setting unconfirmed when nothing stops the browser answering.

A release on a page that is closing stops waiting by the same rule, for every command it sends, since the close that
would end the hold comes after the releases. It still starts them, because a caller's finalizers can use the page before
it closes. The WebKit adapter follows the rule for a dialog, since a page answers nothing while one is open; a
navigation under way doesn't hold its replies. A dialog on another page of the same context counts there too, unless
Strider opened both pages itself: a popup shares its opener's web process, stock WebKit names no page's opener, and each
context is a process of its own.

A script that never yields holds the replies too, and no browser reports it, so on every browser the wait for a cleanup
on a closing page ends once it has gone 2 s unfinished, and later cleanups that cover its pages aren't waited for until
it ends, by reply, failure, or timeout. So a looping page costs one 2 s wait while its first cleanup stays unfinished,
not 30 s for everything declared on it. Waiting can resume once that cleanup ends, and several looping pages, and the
context they share, can each add a wait. A context's release covers all its pages, so it says nothing about any one of
several, whose own cleanups are still waited for. A context's release is treated so only where all its pages are
closing, since a page that stays open needs its setting confirmed. Each cleanup is started, but its commands may not be
written yet, so a page busy for over 2 s that then recovers may run a caller's finalizer before one has finished. A held
input's release keeps the page's input permit until it ends: freeing it let a late failure release a key held since.
Rejected: skipping the release; a shorter deadline on every command, which adds up over a page's settings and applies to
pages that stay open; stopping the script with `Runtime.terminateExecution`, which only Chromium has, changes the page,
and can't keep a timer from starting the loop again; never waiting on a closing page, which would let a finalizer see a
half-undone setting on a healthy one; and an option for the 2 s, a second setting for one wait.

## A Chromium HTML drag enters where it starts and drops alone

On Chromium, the move that starts an intercepted HTML drag sends `dragEnter` alone, each later move `dragOver`, even to
the same point, and the release `drop` alone. Chromium's `drop` command fires a `dragover` before the `drop`, so the
page sees the drag events a drag Chromium runs itself fires, in the same number: `dragenter`, one `dragover` per move,
and `drop`. Only the first `dragover` comes later, at the next move or the drop, where Chromium's own drag fires it with
the `dragenter`. So no sequence of drag commands also gives a `dragover` while the button is still held after a single
move: a drag of one held move shows its first `dragover` at the release or the next move. Sending `dragEnter` and
`dragOver` at the move that starts the drag, which shows the drag over the target while the button is held, was
rejected: every drop would then end with a second `dragover`, which Playwright's and Puppeteer's drag tests both reject.

## A search across frames is opt-in and strict across frames

A query searches one document unless its chain asks for more with `anyFrame`, on a page or a frame locator, which
tests each part of the chain in every document under it and goes on in the one where it matches. More than one
matching document fails every operation, `count` and `all` included, with `StrictViolation`, as an ambiguous element
does. Rejected: page queries that search frames by default, which would make every query's cost and meaning depend on
the frames a page happens to embed; and taking the first frame that matches, which would depend on the order frames
load in.

## A frame locator waits for its iframe, even one that was removed

A frame locator finds its iframe again on every attempt, so a removed iframe is an element not there yet: an action, or
an expectation that needs an element, waits for it until the deadline, and a read of an element fails at once with
`NoMatch`. A test therefore keeps working when an app removes an iframe and adds it back, as a re-render does.
Playwright's `frameLocator` does the same. The cost is that when the iframe never comes back, the failure arrives only
at the deadline. Rejected: failing at once with `FrameDetached`, as a wait on Playwright's held `Frame` does, since the
iframe's replacement could never satisfy the wait. Code that means one particular frame holds its `Frame`, from the
frame locator's `resolve` or `page.frameById`, whose operations fail with `TargetGone` (`FrameDetached`) once that frame
is removed.

## Handles don't lead back to their browser

Code reaches its browser through the `Browser` service (`yield* Browser.Browser`), and `browser.info` names the product
and protocol; a context has no `browser` member, and a browser has no browser-type object. Requirements stay in the
type: a function that needs the browser says so, rather than reaching it through a handle it was given. Rejected:
`context.browser()` and `browser.browserType()`, which would duplicate the service and `info` with a second way in.

## Console messages name their source in one shared set of categories

A `ConsoleMessage` carries a `source`: `Page` for the page's own `console` calls, or `Browser` with a `category` from
one set every browser shares (`network`, `security`, `deprecation`, `intervention`, `violation`, `rendering`,
`storage`, `other`). The source follows from the event that delivered the message, not from which domains are enabled.
Each adapter maps its browser's names onto the set, and what fits none is `other`, so a program can filter for
`security` the same way on every browser. Rejected: keeping each browser's own name beside the category, which would
make that name part of the API and tie a program to one browser's wording; and a default `source` on the
constructor, which would be a hidden default, and wrong for the browser's own messages.

## Visual comparison lives in the test adapter

Screenshot baselines are a test runner's concern, so `ScreenshotBaseline` lives in `@usestrider/vitest`, beside
`TestRun`, following [Pay for what you use](#pay-for-what-you-use): the browser package gains no image code and its
default path does no added work. Every baseline is named by the caller, because a name derived from the test title
and a call counter is hidden state that shifts when a test is reordered. A missing baseline is written but its
assertion still fails, so a first run never passes without anyone looking at the image; only an explicit update
(`vitest -u`) writes and passes. Matching Playwright's nameless overload, and passing on a freshly written baseline,
were rejected for those reasons. A name is restricted, not transformed: it must already be a lower-case file name
(`^[a-z0-9][a-z0-9._-]*$`), and the browser and platform parts never contain `-`, so every key has one path and
`<name>-<browser>-<platform>` reads one way. Rewriting any text into a readable file name was rejected, because no
readable rewrite keeps every input distinct: a literal name can equal another's rewritten form. Names are lower-case
because `Cart` and `cart` would share a file on a case-insensitive filesystem. The PNG codec and comparator are native rather than
dependencies. `SnapshotBaseline` compares bytes a test already has on the same key, update modes, and failure files, through
one internal module, so the two matchers can't drift: a `.png` name is compared by pixels and any other extension
byte for byte, and the baseline keeps the name's extension under `__baselines__/<test file>/`, a directory Vitest
never writes to. A directory inside Vitest's `__snapshots__` was rejected, because a test file whose name ends in
`.snap` would make its directory the path of another test's snapshot file. Text
stays with Vitest's own `toMatchFileSnapshot`, which already diffs a string against a file; a Strider text matcher was
rejected as a duplicate of it, and comparing JPEG by pixels was rejected because it needs a decoder the package
doesn't have.

## Each event kind is its own module

Each kind of event is a module with its own `next`, `stream`, and `history` (principle 16): `PageNavigation`,
`PageLifecycle`, `ConsoleMessage`, `Dialog`, and the rest, each on a page or a context as it allows. There is no wait
that takes an event name. Each module gives its own typed payload and its own filter, compiled before buffering, so a
wait names what it matches in the event's terms and its result needs no cast. Rejected: a `waitForEvent(name)` or
`on(name)` dispatch over event names, as Playwright and Node's emitters have, whose payload and filter types follow
from a string, and which would put every kind's lifetime and delivery rules behind one untyped entry point.

## Recording overlays are page DOM

Recording overlays (`Capability.Overlay`) are elements the engine draws in the page's main document, under a closed
shadow root that its own queries, snapshots and hit tests leave out, and draws again in each document the main frame
commits. One mechanism then serves all three browsers, and screenshots show the overlays as video does. Following
[Pay for what you use](#pay-for-what-you-use), nothing is drawn or watched until a page acquires the capability, and
only a page showing its actions waits before input. Compositing overlays into video frames in `VideoWriter` was
rejected: Firefox writes its own video file, which no frame passes through, and screenshots would lack them.
Playwright's deprecated `fontSize` option is not built; `style.title` sets the title's font like any other CSS.

## A streamed body is delivered on arrival, scoped to its subscription

`NetworkResponse.next` and `stream` with `body: "stream"` deliver a response when its headers arrive, with its body as
a `Stream` of byte chunks that reads what the subscription's body collection keeps, while its scope is open. Two
browser limits qualify that arrival point: on stock WebKit a 401 response waits for its body before it is delivered,
and on Firefox a challenged 401 or 407 that Firefox declines without prompting (such as `fetch` with
`credentials: "omit"`) is held until its body ends, the request fails, or its page closes, because Firefox BiDi does
not expose the credentials mode and a delayed prompt (`authRequired`) or cached-credentials retry can still replace
that 401 or 407 under the same request id and `redirectCount`. Like a decoded body, a streamed body is collected only
for a subscription that asks ([Pay for what you use](#pay-for-what-you-use)), and it fails with `BodyUnavailable`
rather than hanging, so a body the browser dropped reads as an error. Unlike one, no deadline bounds it, since a body
that never ends is what it is for. On Chromium, chunks come from a buffer in the renderer that keeping bodies past a
navigation turns off, so a streamed collection doesn't keep them past one, and a page where another collection does
reads its streamed bodies whole at their end. A response a route fulfilled gives its body from
the route where Strider sent the browser the content itself (no `Content-Encoding`, or one the CDP or WebKit adapter
decoded), kept with its hop and read as one chunk whatever the browser kept. Where the browser decodes it, as Firefox
does, the body is read from the browser as a server's is: only Firefox knows what the page read, since it takes the
first of two gzip members and a missing trailer where Node does not. Rejected: decoding on the host for every
browser, which records content the page never read. Rejected: a late
`NetworkResponse.body(target, response)` read of any delivered response, which would need every body kept without a
subscription asking for it.

## On Chromium, a service worker's response bodies are read through a second session

Where a collection keeps bodies past a navigation, Chromium (durable messages) keeps none for a response a service
worker makes, so the Chromium adapter attaches a second session, with network events on, no durable messages, and
buffers sized as the collection's, to each collecting page and out-of-process frame target of a context where a
service worker has attached, reads each such body from it as the request finishes, and keeps it. The worker's gate
attaches it before Strider resumes the worker, so its commands reach the browser before the worker can answer a
request, including on a page whose collection is still being written; a page that collects later gets it with its
collection. A popup's renderer applies the second session's commands only after its initial document has loaded, so
that document has no body when a service worker serves it; waiting for the session before resuming the
popup stalls it, since the renderer answers only once the popup runs. It stays until the collection ends, through the
worker's restarts, and the adapter drops its events, which repeat the target's. Its renderer buffer goes with the
frame's next commit, so a navigation that commits before the read reaches the browser still loses the body.
Rejected: attaching it to every collecting page, which cost every collection an attach and every body a second copy
where no service worker can answer; streaming the body as it arrives (`Network.streamResourceContent`), which under
durable messages returns only what comes after the command reaches the renderer, and so lost small bodies and
worker-answered navigations nearly every time; and turning durable messages off, which would bring these bodies back
but drop every other body at its document's next navigation.

## On Chromium, the adapter keeps the bodies of requests under way as durable messages start

Turning durable messages on leaves a load that had already started with no whole copy in the browser, so the Chromium
adapter streams each such request from before the switch and keeps its bytes itself, up to the largest limit of the
collections covering the page, and refuses a body as `notCollected` where neither what it kept nor Chromium's copy is
known to be whole, since `Network.getResponseBody` can answer with only the start and no error. Rejected: refusing
every such request, when Chromium can give nearly all of them; and turning durable messages on for every page from the
start, which would keep bodies for pages nothing reads.

## A context's base URL resolves what its pages are given, in one place

`UserContext.Options.baseURL` is the one base a context's relative input resolves against, with no default. `goto`
on a page or a frame uses an absolute URL as given and resolves any other as a link at the base would (WHATWG: `/a`
replaces the path, `a` its last segment). A URL pattern that starts with `*` or a scheme is used as given; any other is
joined as text to the part of the base it replaces (`//host…` the base's scheme, `/…` its scheme and host, `?…` the
base without its query, `#…` without its fragment, the empty pattern the base without its fragment, keeping its path
and query, anything else its path up to the last `/`), and its path's `.` and `..` segments are removed (RFC 3986,
5.2.4), `%2e` counting as `.` as the URL parser counts it. The pattern's own text alone decides whether it is a glob, a
`URLPattern`, or an exact URL, and the part taken from the base matches only as literal text in each: regex-escaped in
a glob and escaped with `\` in a `URLPattern`, IPv6 colons included; an exact pattern is resolved by the URL parser
against the base as `goto` resolves it, and used as given when `goto` couldn't resolve it, so the two agree except
that matching leaves out the base's username and password, which a request's URL never carries, while navigation
keeps them. Errors show the joined
text. Escaping the base inside the joined string was rejected: a glob has no escape, and the form would still be read
from the base's `*` or `:name`. Backslashes in the pattern's own text stay pattern text, since `\` is `URLPattern`'s
escape; an exact pattern's become `/` as a link's do. A host after `//` takes the URL parser's lowercased, decoded form only when that adds no pattern syntax (none
of `*+{}()\`, and no `:` before a letter or `_` the written host didn't have), and is kept as written otherwise, so a
literal host means what it would in an absolute pattern; userinfo before the host, up to its last `@`, and the rest of the pattern's text is kept as written, as an
absolute pattern's is. Resolving the pattern with the URL parser, its syntax
set aside under placeholders, was rejected: the parser can make placeholder text out of a literal host, by
lowercasing, percent-decoding, or mapping full-width characters, and that text would come back as a wildcard. A WebSocket route's pattern resolves against the base with `http:` made
`ws:` and `https:` made `wss:`. The rules live in one internal function that `goto`, routes, WebSocket routes, HAR
recording's `url`, the toolkit, and every event filter call, so no operation resolves differently. This follows
Playwright's rules except that a pattern with a scheme is never resolved, so an absolute pattern always means what it
says. A per-page base was rejected: a page's routes, filters, and navigation would disagree with its context's, and
the option belongs where the context's other settings are. Resolving inside the page, against its document's URL, was
rejected: what a pattern matches would change as the page navigates, and a pattern given before any document has
nothing to resolve against.

## A permission denial names its permissions

`UserContext.deny` sets the permissions it names to `denied` for its scope, as `grant` sets them to `granted`. For
each permission and origin, the latest grant or denial in force that covers it wins, whether it names that origin or
every origin, and removing the last leaves `prompt`. Chromium keeps a setting for one origin ahead of one for every
origin whichever came later, so the library works out what is in force and sends that, a setting for every origin
going also to each origin with one of its own, rather than sending declarations in turn. A context's grants, denials,
and their removals run one at a time, so the browser's settings always match the declarations a later reset sets
again. There is no separate setting back to `prompt`: removing the declaration that changed a permission is how it
returns. `grant([])` grants nothing. Rejected: Playwright's rule that a grant denies every permission it doesn't list,
which comes from Chromium's `Browser.grantPermissions` and lands differently on each browser (`denied` on Chromium,
`prompt` on Firefox, and `denied` on WebKit only once a page has used the API), so an empty list would have an effect
no one stated over a set of names that differs by browser; and a `prompt` declaration of its own, left out to keep the
API small: `prompt` is what a permission is when no declaration in force covers it, so returning to it is removing
declarations, not adding one.

## Codes name places, characters name what's typed

A key name passed to `press` or `hold` may be a key value or character, which names what is typed wherever the
layout has it, or a UI Events `code`, which names a place on the keyboard (`ControlRight`, `Numpad1`, `KeyW`), and the
page gets what the context's layout types there. They answer different questions, as the DOM's own `key` and `code`
do, so they aren't two spellings of one thing; where both name the same key, bare `Shift`, `Control`, `Alt`, and
`Meta` are the left-hand keys, the same press as `ShiftLeft` and the rest. The numeric keypad types with Num Lock on,
the usual default, so `Numpad1` types `1`. A backend that can't send a key refuses it as `Unsupported` through its
capability table. A `{ location }` option on a key value (`press("Control", { location: "right" })`) was rejected:
it can't name a letter key by place regardless of layout, and code that drives keys by `code` would need translating.

## A shifted character is typed with Shift

A character the layout types with Shift is typed that way by `press` and `pressSequentially`: Shift goes down, then
the character's key with Shift held, and Shift comes up after. `press("!")` on the `us` layout gives the page
`keydown` events for `Shift` and then `!`, the second with `shiftKey` true, as a keyboard does, so a shortcut handler or
an editor that reads `shiftKey` behaves under test as it does for a person. AltGr is pressed the same way where the
backend types a layout's own keys, which is Chromium; Firefox gets the character without an AltGr press, since
WebDriver has no such key. Rejected: Playwright's press of the character alone, with `key` `!` and `shiftKey` false, a
pair a US keyboard doesn't send.

## Press types a character the layout lacks

`press` takes any one character, and one the context's layout has no key for, such as `ё` or an emoji on `us`, is
pressed as a key that types it. The same call then works for any language without choosing a layout first, and `press`
and `pressSequentially` accept the same characters. One character means one code point: an emoji joined from several,
or a flag, is `InvalidInput`, and `insertText` takes it. So is a misspelled key name, such as `Entr`, so a typo still
fails before anything is sent. Rejected: Playwright's refusal of every key outside its US layout, which fails a press
of `ё` with `Unknown key` while its `type` inserts the same character without key events.

## A capture hides the caret by default

`Page.screenshot` hides a focused field's text caret unless `caret` is `"initial"`, by adopting a stylesheet that makes
`caret-color` transparent into every frame's document and open shadow root for the length of the capture, with the
caller's `style` in the same stylesheet. Chromium paints the blinking caret into a capture, so without it two captures
of the same page differ by whether the caret was on, and a screenshot baseline fails by timing. A `ReadonlyPage`'s
capture is the same operation, since a subtype never changes what an inherited member does, so it hides the caret
too, though only control can opt out. Rejected: showing the caret by default, as Puppeteer does, which leaves every
capture of a focused field to chance on Chromium; and a `<style>` element per document, which `readHtml` and queries
would see, where an adopted stylesheet adds no node.

## There is no blanket force

An action has no `force`. `checks` turns off the checks it names and leaves the rest on, so a click that must go
through a moving overlay, with `receivesPointer: false`, still waits for a disabled button to be enabled rather than
clicking it to no effect, and the action's span records which checks were overridden. `inViewport` is one of them. Left
on, a pointer action scrolls its target into view, and waits for one that scrolling can't bring there, such as a
control that slides in. Turned off, nothing scrolls, and a target with no part in view still has no point to click, so
without an explicit `position` the action waits for it and fails with `Timeout` at its deadline. Neither fails at once:
a caller who wants a quick failure sets a short deadline. Rejected: Playwright's `force`, which drops the visible,
stable, enabled, and pointer checks together, so an override meant for one hides a failure of another; it still
scrolls, and fails at once when the target is out of view after that.

## A covered target is scrolled to another alignment

When a pointer action's ReceivesPointer check finds its target covered and the InViewport check is on, the engine
scrolls the target through a fixed cycle of alignments, `end`, `center`, `start`, on both axes and instantly, and
checks again. The action's first covered check tries all three with no rendering update between them, and stays at the
first where the pointer would hit the target, or at `end` if all three positions are covered, so the action doesn't
wait for the box to settle at a position it can already see is covered. Each later covered check takes the next
alignment without looking, so a cover that a page's script hides or shows after a scroll gets its rendering updates at
every alignment. The cycle's place is carried from one round of the action to the next, so a long wait goes through
every alignment rather than starting over at `end`. Rejected: looking ahead on every covered check, which never stays
at a position that only a script's response to the scroll would free. A fixed or sticky header over a target
the page was scrolled under is the case: the target is in view, so nothing else scrolls it, and waiting can't uncover
it. It is a named step of the check, bounded by the action's deadline. Within a round, checks after the first sample wait
for a rendering update, including when stability is disabled. With stability enabled, scrolling also restarts the box
observation and adds its settling frames. An observation that a round ends before completing carries to the attempt's
next round, so a still target settles even when rendering updates come further apart than a round lasts. With
InViewport off nothing scrolls.

This reverses the earlier rejection of scrolling a covered target because it moves the page for overlays, and that
cost is real: a passing full-page overlay, such as a loading spinner, scrolls the page from alignment to alignment
while the action waits for it to go, and a target clipped by a box that can't scroll reads as covered, so an
unrelated ancestor scroller moves though no alignment uncovers the target. It is preferred anyway because the moves
are bounded and visible: the target stays in view at every alignment, so an overlay that leaves is followed by a
click on the target where it now is, and the action's deadline ends it with `Covered` as before. Waiting in place
can't tell a header that will never move from an overlay that will, and fails the first for good, which is the
common case on real pages. A caller who needs the page left where it is turns InViewport off. Rejected: waiting in
place, as before, which leaves such a click to fail with `Covered` though the page can show its target; adding
`nearest`, which doesn't move an element already in view; and smooth scrolling, which a page's `scroll-behavior`
would otherwise choose and which spreads one move over many frames.

## A plain HAR's files stay in its directory

A plain HAR names its body files by `_file`, relative to its directory, and `Route.fromHar` reads only files whose
real path, symbolic links followed, is inside that directory; one outside fails as the handler is made. So the export
refuses a `resourcesDir`, or an existing body file, that is outside the HAR's directory, the same check on the same
real paths: every HAR an export writes then replays. Checking only the path's text, as Playwright does, was rejected:
a link inside the directory would let a HAR name any file the process can read, or let an export write anywhere.
Allowing an outside `resourcesDir` with `..` or absolute `_file` names was rejected too, since replay would then
have to read wherever a HAR points. The check is of the files as they are when the handler is made or `exportHar`
starts, and a directory changed while they are read or written isn't guarded against: Effect's portable
`FileSystem` can't open a file without following links, or relative to a directory already checked, so guarding at
the moment of use, which no second check could do, was rejected.

## Replaying a HAR fails on an unreadable file and repeats recorded failures

`Route.fromHar` reads the whole file as the handler is made. Invalid JSON, or a log that isn't in HAR 1.2's shape, fails
there with a `HarError`, and a schema error names the field at fault. A body file outside the HAR's directory fails there
too, with an error naming the file ([A plain HAR's files stay in its directory](#a-plain-hars-files-stay-in-its-directory)).
A broken fixture then fails the test's setup, not a later assertion about a page that got no data. An entry
recorded as failed, with no response, fails the replayed request at once, so the page's network-error path runs as it
did when recorded. Rejected: Playwright's handling of both. It accepts any JSON as a HAR, and where it can't
look up an entry treats the request as one the HAR doesn't have, with the reason only in a debug log, so a
broken file looks like a recording with nothing in it. It leaves a request recorded as failed unanswered, so the page
waits until a timeout of its own, if it has one, and its network-error path is never tested.

## A trace leaves out the scripts' bodies

A trace with `network: true` records no body for a request whose resource type is `script`, unless
`includeScriptBodies: true` asks for them; the entry stays, with its headers and sizes. The trace viewer never runs a
snapshot's scripts, so their bodies only add size, and a trace shared from CI would carry every bundle the page
loaded, at a cost in archive size, in the browser's memory, and in a body read for each. The rule goes by resource
type, as Playwright's does: JavaScript fetched with `fetch` or `XMLHttpRequest` is data the page reads, and its
body can be recorded. Leaving out by MIME type was rejected, since it would drop that data too. The trace declares
its body collection without scripts, so a backend that keeps a body for each collection, Firefox's, releases a
script's body for the trace as its response ends. Each recording uses the `NetworkResponse.BodyLimit` it took at
startup. A `Har` recorded beside the trace can still include script bodies within its own limit. Including script
bodies by default was rejected because they add cost for content the viewer only shows in the network tab.
`includeScriptBodies` opts in to those bodies within the trace's limit.

## Recordings of one context are independent

A context or page can have several recordings at once, each with its own scope, options, and export, and no recording's
snapshots refer to another's. A test runner can trace every test while a test records a trace of its own on the same
context, and neither has to know of the other or stop early. The cost is that each recording does its own capture work:
two traces with DOM snapshots and screenshots take each twice around an action, one recording after the other, so the
action takes longer, and each keeps its own copy of the response bodies it records. Refusing the second trace, as
Playwright does, was rejected: a test's own trace would fail whenever its runner was already tracing.

## Firefox launches print untagged PDFs

Every Firefox Strider launches writes `accessibility.tagged_pdf_output.enabled` as `false`, whatever the launch profile,
unless the profile, the launch's `prefs`, or a line of the caller's own in a kept profile's `user.js` sets it. With
tagging on, Firefox's default, each print starts the accessibility service in the content process and builds an
accessibility tree of the page's print copy to tag the PDF, although the BiDi adapter asks for an untagged one and
declares tagged PDFs unsupported. Firefox 158's parent process can refuse the message announcing that tree and kill the
content process mid-print. Turning accessibility off in every process (`accessibility.force_disabled`) was rejected: it
would also stop screen readers on a Firefox launched with a window. Retrying a failed print was rejected: the print
would still build the tree.

## Firefox launches expose `TestUtils` so pages can collect garbage

`Page.collectGarbage` runs on all three browsers. Chromium and stock WebKit have a protocol command for it; WebDriver
BiDi has none, and Firefox's one way for a page to ask for a full collection is `TestUtils.gc()`, a global it gives its
windows only with the pref `dom.testing.testutils.enabled`. Every Firefox Strider launches sets the pref, whatever the
launch profile, as it sets the loopback proxy pref, so the page's own scripts can see `TestUtils` there. A Firefox
Strider attaches to without the pref refuses the call as `Unsupported`, never as a call that does nothing. Leaving
Firefox without garbage collection was rejected: a test that checks what a page leaves reachable would then run on two
browsers of three. Setting the pref only in the `automation` profile was rejected too: a `stock` launch would lose
the operation for a global it doesn't otherwise notice.

## A PDF waits for the page's fonts by default

`pdf` and `pdfStream` wait, under the operation's deadline, until the page's fonts have finished loading
(`document.fonts.ready`) before printing, unless `waitForFonts: false`. A print taken while a web font is still
loading lays its text out in a fallback font, which is rarely what a document meant, and the wait costs nothing on a
page whose fonts have loaded; a font that never loads surfaces as the operation's `Timeout`, not a silently wrong
document. The wait is Strider's own and the same on every backend that prints, though a browser's print may wait
again on its own, as Firefox's does. Rejected: printing at once by default, as Playwright does, which
leaves the caller to know that fonts load late and to wait for them by hand.

## Strider defines the time zones it accepts

`Emulation.TimeZoneId` accepts a name from the IANA time zone database release Strider vendors, links included and
matched without regard to ASCII case, or a UTC offset written as ECMAScript writes one (`+10:00`, `+1000`, `+10`) or as
ICU does (`GMT+10:00`), and each backend sends it in the form its browser takes: Chromium refuses ECMAScript's
offsets, and Firefox refuses ICU's and every non-primary link name, such as `Asia/Calcutta`, though the BiDi
specification accepts them. One table makes
the contract the same on every backend and every runtime, as every other emulation field is checked before a browser
sees it. Rejected: checking with the host's `Intl`, which accepts what its own ICU knows, so Node and Bun disagree
and the browser still refuses some of it; and passing the zone through for each browser to judge, which would make
the same zone mean something different on each backend. Firefox is sent the primary name of a link's own country, as ECMAScript resolves it, until it
accepts non-primary names.

## Blocking service workers rejects registration, and is refused where it can't be complete

`serviceWorkers: "block"` makes `navigator.serviceWorker.register` reject with a `SecurityError`, as a browser does
where service workers aren't allowed, so a page's own error path runs. Rejected: Playwright's replacement that
resolves to nothing without registering, which a page then takes for a registration that never comes.
Only Chromium can send requests past a worker already registered (`Network.setBypassServiceWorker`); WebDriver BiDi
and stock WebKit's inspector have nothing for it, and their cache-bypass commands leave the worker answering. So on
Firefox the block is accepted only in a new context's options, where no worker can exist yet, and refused at run time
and on a context not newly created. Stock WebKit refuses it everywhere because a popup's synchronous
initial `about:blank` document can register before context init scripts run. Its opener could borrow that `register`. Rejected: accepting it everywhere
and documenting that an earlier worker still answers, since a declaration that was accepted would then not do what it
says.

## A connection's failure is how it ends

A WebSocket that fails, as when the server refuses its handshake, ends with `NetworkConnectionFailed`, holding the
browser's message, as the reason its `closed` gives; one that closes without an error ends `NetworkConnectionClosed`.
Both are the socket's own close: a page, context or browser that ends first gives its own reason, even after an error.
Chromium and stock WebKit report the error just before the close, so the error is how the connection ended, and a
reason on the handle can't be missed by a caller who waits after it happened. Rejected: a separate stream of socket
errors, as Playwright's `socketerror` event, which would report the end twice and lose an error that arrived before
its subscription.

## A response's default status text is the registry's phrase

A fulfilled or changed response without a status text is sent with its status's reason phrase from the IANA HTTP
Status Code Registry, so 422 is `Unprocessable Content`, and with `Unknown` for a status the registry doesn't assign.
Every backend sends it, so the page reads the same text on each: Firefox and WebKit would report an empty one, and
Chromium refuses a status it has no phrase for. Rejected: Playwright's older table, whose `Unprocessable Entity` for
422 the current standard replaced and Chromium no longer uses; and leaving the text to each browser, which differs
between them and makes some statuses unfulfillable on Chromium.

## Chromium's request interception is enabled only while something needs it

Chromium slows every request while its DevTools interceptor is installed, whatever its patterns pause: a page of 100
images loaded about 1.4 times as slowly as Playwright's, which enables it only once a route exists. So a page or
frame target enables `Fetch` only while a route, an `auth` route, proxy credentials, or challenge handling needs it,
and disables it once none does. Chromium answers `Fetch.enable` before the page has the interceptor's loaders, so a
declaration that enables it from disabled waits for one `Runtime.evaluate` round trip, which reaches the page behind
them; a request the page starts after the declaration returns is intercepted. Chromium holds that answer while a
cross-document navigation is under way in the target, and nothing orders `Fetch.enable`'s reply alone ahead of the
old document's next request. So the declaration then waits for a `Target.setAutoAttach` that attaches nothing: the
browser process handles it, and answers once the page has, over the same pipe. It goes on a second session attached
for that one command, since sending it again on the target's own session has Chromium remove that session's
auto-attach and add it back, and a worker started in between would not be held. The connection owns that session
from attach to detach, since an attach can answer after the declaration has stopped waiting, and the declaration
waits only for the command's answer. Returning on `Fetch.enable`'s reply was rejected for that gap, and waiting for
the navigation to commit for making a route wait on the server. The browser process gives the loaders only to the
documents it has taken in, so a document the renderer committed just before the enable keeps the loaders its commit
carried; the browser reports each document it takes in with `Network.policyUpdated`, ordered with replies on the
session, so when one comes after `Fetch.enable`'s reply and before the round trip's answer, the declaration enables
again, until a round trip sees none. A dialog's script resumes before them, so a route added while a dialog is open,
on a page with no route yet, can miss the request the page's script starts as that dialog returns; the route's
documentation says so. `Fetch.enable` skips a document in the back/forward cache, so a restored document gets the
interceptor again as its restore is reported; where no route has been in force since it was left, a request it
starts before then misses a route added meanwhile, which the documentation says too. Canceling unanswered challenges
pauses every document, so on Chromium it is the context option `cancelChallenges`, off by default, where Firefox,
whose pausing costs nothing, keeps it on; a context's claim carries it, so a reclaim that doesn't set it keeps it.
Rejected: keeping the interceptor installed from each target's start with a pattern nothing matches, which made a
new route in force at once, the dialog and restore cases included, but gives up the saving on every Chromium page
load; it stays only for worker targets, whose loaders no command is known to follow. Rejected too: refusing a route
declared while a dialog is open, which would refuse a call that works today to close the same rare gap.

## A timeout's message names only Strider's kinds of observation

An error's message is all the toolkit and the CLI carry, so every reason's message includes its hint, and a
`Timeout` with no hint ends with "last observed" and the kind of its `last` when the value's `_tag` is in the fixed
set Strider's actions record (the readiness checks, such as `NotVisible`, and `InputBusy`), declared once and typed
at every place the library records one. The tag alone decides, so a value recorded through `Operation.observe` with
one of those tags is named too. Only the kind's name is shown, never the value's fields, and any other value, tagged
or not, stays out of the message, so no capture preset has to mask it. A browser that exits at launch ends its
message with its standard error's last 20 lines, which are the browser's output, not the page's. Rejected: rendering any `last`, which would put page
content in every printed timeout and need the capture presets to mask it there too; and naming any `_tag`, which
would print a caller's own tagged data as though Strider had observed it.

## aria-disabled counts only on roles that support it

`aria-disabled="true"` disables an element only when the element's own role supports the attribute in ARIA 1.2: the
widget roles, `application`, `group`, and their subclasses. For such an element it is read on the element and its
flat-tree ancestors, so a disabled container's controls are disabled, and a nearer `aria-disabled="false"` doesn't
re-enable one. Enabled checks, `isEnabled`, the enabled expectations, role filters, and snapshots all read this one
rule, so a heading or plain text inside a wrapper with `aria-disabled` is enabled everywhere. Rejected: the earlier
rule that `aria-disabled` on any ancestor disables any element, which made a plain wrapper disable its content and
disagreed with the snapshots; and Playwright's rule that the nearest explicit value wins, which lets a control opt out
of a disabled container that ARIA says disables its descendants.

## A cookie set for an https URL is Secure unless it says

When `CookieJar.set` is given no `secure`, a `Url` scope makes the cookie `Secure` if the URL is `https:`, and a
domain and path scope leaves it not `Secure`; an explicit `secure`, `false` included, always wins. A caller who names
an https URL means the cookie for that site, and every browser refuses `SameSite=None` without `Secure`, so with a
`false` default such a cookie was dropped by Chromium and stock WebKit and refused by Firefox, with nothing to say
why. A domain and path name no scheme, so they keep the plain default. Rejected: keeping `false`, which leaves an
https URL's cookie open to http requests and loses `SameSite=None` cookies differently on each browser; and refusing
`SameSite=None` without `Secure` as `InvalidInput`, which would make the caller restate what the URL already says.

## An action's modifiers replace the ones held

An action's `modifiers` are exactly its gesture's modifiers: the held modifier keys the list leaves out are released
before the gesture and pressed again after, by the side held, and the listed ones not held are pressed and released
around it. Leaving `modifiers` out carries what is held, so a click while Shift is held is still a Shift-click, but
`click({ modifiers: [] })` is a plain one; a character its layout types with Shift still gets Shift. This matches
Playwright, and it is the only way to make a plain gesture during a hold without releasing the hold. A dispatch that
fails, or whose deadline passes, starts pressing the lifted keys again at once, apart from its deadline, and the next
gesture waits for that; if it can't, the page's input state is unknown, as after a failed release. Unlike
Playwright's, the restore runs on failure too. It applies to every action that takes
`modifiers`, presses and hovers included, so the option means one thing everywhere. Rejected: additive modifiers,
where a list only adds to what is held and `[]` means the same as leaving it out, which keeps a hold's key events to
the ones asked for but leaves no plain gesture during a hold.

## readText reads text content, an SVG element's included

`readText` reads flat-tree text with whitespace collapsed and trimmed, skipping `script`, `style`, `noscript`, and
`template`, and using a button-like input's value: the same text `getByText` matches, so a locator found by its text
reads that text back. An SVG element has text content, so a chart's label reads as any other text does. Its
counterpart in Playwright is `textContent`, which reads SVG too, though as written and with `script` and `style` in it.
`readInnerText` is the counterpart of `innerText`, the text as the browser lays it out, which only HTML elements have,
and fails with `WrongElement` on an SVG element. Rejected: refusing SVG in `readText` as well, as Playwright's
`innerText` does, which would leave a chart's labels findable by their text but not readable.

## A text pattern tests the text as written; a string compares it collapsed

Every text matcher, in `getByText`, `getByLabel`, the placeholder, alt, and title queries, a filter's `hasText` and
`hasNotText`, `toHaveText`, and `toContainText`, with or without `useInnerText`, is handed the text, label, or
attribute as written. A string compares with whitespace collapsed and trimmed on both sides, so markup's indentation
and line breaks don't matter to it; a regular expression tests the text as it is. Playwright matches the same way, and
a pattern is how an author asserts a line break, indentation, or repeated spaces. `readText` still returns the
collapsed text, and accessible-name matchers still read accname's flat string, which is collapsed already. Rejected:
collapsing for both, which kept one text for reads and every matcher but left no way to assert whitespace with a
text matcher.

## The back/forward cache stays on

No launch profile turns the back/forward cache off. Where Chromium or Firefox restores a page from it, `page.back()` and
`page.forward()` return `Option.some` of a `Restored` navigation, and the document comes back as it was left, as it does for a user, with
no request for it, so no route is asked. A test can then catch the bugs only a restored page shows, such as
stale data or a connection that was closed when the page was left, and a launched browser behaves as an attached one
does, whose launch flags Strider doesn't choose. The cost is that a test that expects a route to answer again on going
back has to navigate or reload instead. Rejected: turning the cache off for the whole browser at launch, as Playwright
does on Chromium, so that going back always makes a request, which hides those bugs; and turning it off only for pages
with a route, since neither CDP nor WebDriver BiDi has a switch for one page.

## Actions, reads, expectations, and evaluations wait for a frame's pending navigation

When a cross-document navigation is already under way in a frame or any of its ancestors (including the page's main
frame), actions, reads, expectations, and page or frame evaluations targeting that frame wait for the navigation to end
— commit, fail, return 204, become a download, cancel, or be superseded — on every browser, then proceed on the
resulting document. A child frame's navigation blocks only that child frame and its descendants, never the main frame or
sibling frames, and `anyFrame` searches skip child frames that are currently navigating; same-document navigations never
cause waiting. Navigation commands (`goto`, `reload`, `back`, `forward`), `Page.close`, declarations, existing
`JSHandle` calls, guard disarms, and trace DOM captures do not wait for the navigation to end, though on Chromium a call
into a cross-site iframe or a worker of the page can still be held while the page switches documents, as `PROTOCOL.md`
describes. If the operation's deadline passes while waiting, it fails with `Timeout` whose `hint` and `message` name the
pending navigation's URL (redacted by `Diagnostics.CurrentPreset`) and `PageNavigation.Id` (and expectations record that
hint in `ExpectationFailed.history`), while `MayHaveBeenSent` still takes precedence once input or a call has been sent.

The wait rests on every navigation ending. Where nothing opens the URL, Firefox sends no end for a navigation a page
starts to a scheme it doesn't load itself, so Strider fails a start at such a URL at once, from the URL and Firefox's
fixed list of schemes, even where a site's handler then opens its page as another navigation. Rejected: waiting a
while for an end, which is a hidden wait with no right length; and leaving it, so that one link to an app's scheme
stops every later operation on the page.

On stock WebKit a failed load's end isn't the last word: an error page loads next and replaces the document, so the
frame stays pending until that page commits, while the navigation itself fails at once. Some failures show none, such
as a TLS certificate failure in MiniBrowser, or any an app handles itself, so Strider asks: once WebKit has answered a
command on the target whose load failed, and then one on the page's target, an error page that is coming has sent its
request. Rejected: waiting from the error page's request, which comes after the failure has already released what was
waiting; and expecting an error page after every failure, which would leave a page without one stuck until the next
navigation.

By default Firefox blocks a page from sending its tab to most `data:` URLs, and also sends no end for that, though it
loads others, so the URL's scheme can't tell. Strider asks the page once the response is in, and fails the navigation
on an answer with no commit, download, or new start, only where Firefox blocks: a top frame, a navigation no command
started, a media type it doesn't open there, and a URL the tab hasn't shown. A launch whose preferences turn the block
off asks nothing; a running Firefox's can't be read, so it is taken to block. Rejected: the type alone, which would
fail a download, a reload, and a step back; and the answer alone, which can overtake the commit of a large document. A
page that sends itself again to a `data:` URL its tab showed still waits, since Firefox reports that as it does an
allowed reload until the commit.

Chromium holds replies to all `Runtime.*` calls into a frame until its pending cross-document navigation ends, and
stock WebKit stops drawing animation frames while one is pending so pointer actionability checks stall on
`NoRenderingOpportunity`. Only Firefox answers immediately against the outgoing document. Because that old document is
already on its way out and neither Chromium nor stock WebKit lets Strider act on it reliably, waiting for the pending
navigation to end is the one consistent behavior all three browsers share. Rejected: failing early on Chromium and
stock WebKit while Firefox acts on the old document, which would split behavior by engine and break callers expecting
the next page; and leaving the three browsers divergent with opaque deadline timeouts.

## Implicit roles beyond HTML-AAM's table

The engine's implicit roles follow HTML-AAM, with two additions where its table gives no role: an `svg` is an `img`,
as Chromium exposes it and Playwright reports it, and an input of type `file` is a `button`, while `date`, `time`,
`datetime-local`, `month`, and `week` are a `textbox`, as Playwright reports them. A browser that doesn't support a
type, as Firefox doesn't support `week` and `month`, treats the input as `text`, so it is a `textbox` there too.
`password` and `color` stay roleless ([Password snapshot designation](#password-snapshot-designation)). Rejected:
HTML-AAM's "no role" for these, which leaves controls a user sees with nothing `getByRole` finds; and each
browser's own accessibility roles, which differ between Chromium, Firefox, and WebKit and would make the same
query match differently on each.

## Guarded pointer actions arm lightweight stray guards in other live documents

When `receivesPointer` is enabled on a page with more than one live document, a guarded pointer action arms its target
guard in the element's document and also concurrently arms a lightweight reject-only capture guard in every other live,
non-navigating document on the page right before dispatching input, using the utility world where supported (and the
main world on stock WebKit) without installing the full query engine into unrelated frames. Both the source frame and a
`dragTo`'s destination frame are treated as required frames while arming, so a cross-document navigation starting in
either aborts arming and retries before any input is sent. A stray guard trips only on trusted gesture-start events
(`pointerdown`, `mousedown`, `touchstart`), so cross-frame `dragTo` releases (`pointerup`/`mouseup`) in a destination
document are not blocked; once tripped, it cancels that event and the remaining guarded events and reports a safe
element description (`localName`, `#id`, and up to two classes, suffixed `(in another document)`). The target guard's
`Guarded` reply also reports whether it decided (`decided`), which it does at the first start of a press, `click`, or
`auxclick` in the target, or at an event outside it, never at a release in the target alone, which can arrive where the
press didn't; a click is sent only where both the press and the release landed. A page whose own earlier listener hides
it and the press starts leaves the guard only the release, so a gesture whose press another document stops is sent
again. On Chromium a resolved `GuardDecided` binding verdict takes precedence over an inconclusive target removal reply,
so a gesture whose first event the target already accepted (such as the first click of `dblclick` or a `tap` whose
handler removes its iframe) is never retried even if a later event lands in another document. All three events count as
a start because a press can reach a document without its `pointerdown`: a page's earlier listener can stop it, and a
press made while another button is held fires only `mousedown`. Where a stray guard stopped a start and the target's
guard decided nothing, the gesture is sent again, also where the target's document is gone. Rejected: counting
`pointerdown` alone, which lets a stray press through to the wrong element; and taking a gesture as begun in a gone
target where no stray guard first stopped a `pointerdown`, which reports success for a lost gesture where the page hides
that event or another button is held. On single-document pages no stray guard calls are made; navigating sibling frames
are skipped, and per-document failures on unrelated frames (gone, sandboxed without scripts, crashed) are tolerated.
Each stray guard is keyed by a per-connection, per-page scope (`${runtime.guardScope}:${page.id}`) and a strictly
monotonic sequence number allocated under `page.input`; disarming advances that scope's watermark (`maxDisarmed`, O(1)
memory with no eviction) and removes any active guard at or below it, so any out-of-order or delayed arm is a no-op
without colliding across independent connections. Non-navigating stray disarms settle before releasing `page.input`, and
any stray removal still in flight on exit, failure, or interruption holds `page.input` closed via `page.inputGuard`
(`failOnError: false`) until it settles or its document ends (except while only a child-frame navigation holds that
child's removal, re-acquiring the hold if the child document survives), while letting the interrupted caller return
promptly.

The calls that put the stray guards on, and that take every guard off, go to all their documents at once, except on
Firefox. It answers calls sent together back to back, and holds an answer written straight after another until the first
is acknowledged, about 40 ms on Linux, so a click on a page with iframes waited that long for nothing. There each call
is sent once the one before it is answered, or that document's frame has or starts a navigation, the target's removal
first; a request sent in between carries the acknowledgment. A document that is navigating may answer only until the
navigation commits, so a call whose frame, or a frame above it, has or starts one doesn't wait for its turn, and holds
up none behind it. One sequence takes turns for 40 ms at most and then sends what is left together, so a document that
never answers holds up the others no longer, nor do many iframes; arming and each removal are sequences of their own.
The removals are all registered together, where no interruption can come between them, so an interruption still takes
every guard off. Rejected: taking turns on every backend, which costs Chromium and WebKit a round trip for each
document; asking all at once and then sending a small call to free the held answers, which is slower than not taking
turns, since each extra answer adds a wait of its own; and not waiting for the other documents' answers, which changes
what the guards decide.

A removal waiting its turn can find its document ended, and an ended document has no answer to give. So where the calls
take turns, a guard in another document also reports what it sees as it sees it, over a BiDi channel its arming call
passes it, which costs no command, and what it reported counts whether or not its removal is answered. A navigation or a
dialog then ends the wait for a document's answer at once, as elsewhere. The target's guard reports what it decided for
its removal to stand in for when that gets no answer: without it, a press it accepted that ended its document looks
undelivered beside a press another document stopped, and the gesture is sent again. It reports from its document's
`pagehide`, so an ordinary gesture sends no message; with no report, as from a page whose own earlier listener hides
`pagehide`, a gesture another document stopped is sent again. A navigation still waiting for its response reaches no
`pagehide`, but its document answers the removal, so a gesture of two or more presses waits for that answer. Rejected:
waiting longer for the answers, which can't bring one from an ended document; reporting every decision as it is made,
which delays the input's answer; counting the presses the other documents' guards stopped and taking the rest as landed,
since a page's earlier listener can hide one, which reports success for a gesture that never landed; and taking the
report as the target's verdict as soon as it comes, as on Chromium, which would leave the removal's answer to arrive
beside the next command's.

The documents the target shows are not other documents. Where the point a gesture starts at is over an `iframe`,
`frame`, `object`, or `embed` that is the target or inside it, the browser delivers the press to the document that
element holds, so no guard is armed there or in the frames nested in it. They hold a witness instead, which stops
nothing and notes a press that lands: without one, nothing records that a press arrived, and a later press stopped in
another document would send the whole gesture again. A press a witness saw completes the action, whatever any guard
stopped, and is never replayed. The frame is asked for only then. Where the browser can't name the frame the element
holds, every child frame of the target's document holds a witness for that gesture: a missing guard is better than an
action that can never complete. Rejected: leaving out every frame inside the target's subtree, which would let a
second iframe there that moves under the pointer take the press.

Both kinds of guard survive `document.open()`, which removes every listener on the window: each observes its document's
children and adds its listeners again when they are replaced, which happens before the browser can deliver another
event. A guard that saw nothing completes the action if no other guard reported a block, because the browser's own media
controls and a page's listeners registered before the guard can hide the events of a gesture that arrived, and a
document that is gone can't answer. Failing on no decision was rejected: it would fail those clicks although they
worked.

Chromium's `Input.dispatchMouseEvent` (for same-process frames) and stock WebKit's Automation input hit-test page
coordinates at dispatch time, and all three browsers (including Firefox) hit-test a child iframe that shifts over a
main-document target; guarding only the target document let a page that moved or covered an iframe after `translate`
deliver the click to an unrelated document's handlers while the target guard saw nothing. Rejected: installing the
full query engine into every frame on the page, which adds unnecessary script injection and state to frames the
locator never touches; blocking `pointerup`/`mouseup` in stray documents, which would break cross-frame `dragTo`
releases; retrying on any stray block without checking `target.decided` or letting an inconclusive removal override
Chromium's resolved `GuardDecided` verdict, which could replay an already-accepted `dblclick` or `tap`; using a
fixed-size eviction set for out-of-order disarms, which could let a delayed arm leak listeners after eviction;
releasing `page.input` while live stray removals are still in flight after interruption, which could suppress a
subsequent mouse click; and letting a broken or navigating sibling frame fail a healthy frame's click.

## Screenshot dimension limits stay with the browser

`Page.screenshot` enforces no client-side width or height cap of its own and leaves dimension limits to each browser. Chromium
(`Page.captureScreenshot`) and stock WebKitGTK (`Page.snapshotRect`) capture PNG images well past 32,767 and 65,535
pixels cleanly — modern WebKitGTK renders with Skia rather than Cairo, so Cairo's 32,767-pixel surface ceiling does not
apply, and Chromium has no 32,767-pixel cap either — matching `API.md` and the 70,000-row PNG capture test in
`packages/browser/test/integration/slice/contents.ts`. (On stock WebKit, JPEG and WebP are re-encoded in-page from that
PNG via `OffscreenCanvas`, whose encoder limits are separate from `Page.snapshotRect`'s own PNG capture.) Firefox
refuses images wider or taller than 65,535 pixels on `browsingContext.captureScreenshot`. Strider reports that refusal as
`InvalidInput` naming `area` and includes Firefox's message. Where Strider would have to complete an image past the
document's edge (above, "A clip is a rectangle of the page"), it refuses one over that limit itself, before allocating
a canvas. Rejected: adding Playwright's 32,767-pixel client-side guard for non-macOS WebKit (a carryover from
Cairo-based builds that Playwright skips on macOS), which would reject captures stock WebKitGTK renders cleanly and
split WebKit from Chromium without cause.

## The cookie jar refuses the cookies browsers refuse

`CookieJar.set`, and a storage state given to `newContext` or `setStorageState`, refuse with `InvalidInput` a cookie
that browsers refuse for its attributes: `SameSite=None`, partitioned, or a `__Secure-` name without `Secure`, and a
`__Host-` name without `Secure`, with a leading-dot domain, or with a path other than `/`, with prefixes matched in
any case. The check runs before anything is sent or changed, and before any capability check. Browsers' automation
commands disagree on these cookies. Chromium refused the prefixed and partitioned ones as an opaque failure. Firefox's
WebDriver BiDi stored the prefixed and partitioned ones, though no page there could set them, and refused
`SameSite=None` without `Secure`. Stock WebKit reported success and stored nothing for the prefixed ones, and refused
the partitioned one as `Unsupported`. Chromium and stock WebKit reported `SameSite=None` without `Secure` set and
stored nothing. So refusing them is
the one outcome every backend can share, and a test can't pass against a state real users never reach. Rejected:
handing them to the browser as they are and documenting each browser's outcome, as Playwright does.

## Release labels are `@see` links to their explanation

The open-output and unstable-Effect-types labels are written as
`@see [Open output](https://usestrider.dev/docs/versioning#open-outputs)` and its counterpart, and the reference and
`INDEX.md` render those two links as labels. The JSDoc checker is vendored from Effect and accepts only its own tags,
so a custom tag such as `@open` would fail it, and editing it would leave Effect's contract. It refuses a `{@link}` to
a URL but accepts a Markdown link, and a label that is its own link can't lose its explanation. Rejected: custom tags
with a patched checker, and a list of labelled declarations kept beside the source, which drifts from it.

## Accessibility hiding stops at the frame the caller named

A role query or a snapshot inside a frame judges what's hidden from accessibility in the frame's own document, as
Playwright does: the caller chose to look inside that iframe. The exception is an iframe with no layout box, which
exposes nothing on any browser, though stock WebKit, and Firefox cross-site, lay its document out as if it were shown.
Rejected: following the iframe's `aria-hidden`, `inert`, or `visibility`, which would break roles moved from
Playwright and answer a click in a `visibility: hidden` iframe with "nothing matched" rather than "not visible".

## A session's end folds where it was received

A session that ends while Strider is still setting it up has the setup interrupted, and its held events and end are
folded at once, in the order received across the connection. Waiting for the setup let a parent's later events fold
first, so the model showed an ended worker alive, and a frame could keep a document it had left. What is given up is
a snapshot whose replies arrived just before the end. Rejected: holding the parent's later events until the child's
setup is done, since a command on the parent would then return before the events sent ahead of its reply had folded,
and a setup waiting on something the parent reports would hang.

## A key sent to a Chromium page stays in the page

Strider sends Chromium a key's Windows key code and no native one, so the browser runs none of its own shortcuts on a
key meant for the page. With the native code, `Control+T` opened a tab the page never heard of, and on macOS an
unhandled `Delete` or `Escape` could open `chrome://help`. The price is that `F5` and `Escape` in fullscreen or pointer
lock no longer drive the browser; `page.reload`, `page.back`, `document.exitFullscreen()`, and
`document.exitPointerLock()` do. Playwright sends no native code either. Rejected: leaving it out on macOS alone, which keeps the shortcuts on other platforms; and sending the correct
Mac key code, which still carries no characters for a key without text, so it could still match a menu item.

## An editing shortcut on macOS is sent with its command

Chromium on macOS leaves shortcuts such as `Meta+a` to the system, which names an editing command for a person's key
press. A sent key skips the system, so Strider sends that command with it, for the chords of macOS's standard key
bindings and Chrome's Edit menu held with `Meta`, `Control`, or `Alt` that Chromium's own table lacks there. The
browser's user agent says whether it runs on macOS, so an attached browser is covered, though one launched with a
`--user-agent` naming another system is not. A chord is matched by the character typed, so `Meta+a` selects all on
any Latin layout, rather than by the key's place, which on a French layout is `q`'s. `Home`, `End`, `PageUp`, and
`PageDown` with no such modifier stay as Chromium has them. A Mac keyboard's `Home` and `End` scroll and leave the
caret, where Strider moves it along the line as on other systems, so a script that uses them behaves the same on
both. `PageUp` and `PageDown` don't: on macOS they scroll and leave the caret, as on a Mac keyboard, and elsewhere
they move it. Rejected: matching by place, as Playwright does; and sending commands on every system, where Chromium's
table already has its shortcuts.

## A binding call's arguments go with the call

A call of an exposed function takes its arguments by value in the page as it is made, and sends them at once, a message a call. Reading them back from the document afterwards was rejected: a document that has gone takes them with it, which lost calls made just before a navigation, not only those from `pagehide`. Sending a burst in one message from a microtask was rejected, as the microtask doesn't run when an iframe is removed, and the listeners that would send it sooner can be removed by `document.open()`. An answer its document isn't there to take is kept under a name the document gives itself, and sent as its page is restored, before the document sends anything again; a restored document has a new realm and id, so neither would find it, and offering each answer to whatever document is there was rejected, as another origin's frame could be. No browser says when it drops a cached document, so a binding keeps answers for 64 departed documents. Where the channel is replaced in a restored document, as on Firefox, the page sends an unanswered call again and the host ignores one it has received, since only the host knows what arrived. The cost is a longer script in every document, with a serializer of its own in place of the browser's, shared with the WebKit helper.

## A repeated object in a result arrives as one object

An object, array, map, or set that a result holds in several places is one JavaScript object in each of them, as it was in the page, on every backend and in a binding's arguments, and one that contains itself is refused. The browsers send its contents once, so sharing keeps the work in proportion to the reply. Rejected: a copy at each place, which lets a small reply from a page grow without bound in Strider's process, 40 nested pairs of one object being about 10¹² objects; and rebuilding cycles, since a value that crosses by value is data, and an argument that contains itself is refused the same way.

## Chromium's arguments are decoded before the function is called

An evaluation calls the caller's function as it is written. An argument CDP can't carry is decoded by an expression sent in `unserializableValue`, and one holding a handle, which an expression can't name, by a call of its own. The protocol documents that field for primitive values JSON can't hold and promises no more, so a Chromium that stopped evaluating it would refuse these calls. Rejected: wrapping the function in one that decodes, which puts a frame of the library's in every stack taken while it runs and moves the function's columns; a call of its own for every such argument, a round trip more for as little as an `undefined` field; and correcting a thrown Error's stack, which leaves the stacks the page reads and the console reports as they were.

## A worker Chromium leaves stuck is warned about

Chromium can leave a dedicated worker held for good where it started as its page was left, and only a reload of that
page starts it again. Strider logs a warning where a worker it takes to be a restored page's hasn't started 5 seconds
after the restore. Chromium can name such a worker late, so the warning can miss one, or name one the page before
started, and its text says so. Rejected: reloading the page, which loses its state and sends its requests again, a
submitted form's included; not holding new workers, which would let their first requests miss routes; warning as the
page is restored, when a worker still loading its script looks the same; and warning for both pages a late worker
could belong to, which would warn falsely far more often, as when a page goes back from one whose own worker is
starting.

## A Chromium page behind another is captured while a screencast runs

Chromium's default screenshot path copies the image once the frame it asks for has been presented, and a tab behind another presents none, so the capture of a still page there goes unanswered. The wait is Chromium's, so Strider works around it: while it captures a page whose context has another tab, which a crashed one stays until it is closed, it runs a screencast of one pixel, which has Chromium take the hidden tab's frames. The screencast has a session of its own, since on the page's session Chromium refuses it beside a caller's screencast, or it leaves the caller's without frames. A page alone in its context is captured as before. Rejected: bringing the page to the front, which changes which page is in front without the caller asking; `CDPScreenshotNewSurface`, which can return an empty image on a new page; a window per page, which is slower and doesn't cover popups; and leaving it to the caller to activate the page. It goes once Chromium's default path no longer waits for presentation.
