/**
 * A client that connects to a running Chromium sees the frames a page already has: its same-site child, its
 * cross-site child, which runs in a process of its own, and that child's own children, one in its process and one
 * back on the page's site, in another, as the client that loaded it does.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { assert, describe, it } from "@effect/vitest"
import { Browser, ConsoleMessage, Deadline, Dialog, Expect, type Frame, Locator, type Page } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import { Protocol } from "@usestrider/browser/protocol"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { site } from "../adapter/harness.ts"
import { chromiumStartable } from "./connectionState.ts"

const timeout = 60_000

const loadedDocument = (frame: Frame.ReadonlyFrame) =>
  frame.status.waitFor((status) =>
    status._tag === "Attached" && Option.exists(status.document, (document) => document.readiness === "complete")
  ).pipe(Deadline.within("5 seconds"))

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
const frame = (url: string) => `<iframe src="${url}"></iframe>`

/**
 * A page at `url`, which opens an alert, held open by the client that loaded it until `dismiss`, and a second client
 * that connected meanwhile, with a command timeout of 1 second, and has waited past it.
 */
const connectedPastDialog = Effect.fnUntraced(function*(endpoint: string, url: string) {
  const first = yield* connect(endpoint)
  const loaded = yield* first.newPage()
  // Closes the browser's own window, so the page is the one the second client has to list
  yield* Effect.forEach(
    yield* first.pages,
    (page) => page.id === loaded.id ? Effect.void : Effect.flatMap(page.control, (other) => other.close())
  )
  const opened = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  yield* Dialog.handle(loaded, (dialog) =>
    Deferred.succeed(opened, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(Dialog.acceptAll(dialog))
    ))
  yield* loaded.goto(url, { waitUntil: "load" })
  yield* Deferred.await(opened).pipe(Effect.timeout("5 seconds"))
  const second = yield* connect(endpoint).pipe(Protocol.withCommandTimeout("1 second"))
  yield* Effect.sleep("3 seconds")
  return { second, dismiss: Deferred.succeed(release, undefined) }
})

const alerts = `<script>setTimeout(() => alert("x"), 100)</script>`

/** The connecting client's handle on the browser's one page, which it still lists. */
const onlyPage = Effect.fnUntraced(function*(browser: Context.Service.Shape<typeof Browser.Browser>) {
  const pages = yield* browser.pages
  assert.strictEqual(pages.length, 1, "the connecting client still lists the page")
  return yield* pages[0]!.control
})

/** A frame tree's URLs, in document order. */
interface Shape {
  readonly url: string
  readonly children: ReadonlyArray<Shape>
}
const shape = (tree: Page.FrameTree): Shape => ({ url: tree.url, children: tree.children.map(shape) })

const startable = chromiumStartable((endpoint) => Chromium.layerConnect(endpoint))
const connect = (endpoint: string) =>
  Layer.build(startable.attach(endpoint).pipe(Layer.provide(NodeSocket.layerWebSocketConstructor))).pipe(
    Effect.map((context) => Context.get(context, Browser.Browser))
  )

/** Checks that a call on what a dialog blocks times out, saying the page hasn't answered. */
const unansweredByDialog = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  call.pipe(
    Deadline.within("1 second"),
    Effect.flip,
    Effect.map((error) => assert.match(String(error), /hasn't answered since Strider attached.*dialog/i))
  )

/** Checks that `inspect` fails at once on a page whose undecided alert keeps its world from being made. */
const refusedInspect = (tab: Page.ObservedPage) =>
  Effect.scoped(tab.inspect).pipe(
    Deadline.within("1 second"),
    Effect.flip,
    Effect.map((error) => assert(error._tag === "PageError" && error.reason._tag === "PromptBlocking", String(error)))
  )

describe("Chromium connected frames", () => {
  it.live(
    "a client that connects sees a page's existing same-site, cross-site, and nested frames",
    () =>
      Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const nested = fixtureUrl(crossSite, "<p>nested</p>")
        const back = fixtureUrl(origin, "<p>back</p>")
        const outer = fixtureUrl(crossSite, `<p>outer</p>${frame(nested)}${frame(back)}`)
        const sameSite = fixtureUrl(origin, "<p>same</p>")
        const main = fixtureUrl(origin, `<h1>Frames</h1>${frame(sameSite)}${frame(outer)}`)
        const expected: Shape = {
          url: main,
          children: [
            { url: sameSite, children: [] },
            { url: outer, children: [{ url: nested, children: [] }, { url: back, children: [] }] }
          ]
        }

        const { endpoint } = yield* startable.start
        const first = yield* connect(endpoint)
        const loaded = yield* first.newPage()
        yield* loaded.goto(main)
        const loadedAll = (tree: Page.FrameTree) => JSON.stringify(shape(tree)) === JSON.stringify(expected)
        // The client that loaded the page sees all five frames once each has committed its document
        yield* loaded.frames.waitFor(loadedAll)

        const second = yield* connect(endpoint)
        const pages = yield* second.pages
        const tabs = yield* Effect.filter(pages, (page) => Effect.map(page.url, (url) => url === main))
        assert.strictEqual(tabs.length, 1, "the connecting client lists the page once")
        const tab = tabs[0]!
        // The connecting client may still be reading the frames' trees: it has five seconds to see all five
        const settled = (page: Page.ObservedPage) =>
          page.frames.waitFor(loadedAll).pipe(Effect.timeoutOption("5 seconds"), Effect.andThen(page.frames))
        const inspected = yield* Effect.scoped(Effect.flatMap(tab.inspect, settled))
        const controlled = yield* Effect.scoped(Effect.flatMap(tab.control, settled))
        assert.deepStrictEqual(
          { inspect: shape(inspected), control: shape(controlled) },
          { inspect: expected, control: expected },
          "the client that connected"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )

  it.live(
    "a client that connects sees what frames logged in documents gone before it connected",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startable.start
        const first = yield* connect(endpoint)
        const loaded = yield* first.newPage()
        const next = fixtureUrl(origin, `<script>console.log("next")</script>`)
        const replaced = fixtureUrl(
          origin,
          `<script>console.log("first"); onload = () => setTimeout(() => location.replace("${next}"))</script>`
        )
        // An iframe that loads another document, and one removed
        yield* loaded.goto(
          fixtureUrl(
            origin,
            `${frame(replaced)}<script>onload = () => { const gone = document.body.appendChild(` +
              `document.createElement("iframe")); gone.contentWindow.console.log("gone"); gone.remove() }</script>`
          ),
          { waitUntil: "load" }
        )
        yield* ConsoleMessage.history(loaded).pipe(
          Effect.repeat({ until: (history) => history.entries.some((message) => message.text === "next") }),
          Deadline.within("5 seconds")
        )

        const second = yield* connect(endpoint)
        const tabs = yield* Effect.filter(
          yield* second.pages,
          (page) => Effect.map(page.url, (url) => url.startsWith(origin))
        )
        const tab = tabs[0]!
        const entries = yield* Effect.scoped(Effect.flatMap(
          tab.inspect,
          (page) => Effect.map(ConsoleMessage.history(page), (history) => history.entries)
        ))
        assert.deepStrictEqual(
          entries.map((message) => [message.text, Option.isSome(message.frame)]).sort(),
          [["first", false], ["gone", false], ["next", true]]
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )

  it.live(
    "commits a 404 response on the first reload of an attached error document",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startable.start
        const first = yield* connect(endpoint)
        const loaded = yield* first.newPage()
        yield* loaded.goto(`${origin}/empty-status?status=404`)
        const errorUrl = "chrome-error://chromewebdata/"
        yield* loaded.pipe(Expect.toHaveURL(errorUrl), Deadline.within("5 seconds"))

        const second = yield* connect(endpoint)
        const pages = yield* second.pages
        const tabs = yield* Effect.filter(pages, (page) => Effect.map(page.url, (url) => url === errorUrl))
        assert.strictEqual(tabs.length, 1, "the connecting client lists the error page once")
        const page = yield* tabs[0]!.control
        const reloaded = yield* page.reload().pipe(Deadline.within("2 seconds"))
        assert(reloaded._tag === "Committed" && Option.isSome(reloaded.response), String(reloaded))
        assert.strictEqual(reloaded.response.value.status, 404)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )

  it.live(
    "a client that connects reads a reopened page and its frames as loading until they close",
    () =>
      Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const sameSite = fixtureUrl(origin, "<p>same</p>")
        const cross = fixtureUrl(crossSite, "<p>cross</p>")
        const { endpoint } = yield* startable.start
        const first = yield* connect(endpoint)
        const loaded = yield* first.newPage()
        const url = fixtureUrl(origin, "<p>main</p>")
        yield* loaded.goto(url, { waitUntil: "load" })

        // Reopening the page drops its frames, so it writes the frames the case then reopens
        yield* loaded.evaluateInMainWorld((html) => {
          document.open()
          document.write(html)
        }, `${frame(sameSite)}${frame(cross)}`)
        const tree = yield* loaded.frames.waitFor((tree) =>
          tree.children.length === 2 && tree.children[0]!.url === sameSite && tree.children[1]!.url === cross
        )
        const frames = yield* Effect.forEach(tree.children, (child) => loaded.frameById(child.id))
        for (const child of frames) {
          yield* loadedDocument(child)
          yield* child.evaluateInMainWorld(() => {
            document.open()
            document.write("<p>reopened</p>")
          })
        }

        const second = yield* connect(endpoint)
        const tabs = yield* Effect.filter(yield* second.pages, (page) => Effect.map(page.url, (each) => each === url))
        const tab = yield* tabs[0]!.control
        const seen = yield* tab.frames.waitFor((tree) =>
          tree.children.length === 2 && tree.children[0]!.url === sameSite && tree.children[1]!.url === cross
        ).pipe(Deadline.within("5 seconds"))
        const connected = yield* Effect.forEach(
          [seen, ...seen.children],
          (each) => tab.frameById(each.id)
        )
        const readiness = Effect.forEach(
          connected,
          (each) =>
            Effect.map(each.status, (status) =>
              status._tag === "Attached"
                ? Option.match(status.document, {
                  onNone: () => "none",
                  onSome: (d) => d.readiness
                })
                : status._tag)
        )
        assert.deepStrictEqual(yield* readiness, ["loading", "loading", "loading"])

        for (const child of frames) {
          yield* child.evaluateInMainWorld(() => document.close())
        }
        yield* loaded.evaluateInMainWorld(() => document.close())
        for (const each of connected) yield* loadedDocument(each)
        assert.deepStrictEqual(yield* readiness, ["complete", "complete", "complete"])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )

  it.live(
    "a page whose dialog was open for longer than the command timeout works once it closes",
    () =>
      Effect.gen(function*() {
        const { origin } = yield* site
        const { endpoint } = yield* startable.start
        const { dismiss, second } = yield* connectedPastDialog(
          endpoint,
          fixtureUrl(origin, `<p>main</p>${alerts}`)
        )
        const page = yield* onlyPage(second)
        yield* unansweredByDialog(page.evaluate(() => document.readyState))
        yield* unansweredByDialog(page.goto(origin))
        yield* unansweredByDialog(page.reload())
        // Even an unconditional predicate cannot run until the page reports its first document.
        yield* unansweredByDialog(page.url.waitFor(() => true))
        yield* unansweredByDialog(page.locator("p").readText)
        yield* dismiss
        assert.strictEqual(
          yield* page.evaluate(() => document.readyState).pipe(Deadline.within("5 seconds")),
          "complete"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )

  it.live(
    "a cross-site iframe whose dialog was open for longer than the command timeout works once it closes",
    () =>
      Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const child = fixtureUrl(crossSite, `<p>child</p>${alerts}`)
        const { endpoint } = yield* startable.start
        const { dismiss, second } = yield* connectedPastDialog(
          endpoint,
          fixtureUrl(origin, frame(child))
        )
        const page = yield* onlyPage(second)
        const blocked = yield* page.frames.waitFor((tree) => tree.children.length === 1).pipe(
          Deadline.within("5 seconds")
        )
        const held = yield* page.frameById(blocked.children[0]!.id)
        yield* unansweredByDialog(held.evaluate(() => document.readyState))
        yield* unansweredByDialog(held.goto(origin, { waitUntil: "load" }))
        yield* dismiss
        const tree = yield* page.frames.waitFor((tree) => tree.children[0]?.url === child).pipe(
          Deadline.within("5 seconds")
        )
        const iframe = yield* page.frameById(tree.children[0]!.id)
        assert.strictEqual(
          yield* iframe.evaluate(() => document.querySelector("p")?.textContent).pipe(Deadline.within("5 seconds")),
          "child"
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )
  it.live(
    "an undecided alert blocks evaluation, frame resolution, storage export and a first inspect, but not one whose world exists or can be made",
    () =>
      Effect.gen(function*() {
        const { crossSite, origin } = yield* site
        const { endpoint } = yield* startable.start
        const browser = yield* connect(endpoint)
        const known = new Set((yield* browser.pages).map((page) => page.id))
        /** Opens a tab as the browser's user does, and waits for it to be listed and loaded. */
        const openTab = Effect.fnUntraced(function*(name: string) {
          const url = fixtureUrl(origin, `<p>${name}</p><iframe></iframe>`)
          yield* Effect.promise(() => fetch(`${endpoint}/json/new?${encodeURIComponent(url)}`, { method: "PUT" }))
          const listed = yield* browser.pages.waitFor((pages) => pages.some((page) => !known.has(page.id)))
          const tab = listed.find((page) => !known.has(page.id))!
          known.add(tab.id)
          yield* tab.status.waitFor((status) =>
            status._tag === "Open" && status.url === url && status.document.readiness === "complete"
          )
          return tab
        })
        /** Opens an alert nothing will decide, without making the page's isolated world. */
        const alertOn = Effect.fnUntraced(function*(page: Page.Page) {
          yield* page.evaluateInMainWorld(() => {
            setTimeout(() => alert("x"), 0)
          })
          yield* page.status.waitFor((status) => status._tag === "Open" && Option.isSome(status.prompt))
        })

        const evaluated = yield* openTab("evaluated")
        const page = yield* evaluated.control
        yield* alertOn(page)
        const error = yield* page.evaluate(() => document.readyState).pipe(Deadline.within("2 seconds"), Effect.flip)
        assert(error._tag === "PageError" && error.reason._tag === "PromptBlocking", String(error))

        // Neither the locator engine nor the storage reader has run in this document.
        const resolved = yield* page.frame(page.locator("iframe")).resolve.pipe(
          Deadline.within("2 seconds"),
          Effect.flip
        )
        const exported = yield* Effect.scoped(
          Effect.flatMap(
            page.context.control,
            (context) => context.exportStorageState.pipe(Deadline.within("2 seconds"), Effect.flip)
          )
        )
        assert(
          Locator.isLocatorError(resolved) && resolved.reason._tag === "PromptBlocking",
          `${resolved}\n${exported}`
        )
        assert.include(String(exported), "An open alert \"x\" blocks the page")

        const inspected = yield* openTab("inspected")
        // The first inspect makes the world, before the dialog opens
        yield* Effect.scoped(inspected.inspect)
        yield* alertOn(yield* inspected.control)
        yield* Effect.scoped(inspected.inspect).pipe(Deadline.within("2 seconds"))

        // The locator read above made no world in this document: it was refused before asking
        yield* refusedInspect(evaluated)

        /** A tab showing an alert that an iframe at `url` opens. */
        const framedAlert = Effect.fnUntraced(function*(name: string, url: string) {
          const tab = yield* openTab(name)
          const control = yield* tab.control
          yield* control.evaluateInMainWorld((url) => {
            setTimeout(() => {
              document.querySelector("iframe")!.src = url
            }, 0)
          }, url)
          yield* control.status.waitFor((status) => status._tag === "Open" && Option.isSome(status.prompt))
          return tab
        })
        const alerting = `<script>alert("x")</script>`
        // One in the page's own process blocks it
        yield* refusedInspect(yield* framedAlert("same-site", fixtureUrl(origin, alerting)))
        // One with a process of its own leaves the page's world to be made, even on the page's own origin
        const isolated = yield* framedAlert(
          "isolated",
          `${origin}/document-isolation?html=${encodeURIComponent(alerting)}`
        )
        yield* Effect.scoped(isolated.inspect).pipe(Deadline.within("2 seconds"))
        // Last, since other tabs' iframes of that site may share the process it blocks
        yield* Effect.scoped((yield* framedAlert("cross-site", fixtureUrl(crossSite, alerting))).inspect).pipe(
          Deadline.within("2 seconds")
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    timeout
  )
})
