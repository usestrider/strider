/**
 * The third slice: the other event modules, through the public API on every backend's layer. Call
 * sites 2, 4 + 9, 5 and 8 of API.md, and around them what the design says each module does: downloads saved,
 * read and canceled, file choosers answered or canceled, console messages and exceptions attributed and
 * encoded, navigations that end well or badly, requests and bodies, workers evaluated in, WebSocket frames, and
 * `Unsupported` wherever a backend can't report something.
 */
import { assert, describe, layer } from "@effect/vitest"
import {
  AutoResolution,
  Browser,
  BrowserWorker,
  ConsoleMessage,
  Deadline,
  type Declaration,
  Dialog,
  Download,
  Expect,
  FileChooser,
  FileInput,
  Frame,
  Har,
  Locator,
  NetworkConnection,
  NetworkRequest,
  NetworkResponse,
  Page,
  PageLifecycle,
  PageNavigation,
  Popup,
  Reason,
  Route,
  Subscription,
  Target,
  UncaughtException,
  Url,
  Watchable
} from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import * as fs from "node:fs"
import * as http from "node:http"
import type * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import * as Handles from "../../../src/internal/handles.ts"
import { site } from "../adapter/harness.ts"
import { listenOnLoopback } from "../ports.ts"
import {
  attributesDedicatedWorkerRequests,
  emptyErrorMessageReads,
  emptyErrorNameReads,
  fullySupports,
  inheritedErrorNameReads,
  preflightReported,
  requestCausesInPart,
  status,
  supports
} from "./capabilities.ts"
import { leaveFromPage } from "./leaveFromPage.ts"
import { navigationFailure } from "./navigationFailure.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

const fixtureUrl = (origin: string, html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`

/** A page on the local site, showing `html`, and the site's origin. */
const fixture = Effect.fnUntraced(function*(html: (origin: string) => string) {
  const served = yield* site
  return { url: fixtureUrl(served.origin, html(served.origin)), origin: served.origin }
})

/** A button that runs `code` when clicked. */
const button = (label: string, code: string) =>
  `<button onclick="${code.replaceAll("&", "&amp;").replaceAll(`"`, "&quot;")}">${label}</button>`

const chooser =
  `<input id="f" type="file" style="display:none" onchange="document.getElementById('out').textContent = [...this.files].map((file) => file.name).join(',')">${
    button("Upload", "document.getElementById('f').click()")
  }<p id="out">nothing yet</p>`

const temporary = () => fs.mkdtempSync(path.join(os.tmpdir(), "strider-saved-"))

/** Where the backend lacks `capability`, a subscription that needs it is refused, naming it: whether it was. */
const refused = Effect.fnUntraced(function*(
  capability: string,
  subscribe: (
    page: Page.Page
  ) => Effect.Effect<
    unknown,
    Subscription.SubscriptionError | Declaration.DeclarationError | Target.TargetGone,
    Scope.Scope
  >
) {
  if (yield* supports(capability)) return false
  yield* Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const error = yield* Effect.flip(Effect.asVoid(subscribe(page)))
    assert.deepInclude(error.reason, { _tag: "Unsupported", capability })
  }))
  return true
})

/** The reason a page operation failed with; any other outcome fails the test. */
const refusal = (exit: Exit.Exit<unknown, unknown>) => {
  assert(Exit.isFailure(exit), "the call is refused")
  const error = Cause.squash(exit.cause)
  assert(Page.isPageError(error), String(error))
  return error.reason
}

/**
 * A site of its own that answers a CORS preflight for any origin, header and method, and `/data` with `{}` for any
 * origin: its origin, a port apart from the fixture's, so a fetch with a custom header is preflighted, and the
 * methods it was sent, in order.
 */
const corsSite = Effect.acquireRelease(
  Effect.callback<{ server: http.Server; origin: string; methods: Array<string> }>((resume) => {
    const methods: Array<string> = []
    const server = http.createServer((request, response) => {
      methods.push(request.method ?? "GET")
      const allow = { "access-control-allow-origin": "*" }
      if (request.method === "OPTIONS") {
        response.writeHead(204, {
          ...allow,
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "*"
        })
        return response.end()
      }
      response.writeHead(200, { ...allow, "content-type": "application/json" })
      response.end("{}")
    })
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      resume(Effect.succeed({ server, origin: `http://127.0.0.1:${port}`, methods }))
    })
  }),
  ({ server }) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections()
      server.close(() => resume(Effect.void))
    })
)

/**
 * A site of its own whose `/file` is a download: the whole body at once (`hold: false`), or its headers and a first
 * part, holding the rest open until the site closes (`hold: true`).
 */
const downloadSite = (hold: boolean) =>
  Effect.acquireRelease(
    Effect.callback<{ server: http.Server; origin: string }>((resume) => {
      const server = http.createServer((request, response) => {
        if (!request.url?.startsWith("/file")) return html(response)
        if (!hold) {
          response.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-disposition": "attachment; filename=hello.txt"
          })
          return response.end("hello, download")
        }
        const part = Buffer.alloc(64 * 1024, 97)
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment; filename=held.bin",
          "content-length": String(part.length * 16)
        })
        response.write(part)
      })
      const html = (response: http.ServerResponse) => {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.end(`<a href="/file" download>Export</a>`)
      }
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as net.AddressInfo
        resume(Effect.succeed({ server, origin: `http://127.0.0.1:${port}` }))
      })
    }),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  )

/**
 * A site of its own that holds `/pending` until the case answers it: `/app` has a same-origin iframe that fetches it
 * and shows what it got, `/cross-site` has that iframe on another site, holding a quiet iframe on a third, `/cross-site-worker`
 * has an iframe on another site whose dedicated worker fetches it (`/worker`), and every other path answers `server`.
 * `/cross-site-worker-left` has that worker's iframe answer `/pending` itself as it's left: its `pagehide` asks for
 * `/left`, which answers, and then keeps its main thread busy, so the worker isn't frozen yet as the answer arrives.
 * Restored, it has the worker fetch `/again`, which the next leave answers the same way.
 */
const heldSite = Effect.gen(function*() {
  let resolve: (response: http.ServerResponse) => void
  const held = new Promise<http.ServerResponse>((done) => resolve = done)
  let resolveAgain: (response: http.ServerResponse) => void
  const heldAgain = new Promise<http.ServerResponse>((done) => resolveAgain = done)
  const pages: Record<string, string> = {
    "/app": `<iframe src="/inner"></iframe>`,
    "/inner": `<script>fetch("/pending").then((r) => r.text()).then((text) => document.body.append(text))</script>`,
    "/worker": `<script>
const get = (path) => 'fetch("' + location.origin + path + '").then((r) => r.text()).then((text) => { postMessage(text)'
const again = location.search === "?again" ? '; ' + get("/again") + ' })' : ''
const told = location.search === "?left" ? '; onmessage = () => ' + get("/again") + ' })' : ''
const source = get("/pending") + again + ' })' + told
const worker = new Worker(URL.createObjectURL(new Blob([source])))
worker.onmessage = (event) => document.body.append(event.data)
if (location.search === "?left") addEventListener("pagehide", () => {
  navigator.sendBeacon("/left")
  const until = performance.now() + 200
  while (performance.now() < until);
})
if (location.search === "?left") addEventListener("pageshow", (event) => { if (event.persisted) worker.postMessage("") })
</script>`
  }
  let left = 0
  const server = http.createServer((request, response) => {
    if (request.url === "/pending") return resolve(response)
    if (request.url === "/again") return resolveAgain(response)
    if (request.url === "/left") {
      const answer = left++ === 0 ? held : heldAgain
      answer.then((pending) => pending.end("answered"))
      return response.end()
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    const { port } = server.address() as net.AddressInfo
    const crossSite: Record<string, string> = {
      "/cross-site": `<iframe src="http://localhost:${port}/middle"></iframe>`,
      "/cross-site-worker": `<iframe src="http://localhost:${port}/worker?again"></iframe>`,
      "/cross-site-worker-left": `<iframe src="http://localhost:${port}/worker?left"></iframe>`,
      "/middle": `<iframe src="http://a.localhost:${port}/quiet"></iframe>${pages["/inner"]}`
    }
    response.end(crossSite[request.url!] ?? pages[request.url!.split("?")[0]!] ?? "server")
  })
  const port = yield* listenOnLoopback(server)
  return { origin: `http://127.0.0.1:${port}`, held, heldAgain }
})

/** That closing `scope` succeeded; if it failed on the downloads directory, what that directory still held. */
const closesCleanly = Effect.fnUntraced(function*(scope: Scope.Closeable) {
  const exit = yield* Effect.exit(Scope.close(scope, Exit.void))
  if (Exit.isSuccess(exit)) return
  const pretty = Cause.pretty(exit.cause)
  const directory = /(\/[^\s()]*strider-downloads-[^\s()/]+)/.exec(pretty)?.[1]
  const left = directory !== undefined && fs.existsSync(directory) ? fs.readdirSync(directory) : []
  assert.fail(`The context's release failed, leaving ${JSON.stringify(left)} in ${directory}:\n${pretty}`)
})

export const modules = (name: "Chromium" | "Firefox" | "WebKit", backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} event modules`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      // ── Download ──

      it.effect("runs call site 5: a download, saved to a path", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { url } = yield* fixture(() => `<a href="/download" download>Export CSV</a>`)
          const saved = path.join(temporary(), "export.csv")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const download = yield* Download.next(page)
            yield* page.getByText("Export CSV").click()
            const file = yield* download
            yield* file.saveAs(saved)
            assert.strictEqual(fs.readFileSync(saved, "utf8"), "hello, download")
            assert.strictEqual(file.suggestedFilename, "hello.txt")
            assert.strictEqual((yield* file.status)._tag, "Completed")
            // One handle per download, from the page's log and the context's
            const seen = yield* Download.history(page.context)
            assert.isTrue(seen.entries[0] === file)
          }))
        }), timeout)

      it.effect("saves a download into directories that don't exist yet", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { url } = yield* fixture(() => `<a href="/download" download>Export</a>`)
          const saved = path.join(temporary(), "these", "are", "new", "export.csv")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const download = yield* Download.next(page)
            yield* page.getByText("Export").click()
            yield* (yield* download).saveAs(saved)
            assert.strictEqual(fs.readFileSync(saved, "utf8"), "hello, download")
          }))
        }), timeout)

      it.effect("reads a download's bytes, and its file goes with its context", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { url } = yield* fixture(() => `<a href="/download" download>Export</a>`)
          const scope = yield* Scope.make()
          const file = yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(url)
            const download = yield* Download.next(page)
            yield* page.getByText("Export").click()
            return yield* download
          }).pipe(Scope.provide(scope))
          const bytes = yield* Stream.runCollect(file.stream)
          assert.strictEqual(Buffer.concat(Array.from(bytes)).toString("utf8"), "hello, download")
          yield* file.finished
          yield* Scope.close(scope, Exit.void)
          const error = yield* file.saveAs(path.join(temporary(), "late.txt")).pipe(Effect.flip)
          assert(Target.isTargetGone(error), String(error))
          assert.strictEqual(error.reason._tag, "UserContextRemoved")
        }), timeout)

      it.effect("names a download's page, and the path of its file", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { url } = yield* fixture(() => `<a href="/download" download>Export</a>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const fromPage = yield* Download.next(page)
            yield* page.getByText("Export").click()
            const first = yield* fromPage
            assert.isTrue(first.page === page)
            const written = yield* first.path
            assert.strictEqual(fs.readFileSync(written, "utf8"), "hello, download")
            const fromContext = yield* Download.next(page.context)
            yield* page.getByText("Export").click()
            const second = yield* fromContext
            assert.isTrue(second.page === page)
            assert.notStrictEqual(yield* second.path, written)
          }))
        }), timeout)

      // A link without the `download` attribute navigates, and the response's attachment header turns that
      // navigation into a download: the page, written in place on about:blank, stays as it was, and the same link
      // downloads again
      it.effect("downloads twice from a page whose link navigation became a download", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.setContent(`<a href="${origin}/download">Export</a>`)
            const first = yield* Download.next(page)
            yield* page.getByText("Export").click()
            const download1 = yield* first
            const second = yield* Download.next(page)
            yield* page.getByText("Export").click()
            const download2 = yield* second
            assert.strictEqual(fs.readFileSync(yield* download1.path, "utf8"), "hello, download")
            assert.strictEqual(fs.readFileSync(yield* download2.path, "utf8"), "hello, download")
          }))
        }), timeout)

      it.effect(
        "evaluates immediately after a link-click download from a setContent page",
        () =>
          Effect.gen(function*() {
            if (yield* refused("downloads", (page) => Download.next(page))) return
            const { origin } = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.setContent(
                `<a href="${origin}/download">Export</a><script>window.__marker = "alive"</script>`
              )
              const pending = yield* Download.next(page)
              yield* page.getByText("Export").click()
              const download = yield* pending
              assert.strictEqual(
                yield* page.evaluate(() => document.querySelector("a")?.textContent),
                "Export"
              )
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => (globalThis as { __marker?: string }).__marker),
                "alive"
              )
              const handle = yield* page.evaluateHandleInMainWorld(() => ({
                marker: (globalThis as { __marker?: string }).__marker
              }))
              assert.strictEqual(yield* handle.evaluate((value) => value.marker), "alive")
              yield* download.finished
            }))
          }),
        timeout
      )

      // A page opened to load an attachment downloads it instead: the download is the opener's, where the link was
      // clicked or the script ran. A popup that loaded a page of its own keeps the downloads it starts.
      it.effect(
        "reports a download a target=_blank link starts on the page that opened it",
        () =>
          Effect.gen(function*() {
            if (yield* refused("downloads", (page) => Download.next(page))) return
            const { url } = yield* fixture((origin) =>
              `<a href="/download" target="_blank">Export</a><a href="/download" target="_blank" rel="noopener">Export without opener</a>${
                button("Export by script", "window.open('/download')")
              }` +
              `<a href="${fixtureUrl(origin, `<a href="/download">Export here</a>`)}" target="_blank">Open</a>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(url)
              for (const name of ["Export", "Export by script", "Export without opener"]) {
                const download = yield* Download.next(page)
                yield* page.getByText(name, { exact: true }).click()
                const file = yield* download
                assert.isTrue(file.page === page, name)
                // Firefox suggests `hello(1).txt` for the second, after the first in the same directory
                assert.isTrue(file.url.endsWith("/download"), file.url)
                yield* file.finished
              }
              const opened = yield* Popup.next(page)
              yield* page.getByText("Open", { exact: true }).click()
              const popup = yield* (yield* opened).control
              const download = yield* Download.next(popup)
              yield* popup.getByText("Export here").click()
              const file = yield* download
              assert.isTrue(file.page === popup)
              yield* file.finished
            }))
          }),
        timeout
      )

      it.effect("keeps a later download on an already open blank popup", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { url } = yield* fixture(() => button("Open blank", "window.open()"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(url)
            const opened = yield* Popup.next(page)
            yield* page.getByText("Open blank").click()
            const popup = yield* (yield* opened).control
            assert.strictEqual(yield* popup.url, "about:blank")
            const download = yield* Download.next(page.context)
            const navigation = yield* popup.goto(new URL("/download", url).href, { accept: ["download"] })
            assert.strictEqual(navigation._tag, "BecameDownload")
            const file = yield* download
            yield* file.finished
            assert.isTrue(file.page === popup, "an already open blank popup keeps its download")
          }))
        }), timeout)

      it.effect("deletes a download's file, and refuses to read it after", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { url } = yield* fixture(() => `<a href="/download" download>Export</a>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const download = yield* Download.next(page)
            yield* page.getByText("Export").click()
            const file = yield* download
            const written = yield* file.path
            yield* file.delete
            assert.isFalse(fs.existsSync(written))
            yield* file.delete
            const deleted = (error: unknown) => {
              assert(Download.isDownloadError(error), String(error))
              assert.strictEqual(error.reason._tag, "DownloadDeleted")
            }
            deleted(yield* file.saveAs(path.join(temporary(), "deleted.txt")).pipe(Effect.flip))
            deleted(yield* file.path.pipe(Effect.flip))
            deleted(yield* Stream.runDrain(file.stream).pipe(Effect.flip))
          }))
        }), timeout)

      it.effect(
        "keeps a download in a caller-owned directory, named from the working directory, after its context closes, until it is deleted",
        () =>
          Effect.gen(function*() {
            if (yield* refused("downloads", (page) => Download.next(page))) return
            const { url } = yield* fixture(() => `<a href="/download" download>Export</a>`)
            const directory = yield* Effect.acquireRelease(
              Effect.sync(temporary),
              (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
            )
            const { file, written } = yield* Effect.scoped(Effect.gen(function*() {
              // Relative to the program's working directory, not the browser's
              const page = yield* Browser.newPage({ downloads: { directory: path.relative(process.cwd(), directory) } })
              yield* page.goto(url)
              const download = yield* Download.next(page)
              yield* page.getByText("Export").click()
              const file = yield* download
              return { file, written: yield* file.path }
            }))
            assert.strictEqual(path.dirname(written), directory)
            assert.isTrue(fs.existsSync(written))
            assert.strictEqual(yield* file.path, written)
            yield* file.delete
            assert.isFalse(fs.existsSync(written))
          }),
        timeout
      )

      it.effect(
        "cancels a download where the backend can, and reports progress where it does",
        () =>
          Effect.gen(function*() {
            if (yield* refused("downloads", (page) => Download.next(page))) return
            const { url } = yield* fixture(() => `<a href="/slow-download" download>Slow</a>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const download = yield* Download.next(page)
              yield* page.getByText("Slow").click()
              const file = yield* download
              if (name === "Chromium") {
                const progress = yield* file.status.waitFor((status) =>
                  status._tag === "InProgress" && Option.isSome(status.total)
                )
                assert(progress._tag === "InProgress")
                assert.deepStrictEqual(progress.total, Option.some(4 * 64 * 1024))
              }
              if (name === "Firefox") {
                const refused = yield* file.cancel.pipe(Effect.flip)
                assert(Download.isDownloadError(refused), String(refused))
                assert.strictEqual(refused.reason._tag, "Unsupported")
                // Without the launch option that opens Firefox's privileged channel (FirefoxSystemAccess.test.ts)
                assert.include(String((refused.reason as { readonly hint?: string }).hint), "allowSystemAccess")
                yield* file.finished
                return
              }
              yield* file.cancel
              const error = yield* file.finished.pipe(Effect.flip)
              assert(Download.isDownloadError(error), String(error))
              assert.strictEqual(error.reason._tag, "DownloadCanceled")
              assert.strictEqual((yield* file.status)._tag, "Canceled")
              // A wait on a status it can no longer reach says it settled, with what on (QUIRKS.md, Q62)
              const settled = yield* file.status.waitFor((status) => status._tag === "Completed").pipe(Effect.flip)
              assert(Watchable.isEnded(settled), String(settled))
              assert.deepInclude(settled.value, { _tag: "Canceled" })
            }))
          }),
        timeout
      )

      // Chromium answers a context's disposal before the downloads in it end, and finishes or cancels them after:
      // the closer to its completion a download is as its context closes, the likelier its file lands in the
      // directory while it is being removed, so the case closes ten in turn: without waiting for them, five already
      // fail
      it.effect("closes a context whose download has received its whole body", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { origin } = yield* downloadSite(false)
          yield* Effect.forEach(Array.from({ length: name === "Chromium" ? 10 : 1 }), () =>
            Effect.gen(function*() {
              const scope = yield* Scope.make()
              yield* Effect.gen(function*() {
                const page = yield* Browser.newPage()
                yield* page.goto(`${origin}/`)
                const download = yield* Download.next(page)
                yield* Effect.forkScoped(Effect.ignore(page.getByText("Export").click()))
                const file = yield* download
                // Where the backend reports progress, until the last byte; it may complete first
                yield* Effect.ignore(
                  file.status.waitFor((status) => status._tag === "InProgress" && status.received === 15)
                )
              }).pipe(Scope.provide(scope))
              yield* closesCleanly(scope)
            }), { discard: true })
        }), timeout)

      it.effect("closes a context while a download's body is still arriving", () =>
        Effect.gen(function*() {
          if (yield* refused("downloads", (page) => Download.next(page))) return
          const { origin } = yield* downloadSite(true)
          const scope = yield* Scope.make()
          yield* Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(`${origin}/`)
            const download = yield* Download.next(page)
            yield* page.getByText("Export").click()
            const file = yield* download
            if (name === "Chromium") {
              yield* file.status.waitFor((status) => status._tag === "InProgress" && status.received > 0)
            }
          }).pipe(Scope.provide(scope))
          yield* closesCleanly(scope)
        }), timeout)

      // ── FileChooser ──

      it.effect("answers a file chooser with the page's handler", () =>
        Effect.gen(function*() {
          if (yield* refused("fileChooser", (page) => FileChooser.next(page))) {
            // Nor is a handler registered that nothing would ask
            yield* refused(
              "fileChooser",
              (page) => FileChooser.handle(page, (chooser) => chooser.cancel)
            )
            return
          }
          const { url } = yield* fixture(() => chooser)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const choosers = yield* FileChooser.next(page)
            const handler = yield* FileChooser.handle(page, FileChooser.choose(FileInput.local(import.meta.filename)))
            yield* page.getByRole("button", { name: "Upload" }).click()
            assert.deepStrictEqual(yield* choosers, { _tag: "Single" })
            yield* page.getByText("modules.ts").pipe(Expect.toBeVisible)
            assert.strictEqual(yield* handler.handled, 1)
            assert.strictEqual((yield* FileChooser.history(page, { multiple: false })).entries.length, 1)
          }))
        }), timeout)

      it.effect("cancels a chooser no handler answers, and reports it", () =>
        Effect.gen(function*() {
          if (yield* refused("fileChooser", (page) => FileChooser.next(page))) return
          const { url } = yield* fixture(() => chooser)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const decisions = yield* AutoResolution.next(page, { subject: "FileChooser" })
            yield* page.getByRole("button", { name: "Upload" }).click()
            const decided = yield* decisions
            assert.deepStrictEqual(decided.subject, { _tag: "FileChooser" })
            assert.strictEqual(decided.decision, "cancel")
            assert.deepStrictEqual(decided.policy, { _tag: "Default" })
            yield* page.getByText("nothing yet").pipe(Expect.toBeVisible)
          }))
        }), timeout)

      it.effect("cancels a chooser for one file given two", () =>
        Effect.gen(function*() {
          if (yield* refused("fileChooser", (page) => FileChooser.next(page))) return
          const { url } = yield* fixture(() => chooser)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const both = [FileInput.local(import.meta.filename), FileInput.local(import.meta.filename)]
            const handler = yield* FileChooser.handle(page, FileChooser.choose(both))
            const decisions = yield* AutoResolution.next(page)
            yield* page.getByRole("button", { name: "Upload" }).click()
            assert.strictEqual((yield* decisions).decision, "cancel")
            assert.strictEqual(yield* handler.handled, 0)
          }))
        }), timeout)

      it.effect(
        "refuses a missing local file through an input and through a chooser",
        () =>
          Effect.gen(function*() {
            if (yield* refused("fileChooser", (page) => FileChooser.next(page))) return
            const missing = path.join(os.tmpdir(), "strider-nowhere", "missing.txt")
            const { url } = yield* fixture(() => chooser)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              // A launched local path is checked on this machine before the browser is asked
              const refusal = yield* page.locator("#f").setInputFiles(FileInput.local(missing)).pipe(Effect.flip)
              assert(Locator.isLocatorError(refusal) && refusal.reason._tag === "FileUnreadable", String(refusal))
              assert.strictEqual(refusal.reason.path, missing)
              // A chooser's decision fails with `FileUnreadable` the same way, which is logged, and the chooser is
              // canceled with the input left empty
              const decisions = yield* AutoResolution.next(page, { subject: "FileChooser" })
              const handler = yield* FileChooser.handle(page, FileChooser.choose(FileInput.local(missing)))
              yield* page.getByRole("button", { name: "Upload" }).click()
              assert.strictEqual((yield* decisions).decision, "cancel")
              assert.strictEqual(yield* handler.handled, 0)
              yield* page.getByText("nothing yet").pipe(Expect.toBeVisible)
            }))
          }),
        timeout
      )

      it.effect(
        "reports no file chooser for a picker no input element backs, and the page's picker is rejected",
        () =>
          Effect.gen(function*() {
            // showOpenFilePicker is Chromium's alone of the three
            if (name !== "Chromium") return
            const { url } = yield* fixture(() =>
              `${
                button(
                  "Pick",
                  "const out = document.getElementById('out'); out.textContent = 'pending'; showOpenFilePicker().then(() => { out.textContent = 'settled: resolved' }, (error) => { out.textContent = 'settled: rejected ' + error.name + ': ' + error.message })"
                )
              }<p id="out">nothing yet</p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              yield* FileChooser.handle(page, FileChooser.choose(FileInput.local(import.meta.filename)))
              const choosers = yield* FileChooser.next(page).pipe(Deadline.within("1 second"))
              yield* page.getByRole("button", { name: "Pick" }).click()
              const error = yield* Effect.flip(choosers)
              assert(Deadline.isTimeout(error), String(error))
              // Chromium rejects the picker itself while it intercepts choosers
              yield* page.getByText("settled: rejected AbortError").pipe(Expect.toBeVisible)
            }))
          }),
        timeout
      )

      // ── PageNavigation and PageLifecycle on a context ──

      it.effect(
        "reports a context's navigations, frames, loads and closes from pages opened after it subscribed, and no other context's",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => `<iframe srcdoc="<p>inside</p>"></iframe>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext()
              const elsewhere = yield* Browser.newPage()
              const before = yield* context.newPage
              yield* before.goto(url, { waitUntil: "load" })
              const navigations = yield* PageNavigation.stream(context)
              const lifecycle = yield* PageLifecycle.stream(context, { events: ["FrameAdded", "Loaded", "Closed"] })
              const seen = yield* Effect.forkScoped(Stream.runCollect(Stream.take(navigations, 1)))
              const happened = yield* Effect.forkScoped(
                Stream.runCollect(Stream.takeUntil(lifecycle, (event) => event._tag === "Closed"))
              )
              yield* elsewhere.goto(url)
              const later = yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* context.newPage
                yield* page.goto(url, { waitUntil: "load" })
                return page.id
              }))
              const [navigation] = yield* Fiber.join(seen)
              assert.strictEqual(navigation!.page, later)
              const events = Array.from(yield* Fiber.join(happened))
              assert.isTrue(events.every((event) => event.page === later))
              assert.isTrue(events.some((event) => event._tag === "FrameAdded"))
              assert.isTrue(events.some((event) => event._tag === "Loaded" && event.url === url))
              assert.strictEqual(events.at(-1)!._tag, "Closed")
            }))
          }),
        timeout
      )

      // ── ConsoleMessage, UncaughtException ──

      it.effect(
        "reports console messages to their page and context, from the page and its worker",
        () =>
          Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              `<script>function log() { console.error("bad thing") }</script>${button("Log", "log()")}${
                button("Work", "window.worker = new Worker('/worker.js')")
              }`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const errors = yield* ConsoleMessage.next(page, { level: "error", text: /bad/ })
              const fromWorker = yield* ConsoleMessage.next(page.context, { text: "from the worker" })
              yield* page.getByText("Log").click()
              const message = yield* errors
              assert.strictEqual(message.text, "bad thing")
              assert.deepStrictEqual(message.origin, { _tag: "Page", page: page.id })
              const location = Option.getOrThrow(message.location)
              assert.strictEqual(location.line, 1, "1-based, on the page's one line")
              assert.isAbove(location.column, 1)
              // The stack starts at the call, in the function that made it, and the location is its top frame's
              const [top, caller] = message.stackTrace
              assert.isDefined(caller, "the click handler that called log()")
              assert.deepInclude(top, { functionName: "log", url: Option.some(yield* page.url), line: 1 })
              assert.deepStrictEqual(
                Option.some({ ...location }),
                Option.map(top!.url, (url) => ({
                  url,
                  line: top!.line,
                  column: top!.column,
                  scriptId: top!.scriptId
                }))
              )
              assert.strictEqual(Option.isSome(location.scriptId), yield* fullySupports("console.scriptIds"))
              assert.deepStrictEqual(
                message.frame,
                (yield* supports("console.frame")) ? Option.some((yield* page.frames).id) : Option.none()
              )
              yield* page.getByText("Work").click()
              const worker = yield* fromWorker
              // Firefox attributes a dedicated worker's console to its page (its `console` capability)
              assert.strictEqual(worker.origin._tag, name === "Firefox" ? "Page" : "Worker")
              assert.deepInclude(worker.stackTrace[0], {
                url: Option.some(Url.Url.make(`${origin}/worker.js`)),
                line: 1
              })
              assert.isTrue(Option.isNone(worker.frame), "a worker is no frame, even when its origin names its page")
              const history = yield* ConsoleMessage.history(page.context)
              const encoded = Schema.encodeUnknownSync(Subscription.History(ConsoleMessage.ConsoleMessage))(history)
              assert.deepStrictEqual(
                (encoded as { entries: ReadonlyArray<{ text: string }> }).entries.map((each) => each.text),
                ["bad thing", "from the worker"]
              )
            }))
          }),
        timeout
      )

      it.effect(
        "gives an evaluated script's frames no URL, and their script ids where the backend has them",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => "<p>evaluated</p>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const logged = yield* ConsoleMessage.next(page, { text: "evaluated" })
              // oxlint-disable-next-line eslint/no-eval -- tests console stack trace from in-page eval
              yield* page.evaluateInMainWorld(() => globalThis.eval("console.log('evaluated')"))
              const message = yield* logged
              const top = message.stackTrace[0]
              assert.isDefined(top)
              assert.isTrue(Option.isNone(top.url), "an evaluated script has no URL")
              assert.isTrue(Option.isNone(message.location), "nor a location")
              assert.strictEqual(Option.isSome(top.scriptId), yield* fullySupports("console.scriptIds"))
            }))
          }),
        timeout
      )

      it.effect("names the frame whose document wrote a message", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => "<p>parent</p>")
          const child = fixtureUrl(origin, `<script>console.log("from the frame")</script>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const logged = yield* ConsoleMessage.next(page, { text: "from the frame" })
            yield* page.evaluateInMainWorld((src: string) =>
              new Promise<void>((resolve) => {
                const iframe = document.createElement("iframe")
                iframe.onload = () => resolve()
                iframe.src = src
                document.body.append(iframe)
              }), child)
            const tree = yield* page.frames
            const iframe = tree.children[0]
            assert.isDefined(iframe)
            const message = yield* logged
            assert.deepStrictEqual(message.origin, { _tag: "Page", page: page.id })
            // A backend that cannot identify the writer may omit it, but must never name a different frame.
            if ((yield* fullySupports("console.frame")) || Option.isSome(message.frame)) {
              assert.deepStrictEqual(message.frame, Option.some(iframe.id))
            }
          }))
        }), timeout)

      if (name === "Chromium") {
        /** A document that causes a browser message, logs, and leaves a rejection unhandled, each naming it. */
        const reporting = (at: string, name: string, body = "") =>
          fixtureUrl(
            at,
            `<meta http-equiv="Content-Security-Policy" content="img-src 'none'"><body><script>
            new Image().src = "/blocked-${name}"
            console.log("say-${name}")
            Promise.reject(new Error("thrown-${name}"))
            onpageshow = (event) => { if (event.persisted) new Image().src = "/blocked-shown${name}" }
            </script>${body}`
          )
        const holding = (src: string) =>
          `<iframe src="${src.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe>`
        /** What the page's console and uncaught exceptions say of those documents, in no order. */
        const heard = Effect.fnUntraced(function*(page: Page.Page) {
          const messages = (yield* ConsoleMessage.history(page)).entries.map((entry) => entry.text)
          const thrown = (yield* UncaughtException.history(page)).entries.map((entry) => entry.message)
          return [...messages, ...thrown].flatMap((text) => text.match(/(blocked|say|thrown)-\w+/)?.[0] ?? []).sort()
        })
        /** Waits, once run, for a document's browser message and for its rejection, which Chromium reports last. */
        const arriving = Effect.fnUntraced(function*(page: Page.Page, name: string) {
          const blocked = yield* ConsoleMessage.next(page, { text: new RegExp("blocked-" + name) })
          const thrown = yield* UncaughtException.next(page, { message: "thrown-" + name })
          return Effect.andThen(blocked, thrown)
        })
        const each = (names: ReadonlyArray<string>) =>
          names.flatMap((name) => [`blocked-${name}`, `say-${name}`, `thrown-${name}`])

        it.effect("reports a cross-site iframe's browser message once across its documents and a sibling", () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            const first = yield* arriving(page, "first")
            yield* page.goto(fixtureUrl(origin, holding(reporting(crossSite, "first"))), { waitUntil: "load" })
            yield* first
            for (const name of ["second", "third"]) {
              const logged = yield* arriving(page, name)
              yield* page.evaluateInMainWorld((src: string) => {
                document.querySelector("iframe")!.src = src
              }, reporting(crossSite, name))
              yield* logged
            }
            const logged = yield* arriving(page, "sibling")
            yield* page.evaluateInMainWorld((src: string) => {
              document.body.append(Object.assign(document.createElement("iframe"), { src }))
            }, reporting(crossSite, "sibling"))
            yield* logged
            assert.deepStrictEqual(yield* heard(page), each(["first", "second", "sibling", "third"]).sort())
          }))

        it.effect("reports what restored documents and their iframes said once across back() and forward()", () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            // The inner iframe is of the page's own site, so its session is told what the page's is
            const nested = fixtureUrl(crossSite, holding(reporting(origin, "inner")))
            const names = ["inner", "main", "next"]
            const shown: Array<string> = []
            const restored = Effect.fnUntraced(function*(
              traverse: typeof page.back,
              documents: ReadonlyArray<string>
            ) {
              // A browser message of the restored document's own comes after those Chromium sends again
              const waits = yield* Effect.forEach(
                documents,
                (name) => ConsoleMessage.next(page, { text: new RegExp("blocked-shown" + name) })
              )
              assert.strictEqual(Option.getOrThrow(yield* traverse())._tag, "Restored")
              yield* Effect.all(waits)
              shown.push(...documents.map((name) => `blocked-shown${name}`))
              assert.deepStrictEqual(yield* heard(page), [...each(names), ...shown].sort())
            })
            const loaded = yield* Effect.forEach(["inner", "main"], (name) => arriving(page, name))
            yield* page.goto(reporting(origin, "main", holding(nested)), { waitUntil: "load" })
            yield* Effect.all(loaded)
            const next = yield* arriving(page, "next")
            yield* page.goto(reporting(origin, "next"), { waitUntil: "load" })
            yield* next
            yield* restored(page.back, ["inner", "main"])
            yield* restored(page.forward, ["next"])
          }).pipe(Effect.scoped))

        it.effect("reports a changed object and a removed iframe's exception once across a restore", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            const child = fixtureUrl(origin, `<script>throw Error("thrown-child")</script>`)
            const src = fixtureUrl(
              origin,
              `<body><script>
                const value = {}
                console.log("say-object", value)
                onpagehide = () => Object.setPrototypeOf(value, class Changed {}.prototype)
                onpageshow = (event) => { if (event.persisted) console.log("say-restored") }
              </script>${holding(child)}`
            )
            const thrown = yield* UncaughtException.next(page, { message: "thrown-child" })
            yield* page.goto(src, { waitUntil: "load" })
            yield* thrown
            yield* page.evaluateInMainWorld(() => document.querySelector("iframe")!.remove())
            assert.deepStrictEqual(yield* heard(page), ["say-object", "thrown-child"])
            yield* page.goto(fixtureUrl(origin, "away"), { waitUntil: "load" })
            const shown = yield* ConsoleMessage.next(page, { text: "say-restored" })
            assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
            yield* shown
            assert.deepStrictEqual(yield* heard(page), ["say-object", "say-restored", "thrown-child"])
          }).pipe(Effect.scoped))

        it.effect("reports a cross-site iframe's browser warning first sent in a later replay", () =>
          Effect.gen(function*() {
            const { origin, crossSite } = yield* site
            const page = yield* SharedContext.newPage
            const first = fixtureUrl(
              crossSite,
              `<meta http-equiv="Content-Security-Policy" content="script-src 'nonce-YWJj'">
              <script nonce="YWJj">
                onpagehide = () => document.head.append(Object.assign(document.createElement("script"), { text: "void 1" }))
              </script>`
            )
            yield* page.goto(fixtureUrl(origin, `<iframe src="${first}"></iframe>`), { waitUntil: "load" })
            // Chromium first sends the pagehide warning as the third document loads, with a timestamp
            // earlier than the second document's blocked image.
            for (const name of ["second", "third"]) {
              const logged = yield* ConsoleMessage.next(page, { text: new RegExp("blocked-" + name) })
              yield* page.evaluateInMainWorld(
                (src: string) => {
                  document.querySelector("iframe")!.src = src
                },
                fixtureUrl(
                  crossSite,
                  `<meta http-equiv="Content-Security-Policy" content="img-src 'none'">
                <script>new Image().src = "/blocked-${name}"</script>`
                )
              )
              yield* logged
            }
            const history = yield* ConsoleMessage.history(page)
            assert.lengthOf(history.entries.filter((entry) => entry.text.includes("Executing inline script")), 1)
          }))

        for (const routed of [true, false]) {
          it.effect(
            `reports a cross-site frame's console messages once across restores, ${
              routed ? "with" : "without"
            } a route`,
            () =>
              Effect.gen(function*() {
                const { origin, crossSite } = yield* site
                const page = yield* SharedContext.newPage
                // With a route, the page has something to keep for its cached iframe
                if (routed) yield* page.route("**/unused", () => Route.continue)
                const texts = ConsoleMessage.history(page).pipe(
                  Effect.map((history) => history.entries.map((each) => each.text))
                )
                const frame = fixtureUrl(
                  crossSite,
                  `<body><script>console.log("early"); let round = 0
                  onpagehide = () => console.log("hidden" + ++round)
                  onpageshow = (event) => {
                    if (!event.persisted) return
                    console.log("shown" + round)
                    parent.postMessage("shown", "*")
                  }</script>`
                )
                yield* page.goto(
                  fixtureUrl(
                    origin,
                    `<script>onmessage = (event) => document.body.append(event.data)</script><iframe src="${frame}"></iframe>`
                  ),
                  { waitUntil: "load" }
                )
                const expected = ["early"]
                for (const round of [1, 2]) {
                  yield* page.goto(`${origin}/empty.html`)
                  assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                  yield* Expect.toSatisfy(
                    page.locator("body"),
                    (body, text: string) => body.textContent === text,
                    "shown".repeat(round)
                  )
                  expected.push(`hidden${round}`, `shown${round}`)
                  assert.deepStrictEqual(yield* texts, expected)
                }
              })
          )
        }
      }

      it.effect(
        "keeps ready console subscriptions across document replacement and releases their scope",
        () =>
          Effect.gen(function*() {
            const { url, origin } = yield* fixture(() => `<p>Old document</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const closed = yield* Effect.scoped(Effect.gen(function*() {
                const pending = yield* ConsoleMessage.next(page, { text: "never" }).pipe(
                  Deadline.within("100 millis")
                )
                const expired = yield* pending.pipe(Effect.flip)
                assert(Deadline.isTimeout(expired), String(expired))
                const owned = yield* ConsoleMessage.next(page, { text: "never either" })
                const interrupted = yield* owned.pipe(Effect.forkChild)
                yield* Fiber.interrupt(interrupted)
                return owned
              }))
              yield* Effect.scoped(Effect.gen(function*() {
                const waits = yield* Effect.forEach(
                  Array.from({ length: 20 }),
                  () => ConsoleMessage.next(page, { text: "new document ready" })
                )
                yield* page.goto(fixtureUrl(origin, `<script>console.log("new document ready")</script>`))
                const messages = yield* Effect.all(waits)
                assert.deepStrictEqual(
                  messages.map((message) => message.text),
                  Array.from({ length: 20 }, () => "new document ready")
                )
              }))
              const fresh = yield* ConsoleMessage.next(page, { text: "after release" })
              yield* page.evaluateInMainWorld(() => console.log("after release"))
              assert.strictEqual((yield* fresh).text, "after release")
              const closedResult = yield* Effect.exit(closed).pipe(Effect.timeoutOption("1 second"))
              assert(Option.isSome(closedResult), "closing the subscription scope must complete its returned wait")
              const closedExit = closedResult.value
              assert(Exit.isFailure(closedExit) && closedExit.cause.reasons.some(Cause.isInterruptReason))
            }))
          }),
        timeout
      )

      it.effect("formats a console call's text from its arguments", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            button(
              "Log",
              `console.log("%s has %d items at %f", "cart", 3.7, 1.25); console.log("%cstyled", "color: red")`
            )
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const formatted = yield* ConsoleMessage.next(page, { text: /cart/ })
            const styled = yield* ConsoleMessage.next(page, { text: /styled/ })
            yield* page.getByText("Log").click()
            // The Console Standard's formatter: the library applies it for CDP and WebKit; Firefox applies its own,
            // which writes %f as printf does (QUIRKS.md, Q33)
            assert.strictEqual(
              (yield* formatted).text,
              `cart has 3 items at ${name === "Firefox" ? "1.250000" : "1.25"}`
            )
            assert.strictEqual((yield* styled).text, "styled")
          }))
        }), timeout)

      it.effect(
        "reports a console message logged immediately when a popup opens",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const logged = yield* ConsoleMessage.next(page.context, { level: "log" }).pipe(Deadline.within("5 seconds"))
            const opened = yield* page.context.pages
              .waitFor((pages) => pages.some((other) => other.id !== page.id))
              .pipe(
                Effect.map((pages) => pages.find((other) => other.id !== page.id)!),
                Effect.forkScoped
              )
            yield* page.evaluateInMainWorld(() => {
              window.open("javascript:console.log(\"from popup\")")
            }).pipe(Page.withUserGesture)
            const popup = yield* Fiber.join(opened)
            yield* Effect.addFinalizer(() => popup.close().pipe(Effect.ignore))
            const message = yield* logged
            assert.strictEqual(message.text, "from popup")
            assert.deepStrictEqual(message.origin, { _tag: "Page", page: popup.id })
          })),
        timeout
      )

      // Whether the browser sends an uncaught exception's thrown value, which tells an Error from a string: partly
      // means for a script of the page's own origin, not one from another origin served without CORS, nor a timer an
      // evaluation started
      const thrownValueSent = (withheld: boolean) =>
        Effect.map(
          status("exceptions.thrownValue"),
          (found) => found === "supported" || (found === "partial" && !withheld)
        )
      // Firefox reports a thrown string on the wire as `uncaught exception: <value>`
      const thrownStringHeader = (value: string) => name === "Firefox" ? `uncaught exception: ${value}` : value

      it.effect(
        "reports uncaught exceptions by message, with their kind where the backend knows it",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              `<script>function fail() { throw new TypeError("thrown here") }</script>` +
              button("Throw", "setTimeout(fail)") +
              button("Reject", "Promise.reject(new Error('rejected here'))") +
              button("Raw", "setTimeout(() => { throw 'a string' })")
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const thrown = yield* UncaughtException.next(page, { message: "thrown here" })
              const rejected = yield* UncaughtException.next(page, { message: /rejected/ })
              const raw = yield* UncaughtException.next(page, { message: "a string" })
              yield* page.getByText("Throw").click()
              yield* page.getByText("Reject").click()
              yield* page.getByText("Raw").click()
              const error = yield* thrown
              assert.strictEqual(error.name, "TypeError")
              // Where it was thrown: in fail(), on the page's one line
              assert.deepInclude(error.stackTrace[0], { functionName: "fail", line: 1 })
              assert.deepInclude(Option.getOrThrow(error.location), { url: yield* page.url, line: 1 })
              assert.strictEqual(error.kind, name === "Firefox" ? "unknown" : "thrown")
              const rejection = yield* rejected
              assert.strictEqual(rejection.kind, name === "Firefox" ? "unknown" : "unhandledRejection")
              const value = yield* raw
              assert.deepStrictEqual([value.name, value.message], ["Error", "a string"])
              const history = yield* UncaughtException.history(page)
              Schema.encodeUnknownSync(Subscription.History(UncaughtException.UncaughtException))(history)
              assert.strictEqual(history.entries.length, 3)
              // A thrown string has no `stack` property in the page, so none is reported where the browser sends the
              // thrown value; where it doesn't, the stack is written from the frames under the value's text
              if (yield* thrownValueSent(false)) {
                assert.isTrue(
                  Option.isNone(value.stack),
                  `a thrown string has no stack: ${Option.getOrUndefined(value.stack)}`
                )
              } else {
                const stack = Option.getOrThrow(value.stack)
                assert.strictEqual(stack.split("\n    at ")[0], thrownStringHeader("a string"))
                assert.include(stack, "\n    at ")
              }
            }))
          }),
        timeout
      )

      it.effect("names an uncaught exception by the thrown error's own name and message", () =>
        Effect.gen(function*() {
          // Each throw, with the name and message the error itself reads in the page; a thrown value that isn't an
          // Error reads as an Error whose message is the value
          const throws: ReadonlyArray<readonly [string, string, string]> = [
            [`const e = new Error("x"); e.name = "AbortError"; throw e`, "AbortError", "x"],
            [`throw new TypeError()`, ...emptyErrorMessageReads[name]],
            [`throw new DOMException("bad", "AbortError")`, "AbortError", "bad"],
            [`const e = new Error("unnamed"); e.name = ""; throw e`, ...emptyErrorNameReads[name]],
            [`const e = new Error("hyphenated"); e.name = "my-name"; throw e`, "my-name", "hyphenated"],
            [`throw new Error("line1\\nline2")`, "Error", "line1\nline2"],
            [
              `class ValidationError extends Error {}; throw new ValidationError("v")`,
              inheritedErrorNameReads[name],
              "v"
            ],
            [`throw undefined`, "Error", "undefined"]
          ]
          // Thrown from the page's own script: Chromium sends no exception object for one thrown from evaluated code
          const { url } = yield* fixture(() =>
            `<script>globalThis.throws = [${throws.map(([source]) => `() => { ${source} }`).join(", ")}]</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const reported: Array<readonly [string, string, string]> = []
            for (const [index, [source]] of throws.entries()) {
              const thrown = yield* UncaughtException.next(page)
              yield* page.evaluateInMainWorld((index: number) => {
                setTimeout((globalThis as unknown as { throws: Array<() => void> }).throws[index]!)
              }, index)
              const error = yield* thrown
              reported.push([source, error.name, error.message])
            }
            assert.deepStrictEqual(reported, throws)
          }))
        }), timeout)

      it.effect(
        "reads an uncaught exception across custom stacks, plain objects and message shapes",
        () =>
          Effect.gen(function*() {
            // Each throw runs on one page; "custom stack formatter" stays last so Error.prepareStackTrace remains
            // active while V8 formats its uncaught stack and affects no other case.
            const cases: ReadonlyArray<readonly [string, string, string, string | undefined]> = [
              [
                "long inherited name",
                `class LongError extends Error {}; LongError.prototype.name = "N".repeat(500); throw new LongError("x")`,
                "N".repeat(500),
                "x"
              ],
              ["reassigned stack", `const e = new Error("x"); e.stack = "Custom: trace"; throw e`, "Error", "x"],
              // Chromium's preview has neither inherited property. V8 appends the frame-like line a second time.
              ...(name === "Chromium" ?
                [
                  [
                    "inherited message and stack",
                    `class E extends Error {}
                     E.prototype.message = "first\\n    at foo"
                     E.prototype.stack = E.prototype.message
                     const e = new E()
                     delete e.stack
                     throw e`,
                    "E",
                    "first\n    at foo"
                  ] as const
                ] :
                []),
              [
                "cached stack and own rename",
                `const e = new Error("x"); void e.stack; e.name = "Renamed"; throw e`,
                "Renamed",
                "x"
              ],
              [
                "cached stack and inherited rename",
                `class CachedError extends Error {}; const e = new CachedError("x"); void e.stack; CachedError.prototype.name = "Renamed"; throw e`,
                "Renamed",
                "x"
              ],
              ["plain object", `throw {code: 1}`, "Error", undefined],
              ["colon in message", `throw new Error("first: second")`, "Error", "first: second"],
              [
                "frame-like message line",
                `throw new Error("first\\n    at message\\nlast")`,
                "Error",
                "first\n    at message\nlast"
              ],
              [
                "custom stack formatter",
                `Error.prepareStackTrace = () => "Custom: trace"; throw new Error("x")`,
                "Error",
                "x"
              ]
            ]
            const { url } = yield* fixture(() =>
              `<script>globalThis.throws = [${cases.map(([, source]) => `() => { ${source} }`).join(", ")}]</script>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              for (const [index, [label, , expectedName, expectedMessage]] of cases.entries()) {
                const thrown = yield* UncaughtException.next(page)
                yield* page.evaluateInMainWorld((index: number) => {
                  setTimeout((globalThis as unknown as { throws: Array<() => void> }).throws[index]!)
                }, index)
                const error = yield* thrown
                assert.strictEqual(error.name, expectedName, label)
                if (expectedMessage !== undefined) assert.strictEqual(error.message, expectedMessage, label)
              }
            }))
          }),
        timeout
      )

      it.effect("delivers an uncaught exception before a later alert is dismissed", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            `<script>throw new Error("before-alert")</script>` +
            `<script>console.log("after-error"); alert("hold-error-read")</script>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const thrown = yield* UncaughtException.next(page).pipe(Deadline.within("2 seconds"))
            const logged = yield* ConsoleMessage.next(page, { text: "after-error" }).pipe(Deadline.within("2 seconds"))
            const release = yield* Deferred.make<void>()
            yield* Dialog.handle(
              page,
              (dialog) => Deferred.await(release).pipe(Effect.andThen(Dialog.dismissAll(dialog)))
            )
            const opened = yield* Dialog.next(page)
            const navigation = yield* page.goto(url).pipe(Effect.forkScoped)
            const results = yield* opened.pipe(
              Effect.andThen(Effect.all([
                thrown.pipe(Effect.exit),
                logged.pipe(Effect.exit)
              ], { concurrency: "unbounded" })),
              Effect.ensuring(
                Deferred.succeed(release, undefined).pipe(
                  Effect.andThen(
                    page.status.waitFor((status) => status._tag === "Open" && Option.isNone(status.prompt)).pipe(
                      Deadline.within("2 seconds"),
                      Effect.ignore
                    )
                  ),
                  Effect.andThen(Fiber.await(navigation).pipe(Effect.timeout("2 seconds"), Effect.ignore))
                )
              )
            )
            assert.deepStrictEqual(
              results.map((result) => result._tag === "Success"),
              [true, true],
              "exception and console must arrive while the alert is open"
            )
          }))
        }), timeout)

      it.effect(
        "reports a multiline thrown function as a non-Error where the browser sends its value",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => "<script>throw function example() {\n  return 1\n}</script>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const thrown = yield* UncaughtException.next(page)
              yield* page.goto(url)
              const error = yield* thrown
              assert.isNotEmpty(error.stackTrace)
              if (yield* thrownValueSent(false)) {
                assert.isTrue(Option.isNone(error.stack), Option.getOrUndefined(error.stack))
              } else {
                assert.include(Option.getOrThrow(error.stack), "\n    at ")
              }
            }))
          }),
        timeout
      )

      for (const world of ["isolated", "main"] as const) {
        it.effect(
          `reports the uncaught stack of a string thrown by a timer set in an evaluation in the ${world} world`,
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() => "<p>timer</p>")
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(url)
                const thrown = yield* UncaughtException.next(page)
                const run = () => {
                  setTimeout(() => {
                    throw "timer string"
                  })
                }
                const evaluate = world === "main" ? page.evaluateInMainWorld(run) : page.evaluate(run)
                if (world === "isolated" && !(yield* supports("isolatedWorlds"))) {
                  const error = yield* Effect.flip(evaluate)
                  assert.isTrue("reason" in error && error.reason._tag === "Unsupported")
                  return
                }
                yield* evaluate
                const error = yield* thrown
                assert.isNotEmpty(error.stackTrace, "the browser reports the timer's throw frames")
                if (yield* thrownValueSent(true)) {
                  assert.isTrue(Option.isNone(error.stack), "a thrown string has no stack where its value is sent")
                } else {
                  const stack = Option.getOrThrow(error.stack)
                  assert.strictEqual(stack.split("\n    at ")[0], thrownStringHeader("timer string"))
                  assert.include(stack, "\n    at ")
                }
              }))
            }),
          timeout
        )
      }

      // A script that throws through named functions from its top level, written as V8 writes a stack: `at fn (url:l:c)`
      // for a named frame and `at url:l:c` for the top level's. Each frame's place is the browser's own: JavaScriptCore
      // places a call after its callee, as `(` of `b()`, and a `new` past its closing parenthesis, where V8 places the
      // callee and `new`
      const chained = ["a()", "function a() {", "  b()", "}", "function b() {", `  throw new Error("chained")`, "}"]
        .join("\n")
      const chainedStack = (script: string) => {
        const [thrown, called, top] = name === "WebKit" ? [29, 4, 2] : [9, 3, 1]
        return [
          "Error: chained",
          `    at b (${script}:6:${thrown})`,
          `    at a (${script}:3:${called})`,
          `    at ${script}:1:${top}`
        ].join("\n")
      }

      it.effect(
        "writes an uncaught exception's stack in one format, with the top level's frame unnamed",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const script = `${served.origin}/script?js=${encodeURIComponent(chained)}`
            const url = fixtureUrl(served.origin, `<script src="${script}"></script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const thrown = yield* UncaughtException.next(page, { message: "chained" })
              yield* page.goto(url)
              const error = yield* thrown
              assert.strictEqual(Option.getOrUndefined(error.stack), chainedStack(script))
              // The top level's frame has no name on every backend, though JavaScriptCore calls it `global code`
              assert.deepStrictEqual(error.stackTrace.map((frame) => frame.functionName), ["b", "a", ""])
            }))
          }),
        timeout
      )

      it.effect(
        "writes the stack of an exception a script from another origin throws, from its frames",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            // Another origin's script, with no CORS: Chromium sends its exception with frames but no exception object
            const script = `${served.crossSite}/script?js=${encodeURIComponent(chained)}`
            const url = fixtureUrl(served.origin, `<script src="${script}"></script>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const thrown = yield* UncaughtException.next(page, { message: "chained" })
              yield* page.goto(url)
              const error = yield* thrown
              assert.isNotEmpty(error.stackTrace, "the exception has frames")
              assert.strictEqual(Option.getOrUndefined(error.stack), chainedStack(script))
            }))
          }),
        timeout
      )

      it.effect(
        "keeps a relative sourceURL name in an uncaught exception's stack",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const evalCode = [
              "a()",
              "function a() {",
              `  throw new Error("named eval")`,
              "}",
              "//# sourceURL=myscript.js"
            ].join("\n")
            const scriptCode = [
              "a()",
              "function a() {",
              `  throw new Error("named script")`,
              "}",
              "//# sourceURL=myscript.js"
            ].join("\n")
            const crossScript = `${served.crossSite}/script?js=${encodeURIComponent(scriptCode)}`
            const url = fixtureUrl(served.origin, "<p>sourceURL</p>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              // Timer started from page.evaluateInMainWorld hits Chromium's no-object fallback path, Firefox's
              // v8Stack path, and stock WebKit's native `eval` frame handling.
              const thrownEval = yield* UncaughtException.next(page, { message: "named eval" })
              yield* page.evaluateInMainWorld((code: string) => {
                setTimeout(() => {
                  // oxlint-disable-next-line eslint/no-eval -- evaluates page-side sourceURL trigger
                  globalThis.eval(code)
                })
              }, evalCode)
              const fromEval = yield* thrownEval
              assert.strictEqual(fromEval.stackTrace[0]?.functionName, "a")
              assert.isTrue(Option.isNone(fromEval.stackTrace[0]!.url))
              assert.isTrue(Option.isNone(fromEval.stackTrace[1]!.url))
              const evalStack = Option.getOrThrow(fromEval.stack)
              if (name === "WebKit") {
                // Stock WebKit ignores `//# sourceURL=` comments and emits `[native code]` at 0:0 for `eval`
                assert.isTrue(
                  evalStack.startsWith(
                    "Error: named eval\n    at a (<anonymous>:3:18)\n    at <anonymous>:1:2\n    at eval\n"
                  ),
                  `unexpected WebKit eval stack:\n${evalStack}`
                )
              } else {
                const topEvalFrame = name === "Chromium" ? "    at eval (myscript.js:1:1)" : "    at myscript.js:1:1"
                assert.isTrue(
                  evalStack.startsWith(`Error: named eval\n    at a (myscript.js:3:9)\n${topEvalFrame}\n`),
                  `unexpected ${name} eval stack:\n${evalStack}`
                )
              }

              // Cross-origin script with a relative sourceURL also hits Chromium's no-object fallback path and leaves
              // the script's top-level frame unnamed (`at myscript.js:1:1`) on both Chromium and Firefox.
              const thrownScript = yield* UncaughtException.next(page, { message: "named script" })
              yield* page.evaluateInMainWorld((src: string) => {
                const tag = document.createElement("script")
                tag.src = src
                document.body.appendChild(tag)
              }, crossScript)
              const fromScript = yield* thrownScript
              assert.deepStrictEqual(fromScript.stackTrace.map((frame) => frame.functionName), ["a", ""])
              if (name === "WebKit") {
                assert.strictEqual(
                  Option.getOrUndefined(fromScript.stack),
                  `Error: named script\n    at a (${crossScript}:3:34)\n    at ${crossScript}:1:2`
                )
              } else {
                assert.isTrue(Option.isNone(fromScript.stackTrace[0]!.url))
                assert.isTrue(Option.isNone(fromScript.stackTrace[1]!.url))
                assert.strictEqual(
                  Option.getOrUndefined(fromScript.stack),
                  "Error: named script\n    at a (myscript.js:3:9)\n    at myscript.js:1:1"
                )
              }
            }))
          }),
        timeout
      )

      for (const crossOrigin of [false, true]) {
        for (
          const sample of [
            { title: "an empty Error", code: "throw new Error()", header: "Error" },
            {
              title: "an Error with a non-word name",
              code: "const error = new Error(\"renamed\"); error.name = \"my-name\"; throw error",
              header: "my-name: renamed"
            },
            {
              title: "an Error with a multiline message",
              code: "throw new Error(\"first\\nsecond\")",
              header: "Error: first\nsecond"
            },
            {
              title: "an Error named uncaught exception",
              code: "const error = new Error(\"named\"); error.name = \"uncaught exception\"; throw error",
              header: "uncaught exception: named"
            },
            {
              title: "a string containing a colon",
              code: "throw \"a: b\"",
              header: thrownStringHeader("a: b"),
              string: true
            }
          ]
        ) {
          it.effect(
            `reports the uncaught stack for ${sample.title} from ${crossOrigin ? "another" : "the same"} origin`,
            () =>
              Effect.gen(function*() {
                const served = yield* site
                const script = `${crossOrigin ? served.crossSite : served.origin}/script?js=${
                  encodeURIComponent(sample.code)
                }`
                const url = fixtureUrl(served.origin, `<script src="${script}"></script>`)
                yield* Effect.scoped(Effect.gen(function*() {
                  const page = yield* SharedContext.newPage
                  const thrown = yield* UncaughtException.next(page)
                  yield* page.goto(url)
                  const error = yield* thrown
                  assert.isNotEmpty(error.stackTrace, "the browser reports the throw's frames")
                  if ("string" in sample && (yield* thrownValueSent(crossOrigin))) {
                    assert.isTrue(Option.isNone(error.stack), "a thrown string has no stack")
                  } else {
                    // An Error, or a string where the browser doesn't send the thrown value, so that nothing tells
                    // them apart: the stack is written from the frames, under the text the browser reports
                    assert.isTrue(
                      Option.isSome(error.stack),
                      "an Error has a stack even without a usual name or message"
                    )
                    const stack = Option.getOrThrow(error.stack)
                    assert.strictEqual(stack.split("\n    at ")[0], sample.header)
                    assert.include(stack, `    at ${script}:1:`)
                  }
                }))
              }),
            timeout
          )
        }
      }

      it.effect("locates a syntax error at its script's line", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => "<p>broken</p>\n<script>\nlet = ;\n</script>")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const failed = yield* UncaughtException.next(page)
            yield* page.goto(url)
            const error = yield* failed
            assert.strictEqual(error.name, "SyntaxError")
            // Chromium sends it with no stack, and stock WebKit with one frame where it failed
            assert.isAtMost(error.stackTrace.length, 1)
            if (yield* fullySupports("exceptions.location")) {
              assert.deepInclude(Option.getOrThrow(error.location), { url: yield* page.url, line: 3 })
            } else assert.isTrue(Option.isNone(error.location), "Firefox names no script for a syntax error")
          }))
        }), timeout)

      it.effect(
        "clears a page's console and exception history, leaving its context's, later events and a stream",
        () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() => "<p>clearing</p>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const messages = yield* ConsoleMessage.stream(page, { text: /^clearing / })
              const collected = yield* messages.pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
              const thrown = yield* UncaughtException.next(page, { message: "clearing before" })
              yield* page.evaluateInMainWorld(() =>
                // oxlint-disable-next-line eslint/no-eval -- evaluates page-side console and exception trigger
                globalThis.eval(
                  `console.log("clearing before"); setTimeout(() => { throw new Error("clearing before") })`
                )
              )
              yield* thrown
              yield* ConsoleMessage.clearHistory(page)
              yield* UncaughtException.clearHistory(page)
              const cleared = yield* ConsoleMessage.history(page)
              assert.deepStrictEqual([cleared.entries.length, cleared.dropped], [0, 0])
              const clearedErrors = yield* UncaughtException.history(page)
              assert.deepStrictEqual([clearedErrors.entries.length, clearedErrors.dropped], [0, 0])
              // The context keeps its own log
              const kept = yield* ConsoleMessage.history(page.context, { text: "clearing before" })
              assert.strictEqual(kept.entries.length, 1)
              const keptErrors = yield* UncaughtException.history(page.context, { message: "clearing before" })
              assert.strictEqual(keptErrors.entries.length, 1)
              // oxlint-disable-next-line eslint/no-eval -- evaluates page-side console log after clearing
              yield* page.evaluateInMainWorld(() => globalThis.eval(`console.log("clearing after")`))
              const after = yield* ConsoleMessage.history(page)
              assert.deepStrictEqual(after.entries.map((message) => message.text), ["clearing after"])
              const streamed = yield* Fiber.join(collected)
              assert.deepStrictEqual(Array.from(streamed, (message) => message.text), [
                "clearing before",
                "clearing after"
              ])
            }))
          }),
        timeout
      )

      it.effect(
        "reads only what the current document logged and threw, on a page and on its context",
        () =>
          Effect.gen(function*() {
            const logs = (label: string) =>
              `<p>${label}</p><script>console.log("since ${label}"); setTimeout(() => { throw new Error("since ${label}") })</script>`
            const first = yield* fixture(() => logs("first"))
            const second = yield* fixture(() => logs("second"))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              for (const [{ url }, label] of [[first, "first"], [second, "second"]] as const) {
                const logged = yield* ConsoleMessage.next(page, { text: `since ${label}` })
                const thrown = yield* UncaughtException.next(page, { message: `since ${label}` })
                yield* page.goto(url)
                yield* logged
                yield* thrown
              }
              const since = { sinceNavigation: true }
              for (const target of [page, page.context]) {
                const all = yield* ConsoleMessage.history(target, { text: /^since / })
                assert.deepStrictEqual(all.entries.map((message) => message.text), ["since first", "since second"])
                const messages = yield* ConsoleMessage.history(target, { text: /^since / }, since)
                assert.deepStrictEqual(messages.entries.map((message) => message.text), ["since second"])
                assert.strictEqual(messages.dropped, 0)
                const errors = yield* UncaughtException.history(target, { message: /^since / }, since)
                assert.deepStrictEqual(errors.entries.map((error) => error.message), ["since second"])
                assert.strictEqual(errors.dropped, 0)
              }
            }))
          }),
        timeout
      )

      it.effect("keeps what a document logged across its same-document navigations", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => `<p>same document</p><script>console.log("same before")</script>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const logged = yield* ConsoleMessage.next(page, { text: "same before" })
            yield* page.goto(url)
            yield* logged
            yield* page.evaluateInMainWorld(() =>
              // oxlint-disable-next-line eslint/no-eval -- evaluates page-side navigation and console log
              globalThis.eval(
                `history.pushState(null, "", "#moved"); location.hash = "again"; console.log("same after")`
              )
            )
            const messages = yield* ConsoleMessage.history(page, { text: /^same / }, { sinceNavigation: true })
            assert.deepStrictEqual(messages.entries.map((message) => message.text), ["same before", "same after"])
          }))
        }), timeout)

      it.effect(
        "forgets context drops from earlier documents of multiple pages",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => "<p>quiet document</p>")
            const context = yield* Browser.newContext({ eventLog: 1 })
            const first = yield* context.newPage
            const second = yield* context.newPage
            for (const page of [first, second, second]) {
              const thrown = yield* UncaughtException.next(page, { message: "old document" })
              yield* page.evaluateInMainWorld(() => {
                console.log("old document")
                setTimeout(() => {
                  throw new Error("old document")
                })
              })
              yield* thrown
            }
            assert.strictEqual((yield* ConsoleMessage.history(context)).dropped, 2)
            assert.strictEqual((yield* UncaughtException.history(context)).dropped, 2)
            yield* first.goto(url)
            yield* second.goto(url)
            const messages = yield* ConsoleMessage.history(context, undefined, { sinceNavigation: true })
            const errors = yield* UncaughtException.history(context, undefined, { sinceNavigation: true })
            assert.deepStrictEqual([messages.entries, errors.entries], [[], []])
            assert.deepStrictEqual([messages.dropped, errors.dropped], [0, 0])
          })),
        timeout
      )

      it.effect(
        "cuts console history on reload and cross-document back and forward",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const first = yield* fixture(() => "<p>first document</p>")
            const second = yield* fixture(() => "<p>second document</p>")
            const page = yield* SharedContext.newPage
            yield* page.goto(first.url)
            const check = Effect.fnUntraced(function*(label: string, navigate: Effect.Effect<unknown, unknown>) {
              yield* page.evaluateInMainWorld((text) => console.log(text), label)
              yield* navigate
              const history = yield* ConsoleMessage.history(page, { text: label }, { sinceNavigation: true })
              assert.deepStrictEqual(history.entries, [])
            })
            yield* check("before reload", page.reload())
            yield* page.goto(second.url)
            if (!(yield* supports("navigation.traverse"))) {
              assert.deepInclude(refusal(yield* Effect.exit(page.back())), {
                _tag: "Unsupported",
                capability: "navigation.traverse"
              })
              return
            }
            yield* check("before back", page.back())
            yield* check("before forward", page.forward())
          })),
        timeout
      )

      // ── PageNavigation ──

      it.effect("preserves the fragment in page.url after cross-document navigation", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          const requested = `${origin}/json?token=url-test#details`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(requested, { waitUntil: "load" })
            const href = yield* page.evaluateInMainWorld(() => location.href)
            assert.strictEqual(href, requested)
            assert.strictEqual(yield* page.url, href)
          }))
        }), timeout)

      it.effect(
        "reports a route-fulfilled redirect's target as the URL after goto, back and forward",
        () =>
          Effect.scoped(Effect.gen(function*() {
            // WebKit doesn't follow a redirect a route fulfills (QUIRKS.md, Q90)
            if (!(yield* fullySupports("interception.redirects"))) return
            const { url: other } = yield* fixture(() => "<title>other</title>")
            const requested = "https://theverge.com/"
            const target = "https://www.theverge.com/"
            const page = yield* Browser.newPage()
            yield* page.route(
              requested,
              () => Route.fulfill(HttpServerResponse.empty({ status: 301, headers: { location: target } }))
            )
            yield* page.route(target, () =>
              Route.fulfill(
                HttpServerResponse.text(`<title>target</title><link rel="icon" href="data:,">`, {
                  contentType: "text/html"
                })
              ))
            const check = Effect.fnUntraced(function*(step: string) {
              assert.deepStrictEqual(
                {
                  step,
                  url: yield* page.url,
                  href: yield* page.evaluateInMainWorld(() => location.href)
                },
                { step, url: target, href: target }
              )
            })
            yield* page.goto(other, { waitUntil: "load" })
            yield* page.goto(requested, { waitUntil: "load" })
            yield* check("goto")
            if (!(yield* supports("navigation.traverse"))) return
            yield* page.back({ waitUntil: "load" })
            yield* page.forward({ waitUntil: "load" })
            yield* check("forward")
            yield* page.goto(other, { waitUntil: "load" })
            yield* page.back({ waitUntil: "load" })
            yield* check("back")
          })),
        timeout
      )

      if (name === "Chromium") {
        it.effect(
          "reports back as restored when persisted pageshow starts another navigation",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin, url } = yield* fixture(() => `<script>addEventListener("pageshow", (event) => {
                if (event.persisted) location.href = "/empty.html?after";
              })</script>`)
              const after = `${origin}/empty.html?after`
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.goto(`${origin}/empty.html?away`)
              const next = yield* PageNavigation.next(page, { url: after })
              const back = yield* Effect.exit(page.back())
              yield* next

              const { entries } = yield* PageNavigation.history(page)
              assert.deepStrictEqual(entries.slice(-2).map(({ _tag, url }) => [_tag, url]), [
                ["Restored", url],
                ["Committed", after]
              ])
              const restored = Option.getOrThrow(yield* back)
              assert.strictEqual(restored._tag, "Restored")
              assert.strictEqual(restored.id, entries.at(-2)?.id)
            })),
          timeout
        )

        it.effect(
          "reports both restores when persisted pageshow traverses to an entry with the same URL",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* site
              const url = `${origin}/empty.html?same`
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                addEventListener("pageshow", (event) => {
                  if (event.persisted) history.go(2)
                })
              })
              yield* page.goto(`${origin}/empty.html?middle`, { waitUntil: "load" })
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                document.title = "second entry"
              })
              yield* page.back()

              let restores = 0
              const second = yield* PageNavigation.next(
                page,
                { url },
                (navigation) => Effect.sync(() => navigation._tag === "Restored" && ++restores === 2)
              )
              const first = Option.getOrThrow(yield* page.back())
              const next = yield* second
              const { entries } = yield* PageNavigation.history(page)
              assert.strictEqual(first._tag, "Restored")
              assert.strictEqual(next._tag, "Restored")
              assert.notStrictEqual(first.id, next.id)
              assert.deepStrictEqual(entries.slice(-2).map(({ id }) => id), [first.id, next.id])
              assert.strictEqual(yield* page.title, "second entry")
            })),
          timeout
        )
      }

      for (const direction of ["back", "forward"] as const) {
        it.effect(`traverses ${direction} through a pushState entry`, () =>
          Effect.gen(function*() {
            if (!(yield* supports("navigation.sameDocument")) || !(yield* supports("navigation.traverse"))) return
            const { origin } = yield* site
            const requested = fixtureUrl(origin, button("Next", "history.pushState({}, '', '/second')"))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(requested)
              const base = yield* page.url
              yield* page.getByRole("button", { name: "Next" }).click()
              yield* page.pipe(Expect.toHaveURL(`${origin}/second`))
              if (direction === "forward") {
                // Prepare forward history independently of the back operation under test.
                yield* page.evaluateInMainWorld(() => history.back())
                yield* page.pipe(Expect.toHaveURL(base))
              }
              const outcome = yield* page[direction]().pipe(Deadline.within("5 seconds"))
              assert(Option.isSome(outcome))
              assert.strictEqual(outcome.value._tag, "SameDocument")
              yield* page.pipe(Expect.toHaveURL(direction === "back" ? base : `${origin}/second`))
            }))
          }), timeout)
      }

      it.effect("traverses back, back and forward through two pushState entries", () =>
        Effect.gen(function*() {
          if (!(yield* supports("navigation.sameDocument")) || !(yield* supports("navigation.traverse"))) return
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(fixtureUrl(origin, "<p>history</p>"))
            const base = yield* page.url
            yield* page.evaluateInMainWorld(() => {
              history.pushState({}, "", "/first")
              history.pushState({}, "", "/second")
            })
            yield* page.pipe(Expect.toHaveURL(`${origin}/second`))
            for (
              const [direction, url] of [
                ["back", `${origin}/first`],
                ["back", base],
                ["forward", `${origin}/first`]
              ] as const
            ) {
              const outcome = yield* page[direction]().pipe(Deadline.within("5 seconds"))
              assert(Option.isSome(outcome))
              assert.strictEqual(outcome.value._tag, "SameDocument")
              yield* page.pipe(Expect.toHaveURL(url))
            }
          }))
        }), timeout)

      it.effect("preserves page.url through same-document fragment changes and removal", () =>
        Effect.gen(function*() {
          if (!(yield* supports("navigation.sameDocument"))) return
          const { origin } = yield* site
          const base = `${origin}/json?token=url-test`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(`${base}#initial`, { waitUntil: "load" })
            for (const requested of [`${base}#changed`, base]) {
              const next = yield* PageNavigation.next(page)
              if (requested === base) {
                yield* page.evaluateInMainWorld(() => history.pushState(null, "", location.pathname + location.search))
              } else {
                yield* page.evaluateInMainWorld(() => {
                  location.hash = "changed"
                })
              }
              assert.strictEqual((yield* next)._tag, "SameDocument")
              const href = yield* page.evaluateInMainWorld(() => location.href)
              assert.strictEqual(href, requested)
              assert.strictEqual(yield* page.url, href)
            }
          }))
        }), timeout)

      it.effect("runs call site 2: waits for the navigation a click causes", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => `<a href="/orders">Orders</a>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const orders = yield* PageNavigation.next(page, { url: `${origin}/orders` })
            yield* page.getByRole("link", { name: "Orders" }).click()
            const navigation = yield* orders
            assert(navigation._tag === "Committed", navigation._tag)
            assert.strictEqual(navigation.url, `${origin}/orders`)
            assert.strictEqual(Option.getOrThrow(navigation.response).status, 200)
          }))
        }), timeout)

      it.effect(
        "reports a same-document navigation with its URL, and encodes the history",
        () =>
          Effect.gen(function*() {
            // A backend that reports none says so (QUIRKS.md, Q200)
            if (!(yield* supports("navigation.sameDocument"))) return
            const { url } = yield* fixture(() => `<a href="#details">Details</a><p id="details">Details here</p>`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const fragment = yield* PageNavigation.next(page, { url: `${url}#details` })
              yield* page.getByRole("link", { name: "Details" }).click()
              const navigation = yield* fragment
              assert(navigation._tag === "SameDocument", navigation._tag)
              assert.strictEqual(navigation.via, "fragment")
              const history = yield* PageNavigation.history(page)
              assert.deepStrictEqual(history.entries.map((each) => each._tag), ["Committed", "SameDocument"])
              const encoded = Schema.encodeUnknownSync(Subscription.History(PageNavigation.PageNavigation))(history)
              assert.strictEqual(
                (encoded as { entries: ReadonlyArray<{ url: string }> }).entries[1]!.url,
                `${url}#details`
              )
            }))
          }),
        timeout
      )

      it.effect("fails a navigation's wait with the reason goto gives", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* navigationFailure
          const { url } = yield* fixture(() => `<a href="${origin}/nowhere">Broken</a>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const broken = yield* PageNavigation.next(page, { url: `${origin}/*` })
            yield* page.getByRole("link", { name: "Broken" }).click()
            const error = yield* broken.pipe(Effect.flip)
            assert(Page.isPageError(error), String(error))
            assert.strictEqual(error.reason._tag, "NavigationFailed")
            assert.strictEqual(error.operation, "PageNavigation.next")
          }))
        })), timeout)

      // ── Referer ──

      it.effect(
        "sends goto's referer with the document, whatever the page it leaves allows",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const referer = `${served.origin}/from?page=1`
            const page = yield* SharedContext.newPage
            yield* page.goto(`${served.origin}/no-referrer?html=leaving`, { waitUntil: "load" })
            const sent = yield* Effect.exit(page.goto(`${served.origin}/fixture?html=referred`, { referer }))
            if (!(yield* supports("navigation.referrer"))) {
              return assert.deepInclude(refusal(sent), { _tag: "Unsupported", capability: "navigation.referrer" })
            }
            assert(Exit.isSuccess(sent), String(sent))
            const request = served.served.find((each) => each.path === "/fixture?html=referred")
            assert.strictEqual(request?.headers.referer, referer)
            assert.strictEqual(yield* page.evaluateInMainWorld(() => document.referrer), referer)
          })),
        timeout
      )

      it.effect("applies goto's referrer policy to its referer", () =>
        Effect.scoped(Effect.gen(function*() {
          const served = yield* site
          const page = yield* SharedContext.newPage
          const sent = yield* Effect.exit(
            page.goto(`${served.origin}/fixture?html=unreferred`, {
              referer: `${served.crossSite}/from`,
              referrerPolicy: "no-referrer"
            })
          )
          if (!(yield* supports("navigation.referrerPolicy"))) {
            return assert.deepInclude(refusal(sent), { _tag: "Unsupported" })
          }
          assert(Exit.isSuccess(sent), String(sent))
          const request = served.served.find((each) => each.path === "/fixture?html=unreferred")
          assert.isDefined(request)
          assert.isUndefined(request.headers.referer)
          assert.strictEqual(yield* page.evaluateInMainWorld(() => document.referrer), "")
        })), timeout)

      it.effect(
        "refuses a referer that isn't an absolute URL, or that the page's extra headers set",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const target = `${served.origin}/fixture?html=never`
            const relative = refusal(yield* Effect.exit(page.goto(target, { referer: "/from" })))
            assert.deepInclude(relative, { _tag: "InvalidInput", input: "referer" })
            if (yield* supports("emulation.extraHTTPHeaders")) {
              yield* page.emulate({ extraHTTPHeaders: { REFERER: `${served.origin}/header` } })
              const owned = refusal(yield* Effect.exit(page.goto(target, { referer: `${served.origin}/option` })))
              assert.deepInclude(
                owned,
                (yield* supports("navigation.referrer"))
                  ? { _tag: "InvalidInput", input: "referer" }
                  : { _tag: "Unsupported", capability: "navigation.referrer" }
              )
            }
            assert.isFalse(served.served.some((each) => each.path === "/fixture?html=never"))
          })),
        timeout
      )

      it.effect(
        "refuses an unknown waitUntil before contacting the browser",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const invalidWaitUntil = "networkidle2" as unknown as PageNavigation.LoadState
            const target = `${served.origin}/fixture?html=invalid-wait-until`

            const gotoReason = refusal(yield* Effect.exit(page.goto(target, { waitUntil: invalidWaitUntil })))
            assert.deepInclude(gotoReason, { _tag: "InvalidInput", input: "waitUntil" })
            assert.include(gotoReason.message, "waitUntil")
            assert.isFalse(served.served.some((each) => each.path === "/fixture?html=invalid-wait-until"))

            yield* page.goto(fixtureUrl(served.origin, "<iframe src=\"/child\"></iframe>"), { waitUntil: "load" })

            const reloadReason = refusal(yield* Effect.exit(page.reload({ waitUntil: invalidWaitUntil })))
            assert.deepInclude(reloadReason, { _tag: "InvalidInput", input: "waitUntil" })
            assert.include(reloadReason.message, "waitUntil")

            const backReason = refusal(yield* Effect.exit(page.back({ waitUntil: invalidWaitUntil })))
            assert.deepInclude(backReason, { _tag: "InvalidInput", input: "waitUntil" })
            assert.include(backReason.message, "waitUntil")

            const forwardReason = refusal(yield* Effect.exit(page.forward({ waitUntil: invalidWaitUntil })))
            assert.deepInclude(forwardReason, { _tag: "InvalidInput", input: "waitUntil" })
            assert.include(forwardReason.message, "waitUntil")

            const setContentReason = refusal(
              yield* Effect.exit(page.setContent("<p>never</p>", { waitUntil: invalidWaitUntil }))
            )
            assert.deepInclude(setContentReason, { _tag: "InvalidInput", input: "waitUntil" })
            assert.include(setContentReason.message, "waitUntil")

            const nextExit = yield* Effect.exit(PageNavigation.next(page, { waitUntil: invalidWaitUntil }))
            assert(Exit.isFailure(nextExit), `expected SubscriptionError(filter.waitUntil), got ${String(nextExit)}`)
            const nextError = Cause.squash(nextExit.cause)
            assert(Subscription.isSubscriptionError(nextError), String(nextError))
            assert.deepInclude(nextError.reason, { _tag: "InvalidInput", input: "filter.waitUntil" })
            assert.include(nextError.message, "waitUntil")

            const urlExit = yield* Expect.toHaveURL(page, /invalid-wait-until/, { waitUntil: invalidWaitUntil }).pipe(
              Deadline.within("100 millis"),
              Effect.exit
            )
            assert(Exit.isFailure(urlExit) && Exit.hasDies(urlExit), `expected die, got ${String(urlExit)}`)
            const urlDefect = Cause.squash(urlExit.cause)
            assert.instanceOf(urlDefect, Error)
            assert.include(urlDefect.message, "waitUntil")

            const child = (yield* page.frames).children[0]!
            assert.isDefined(child)
            const frame = yield* page.frameById(child.id)
            const childTarget = `${served.origin}/fixture?html=child-invalid-wait-until`
            const childExit = yield* Effect.exit(frame.goto(childTarget, { waitUntil: invalidWaitUntil }))
            assert(Exit.isFailure(childExit), `expected FrameError(waitUntil), got ${String(childExit)}`)
            const childError = Cause.squash(childExit.cause)
            assert(Frame.isFrameError(childError), String(childError))
            assert.deepInclude(childError.reason, { _tag: "InvalidInput", input: "waitUntil" })
            assert.include(childError.message, "waitUntil")
            assert.isFalse(served.served.some((each) => each.path === "/fixture?html=child-invalid-wait-until"))
          })),
        timeout
      )

      it.effect(
        "refuses either referrer option while inherited extra headers set Referer",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("emulation.extraHTTPHeaders"))) return
            const served = yield* site
            const context = yield* Browser.newContext({
              emulation: { extraHTTPHeaders: { rEfErEr: `${served.origin}/header` } }
            })
            const page = yield* context.newPage
            const target = `${served.origin}/fixture?html=inherited-referer`
            const conflict = refusal(yield* Effect.exit(page.goto(target, { referer: `${served.origin}/option` })))
            assert.deepInclude(
              conflict,
              (yield* supports("navigation.referrer"))
                ? { _tag: "InvalidInput", input: "referer" }
                : { _tag: "Unsupported", capability: "navigation.referrer" }
            )
            assert.isFalse(served.served.some((each) => each.path === "/fixture?html=inherited-referer"))
            yield* page.goto(`${served.origin}/fixture?html=header-with-default-policy`)
            assert.strictEqual(
              served.served.find((each) => each.path === "/fixture?html=header-with-default-policy")?.headers.referer,
              `${served.origin}/header`
            )
            const policy = yield* Effect.exit(page.goto(target, { referrerPolicy: "origin" }))
            if (!(yield* supports("navigation.referrerPolicy"))) {
              return assert.deepInclude(refusal(policy), {
                _tag: "Unsupported",
                capability: "navigation.referrerPolicy"
              })
            }
            assert.deepInclude(refusal(policy), { _tag: "InvalidInput", input: "referrerPolicy" })
            assert.isFalse(served.served.some((each) => each.path === "/fixture?html=inherited-referer"))
          })),
        timeout
      )

      it.effect(
        "applies a child frame's goto referer and maps its refusals",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(served.origin, "<iframe src=\"/child\"></iframe>"), { waitUntil: "load" })
            const frames = yield* page.frames
            const child = frames.children[0]!
            assert.isDefined(child)
            const frame = yield* page.frameById(child.id)
            const referer = `${served.origin}/frame-source?full=1`
            const target = `${served.origin}/fixture?html=frame-referer`
            const sent = yield* Effect.exit(frame.goto(target, { referer, referrerPolicy: "origin" }))
            if (!(yield* supports("navigation.referrer"))) {
              assert(Exit.isFailure(sent))
              const error = Cause.squash(sent.cause)
              assert(Frame.isFrameError(error), String(error))
              assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "navigation.referrer" })
              return
            }
            assert(Exit.isSuccess(sent), String(sent))
            assert.strictEqual(
              served.served.find((each) => each.path === "/fixture?html=frame-referer")?.headers.referer,
              `${served.origin}/`
            )
            assert.strictEqual(yield* frame.evaluateInMainWorld(() => document.referrer), `${served.origin}/`)
            yield* page.emulate({ extraHTTPHeaders: { Referer: referer } })
            const conflict = yield* Effect.exit(frame.goto(`${target}-conflict`, { referer }))
            assert(Exit.isFailure(conflict))
            const error = Cause.squash(conflict.cause)
            assert(Frame.isFrameError(error), String(error))
            assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "referer" })
            assert.isFalse(served.served.some((each) => each.path === "/fixture?html=frame-referer-conflict"))
          })),
        timeout
      )

      it.effect("reports a frame's own navigations when asked, each naming its frame", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => `<iframe id="inner" src="/child"></iframe>`)
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            yield* page.frame(page.locator("#inner")).getByText("child of").pipe(Expect.toBeVisible)
            const inFrame = yield* PageNavigation.next(page, { url: `${origin}/child?moved`, frames: "all" })
            yield* page.evaluateInMainWorld(() => {
              ;(document.getElementById("inner") as HTMLIFrameElement).contentWindow!.location.href = "/child?moved"
            })
            const navigation = yield* inFrame
            assert(navigation._tag === "Committed", navigation._tag)
            assert.notStrictEqual(navigation.frame, page.id)
            assert.strictEqual(Option.getOrThrow(navigation.response).status, 200)
            // The page's own are the default, and name the page
            const own = yield* PageNavigation.history(page)
            assert.deepStrictEqual(own.entries.map((each) => [each.url, each.frame === page.id]), [[url, true]])
            const all = yield* PageNavigation.history(page, { frames: "all" })
            assert.includeDeepMembers(all.entries.map((each) => each.url), [url, `${origin}/child?moved`])
            assert.isTrue(all.entries.some((each) => each.frame === navigation.frame))
          }))
        }), timeout)

      it.effect("waits for the document a navigation committed to load", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture((origin) =>
            `<a href="${fixtureUrl(origin, `<img src="/slow-image"><p>Loaded</p>`)}">Slow</a>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const loaded = yield* PageNavigation.next(page, { url: `${origin}/fixture*`, waitUntil: "load" })
            yield* page.getByRole("link", { name: "Slow" }).click()
            yield* loaded
            const status = yield* page.status
            assert(status._tag === "Open")
            assert.strictEqual(status.document.readiness, "complete")
          }))
        }), timeout)

      it.effect(
        "fails a wait for a frame's navigation when the frame is removed before it commits",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(served.origin, `<iframe id="inner" src="/child"></iframe>`), {
              waitUntil: "load"
            })
            const child = (yield* page.frames).children[0]!
            assert.isDefined(child)
            yield* Effect.asVoid(served.hold("/stalled-frame"))
            // The wait takes the deadline in force when it subscribes
            const wait = yield* PageNavigation.next(
              page,
              { frames: "all" },
              (navigation) => Effect.succeed(navigation.frame === child.id)
            ).pipe(Deadline.within("5 seconds"))
            yield* page.evaluateInMainWorld(() => {
              ;(document.getElementById("inner") as HTMLIFrameElement).src = "/stalled-frame"
            })
            yield* served.requested("/stalled-frame")
            yield* page.evaluateInMainWorld(() => document.getElementById("inner")!.remove())
            const error = yield* Effect.flip(wait)
            assert(Target.isTargetGone(error), String(error))
            assert.strictEqual(error.reason._tag, "FrameDetached")
          })),
        timeout
      )

      it.effect(
        "fails a wait for a frame's load when the frame is removed after its navigation commits",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(served.origin, `<iframe id="inner" src="/child"></iframe>`), {
              waitUntil: "load"
            })
            const child = (yield* page.frames).children[0]!
            assert.isDefined(child)
            const target = fixtureUrl(served.origin, `<img src="/pending-image"><p>Loading</p>`)
            // The wait takes the deadline in force when it subscribes
            const wait = yield* PageNavigation.next(
              page,
              { frames: "all", waitUntil: "load" },
              (navigation) => Effect.succeed(navigation.frame === child.id)
            ).pipe(Deadline.within("5 seconds"))
            yield* page.evaluateInMainWorld((target) => {
              ;(document.getElementById("inner") as HTMLIFrameElement).src = target
            }, target)
            // The document asks for its image once it has committed, and never gets it, so the frame never loads
            yield* served.requested("/pending-image")
            yield* page.evaluateInMainWorld(() => document.getElementById("inner")!.remove())
            const error = yield* Effect.flip(wait)
            assert(Target.isTargetGone(error), String(error))
            assert.strictEqual(error.reason._tag, "FrameDetached")
          })),
        timeout
      )

      // ── NetworkRequest, NetworkResponse ──

      it.effect("runs call site 8: streams a page's fetches, its frames' included", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture((origin) =>
            `<iframe src="${fixtureUrl(origin, "<p>frame</p>")}"></iframe>${button("Fetch", "fetch('/json')")}${
              button("Frame", "frames[0].fetch('/json?from=frame')")
            }`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            const requests = yield* NetworkRequest.stream(page, { resourceType: "fetch" })
            const collected = yield* requests.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild)
            const one = yield* NetworkRequest.next(page, { url: `${origin}/json` })
            yield* page.getByText("Fetch").click()
            yield* page.getByText("Frame").click()
            const [first, second] = Array.from(yield* Fiber.join(collected))
            assert.strictEqual(first!.url, `${origin}/json`)
            assert.strictEqual(first!.method, "GET")
            assert.strictEqual(second!.url, `${origin}/json?from=frame`)
            assert(second!.initiator._tag === "Document")
            assert.notStrictEqual(second!.initiator.navigable, page.id, "the frame's document made it")
            assert.strictEqual((yield* one).hop, first!.hop)
            const replay = NetworkRequest.toHttpClientRequest(first!)
            assert.deepStrictEqual([replay.method, replay.url], ["GET", `${origin}/json`])
          }))
        }), timeout)

      it.effect(
        "reports static and dynamic same-site and cross-site iframe initial document loads",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const staticSame = `${served.origin}/child?kind=static-same`
            const staticCross = `${served.crossSite}/child?kind=static-cross`
            const dynamicSame = `${served.origin}/child?kind=dynamic-same`
            const dynamicCross = `${served.crossSite}/child?kind=dynamic-cross`
            const parentUrl = fixtureUrl(
              served.origin,
              `<iframe src="${staticSame}"></iframe><iframe src="${staticCross}"></iframe>`
            )
            const expected = [
              { label: "static same-site", url: staticSame, host: new URL(served.origin).host },
              { label: "static cross-site", url: staticCross, host: new URL(served.crossSite).host },
              { label: "dynamic same-site", url: dynamicSame, host: new URL(served.origin).host },
              { label: "dynamic cross-site", url: dynamicCross, host: new URL(served.crossSite).host }
            ] as const
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const routed = new Map<string, NetworkRequest.NetworkRequest>()
              yield* page.route("**/child*", ({ request }) => {
                routed.set(request.url, request)
                return Route.continue
              })
              const subscribe = (targetUrl: string) =>
                Effect.all({
                  request: NetworkRequest.next(page, { url: targetUrl }).pipe(Deadline.within("5 seconds")),
                  response: NetworkResponse.next(page, { url: targetUrl }).pipe(Deadline.within("5 seconds")),
                  withBody: NetworkResponse.next(page, {
                    url: targetUrl,
                    body: (message) => message.text
                  }).pipe(Deadline.within("5 seconds"))
                })
              const staticWaiters = [
                [staticSame, yield* subscribe(staticSame)],
                [staticCross, yield* subscribe(staticCross)]
              ] as const
              yield* page.goto(parentUrl, { waitUntil: "load" })
              const dynamicWaiters = [
                [dynamicSame, yield* subscribe(dynamicSame)],
                [dynamicCross, yield* subscribe(dynamicCross)]
              ] as const
              yield* page.evaluateInMainWorld(
                (urls: ReadonlyArray<string>) =>
                  Promise.all(
                    urls.map(
                      (src) =>
                        new Promise<void>((resolve) => {
                          const iframe = document.createElement("iframe")
                          iframe.onload = () => resolve()
                          iframe.src = src
                          document.body.append(iframe)
                        })
                    )
                  ),
                [dynamicSame, dynamicCross]
              )
              const waiters = new Map([...staticWaiters, ...dynamicWaiters])
              const tree = yield* page.frames
              const history = (yield* NetworkRequest.history(page)).entries
              const navigations = (yield* PageNavigation.history(page, { frames: "all" })).entries
              for (const { host, label, url: childUrl } of expected) {
                const child = tree.children.find((frame) => frame.url === childUrl)
                assert.isDefined(child, `${label}: child frame in page.frames`)
                assert.notStrictEqual(child.id, page.id, `${label}: child frame id differs from page id`)

                const fromHistory = history.find((request) => request.url === childUrl)
                assert.isDefined(fromHistory, `${label}: present in NetworkRequest.history(page)`)
                assert(
                  fromHistory.initiator._tag === "Document",
                  `${label}: history initiator is Document, got ${fromHistory.initiator._tag}`
                )
                assert.strictEqual(fromHistory.initiator.navigable, child.id, `${label}: history frame id`)
                assert.isTrue(Option.isSome(fromHistory.initiator.navigation), `${label}: history navigation`)

                const fromRoute = routed.get(childUrl)
                assert.isDefined(fromRoute, `${label}: seen by page.route`)
                assert(
                  fromRoute.initiator._tag === "Document",
                  `${label}: route initiator is Document, got ${fromRoute.initiator._tag}`
                )
                assert.strictEqual(fromRoute.initiator.navigable, child.id, `${label}: route frame id`)
                assert.isTrue(Option.isSome(fromRoute.initiator.navigation), `${label}: route navigation`)

                const nav = navigations.find((entry) => entry.frame === child.id && entry.url === childUrl)
                assert.isDefined(nav, `${label}: present in PageNavigation.history(page, { frames: "all" })`)
                assert(nav._tag === "Committed", `${label}: navigation committed, got ${nav._tag}`)
                assert.isTrue(Option.isSome(nav.response), `${label}: initial child navigation has response`)

                const waiter = waiters.get(childUrl)!
                const nextRequest = yield* waiter.request
                assert(
                  nextRequest.initiator._tag === "Document",
                  `${label}: next request initiator is Document, got ${nextRequest.initiator._tag}`
                )
                assert.strictEqual(nextRequest.initiator.navigable, child.id, `${label}: next request frame id`)
                assert.isTrue(Option.isSome(nextRequest.initiator.navigation), `${label}: next request navigation`)

                const nextResponse = yield* waiter.response
                assert.strictEqual(nextResponse.status, 200, `${label}: next response status`)
                const nextWithBody = yield* waiter.withBody
                assert.strictEqual(nextWithBody.status, 200, `${label}: next response with body status`)
                assert.include(nextWithBody.body, `child of ${host}`, `${label}: next response body`)
              }
            }))
          }),
        timeout
      )

      it.effect(
        "reports nested, redirected, aborted-then-recovered, and srcdoc-hosted iframe loads",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const grandchildUrl = `${served.origin}/child?role=grandchild`
            const nestedChildUrl = fixtureUrl(served.origin, `<iframe src="${grandchildUrl}"></iframe>`)
            const redirectDest = `${served.origin}/child?role=redirect-dest`
            const redirectSrc = `${served.origin}/redirect-to?to=${encodeURIComponent(redirectDest)}`
            const abortedUrl = `${served.origin}/child?role=aborted`
            const recoveredUrl = `${served.origin}/child?role=recovered`
            const srcdocChildUrl = `${served.origin}/child?role=srcdoc-child`
            const parentUrl = fixtureUrl(
              served.origin,
              `<iframe src="${nestedChildUrl}"></iframe><iframe src="${redirectSrc}"></iframe>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const links = yield* NetworkRequest.redirects(page)
              const routed = new Map<string, NetworkRequest.NetworkRequest>()
              yield* page.route("**/*", ({ request }) => {
                routed.set(request.url, request)
                if (request.url === abortedUrl) return Route.abort()
                return Route.continue
              })

              // 1. Nested (main -> child -> grandchild) and redirected initial iframe loads
              yield* page.goto(parentUrl, { waitUntil: "load" })

              // 2. Aborted initial iframe load, then navigate that same iframe to a live URL
              const abortedNavWait = yield* PageNavigation.next(page, {
                frames: "all",
                url: abortedUrl
              }).pipe(Deadline.within("5 seconds"))
              yield* page.evaluateInMainWorld((src) => {
                const iframe = document.createElement("iframe")
                iframe.id = "aborted-frame"
                iframe.src = src
                document.body.append(iframe)
              }, abortedUrl)
              const abortedError = yield* abortedNavWait.pipe(Effect.flip)
              assert(Page.isPageError(abortedError), String(abortedError))
              assert.strictEqual(abortedError.reason._tag, "NavigationFailed")
              yield* page.evaluateInMainWorld(
                (src) =>
                  new Promise<void>((resolve) => {
                    const iframe = document.getElementById("aborted-frame") as HTMLIFrameElement
                    iframe.onload = () => resolve()
                    iframe.src = src
                  }),
                recoveredUrl
              )

              // 3. <iframe srcdoc> with a nested <iframe src="/child"> inside it
              yield* page.evaluateInMainWorld(
                (childSrc) =>
                  new Promise<void>((resolve) => {
                    const iframe = document.createElement("iframe")
                    iframe.onload = () => resolve()
                    iframe.srcdoc = `<iframe src="${childSrc}"></iframe>`
                    document.body.append(iframe)
                  }),
                srcdocChildUrl
              )

              const tree = yield* page.frames
              const history = (yield* NetworkRequest.history(page)).entries
              const navigations = (yield* PageNavigation.history(page, { frames: "all" })).entries

              // Nested iframes: main -> child -> grandchild with route interception
              const nestedChild = tree.children.find((frame) => frame.url === nestedChildUrl)
              assert.isDefined(nestedChild, "nested child frame present")
              const grandchild = nestedChild.children.find((frame) => frame.url === grandchildUrl)
              assert.isDefined(grandchild, "grandchild frame present under nested child")
              for (
                const [label, frame, url] of [
                  ["nested child", nestedChild, nestedChildUrl],
                  ["grandchild", grandchild, grandchildUrl]
                ] as const
              ) {
                const req = history.find((entry) => entry.url === url)
                assert.isDefined(req, `${label}: present in history`)
                assert(req.initiator._tag === "Document", `${label}: history initiator is Document`)
                assert.strictEqual(req.initiator.navigable, frame.id, `${label}: history frame id`)
                assert.isTrue(Option.isSome(req.initiator.navigation), `${label}: history navigation`)
                const fromRoute = routed.get(url)
                assert.isDefined(fromRoute, `${label}: seen by page.route`)
                assert(fromRoute.initiator._tag === "Document", `${label}: route initiator is Document`)
                assert.strictEqual(fromRoute.initiator.navigable, frame.id, `${label}: route frame id`)
                assert.isTrue(Option.isSome(fromRoute.initiator.navigation), `${label}: route navigation`)
                const nav = navigations.find((entry) => entry.frame === frame.id && entry.url === url)
                assert.isDefined(nav, `${label}: navigation recorded`)
                assert(nav._tag === "Committed", `${label}: navigation committed`)
                assert.isTrue(Option.isSome(nav.response), `${label}: committed navigation has response`)
              }

              // Redirected initial iframe load and redirect chain links
              const redirectedFrame = tree.children.find((frame) => frame.url === redirectDest)
              assert.isDefined(redirectedFrame, "redirected iframe present at final URL")
              const firstHop = history.find((entry) => entry.url === redirectSrc)
              const finalHop = history.find((entry) => entry.url === redirectDest)
              assert.isDefined(firstHop, "redirect initial hop in history")
              assert.isDefined(finalHop, "redirect final hop in history")
              assert(firstHop.initiator._tag === "Document")
              assert(finalHop.initiator._tag === "Document")
              assert.strictEqual(firstHop.initiator.navigable, redirectedFrame.id)
              assert.strictEqual(finalHop.initiator.navigable, redirectedFrame.id)
              assert.isTrue(Option.isSome(firstHop.initiator.navigation))
              assert.isTrue(Option.isSome(finalHop.initiator.navigation))
              const nextHop = yield* links.to(firstHop)
              const prevHop = yield* links.from(finalHop)
              assert(Option.isSome(nextHop), "links.to(firstHop) resolves to final hop")
              assert.strictEqual(nextHop.value.hop, finalHop.hop)
              assert(Option.isSome(prevHop), "links.from(finalHop) resolves to initial hop")
              assert.strictEqual(prevHop.value.hop, firstHop.hop)

              // Aborted initial iframe load followed by recovery on the same frame id
              const abortedReq = history.find((entry) => entry.url === abortedUrl)
              assert.isDefined(abortedReq, "aborted iframe request in history")
              assert(abortedReq.initiator._tag === "Document")
              const recoveredFrame = tree.children.find((frame) => frame.url === recoveredUrl)
              assert.isDefined(recoveredFrame, "recovered iframe present at live URL")
              assert.strictEqual(
                recoveredFrame.id,
                abortedReq.initiator.navigable,
                "navigating after aborted initial load reuses the same frame id"
              )
              const recoveredNav = navigations.find(
                (entry) => entry.frame === recoveredFrame.id && entry.url === recoveredUrl
              )
              assert.isDefined(recoveredNav, "recovered iframe navigation recorded")
              assert(recoveredNav._tag === "Committed")
              assert.isTrue(Option.isSome(recoveredNav.response))

              // <iframe srcdoc> emits no NetworkRequest; its nested <iframe src="/child"> does
              assert.isUndefined(
                history.find((entry) => entry.url.startsWith("about:")),
                "about:srcdoc must not emit a NetworkRequest"
              )
              assert.isUndefined(
                [...routed.keys()].find((url) => url.startsWith("about:")),
                "about:srcdoc must not invoke page.route"
              )
              const srcdocFrame = tree.children.find((frame) => frame.url === "about:srcdoc")
              assert.isDefined(srcdocFrame, "srcdoc frame present in page.frames")
              const insideSrcdoc = srcdocFrame.children.find((frame) => frame.url === srcdocChildUrl)
              assert.isDefined(insideSrcdoc, "nested iframe inside srcdoc present")
              const srcdocChildReq = history.find((entry) => entry.url === srcdocChildUrl)
              assert.isDefined(srcdocChildReq, "nested iframe inside srcdoc emits a NetworkRequest")
              assert(srcdocChildReq.initiator._tag === "Document")
              assert.strictEqual(srcdocChildReq.initiator.navigable, insideSrcdoc.id)
              assert.isTrue(Option.isSome(srcdocChildReq.initiator.navigation))
            }))
          }),
        timeout
      )

      it.effect(
        "reports a navigation's request and response without the fragment, which is never sent",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const sent = `${origin}/empty.html`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const routed = yield* Deferred.make<string>()
              yield* page.route(
                `${sent}*`,
                ({ request }) => Deferred.succeed(routed, request.url).pipe(Effect.andThen(Route.continue))
              )
              const exact = yield* Deferred.make<void>()
              yield* page.route(sent, () => Deferred.succeed(exact, undefined).pipe(Effect.andThen(Route.fallthrough)))
              const request = yield* NetworkRequest.next(page, { url: `${sent}*` })
              const response = yield* NetworkResponse.next(page, { url: `${sent}*` })
              yield* page.goto(`${sent}#hash`)
              assert.deepStrictEqual(
                {
                  page: yield* page.url,
                  request: (yield* request).url,
                  response: (yield* response).url,
                  routed: yield* Deferred.await(routed),
                  exactRouteMatched: yield* Deferred.isDone(exact)
                },
                { page: `${sent}#hash`, request: sent, response: sent, routed: sent, exactRouteMatched: true }
              )
            }))
          }),
        timeout
      )

      it.effect("matches fragment-free request filters and HAR entries", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const sent = `${origin}/empty.html`
            const directory = yield* Effect.acquireRelease(
              Effect.sync(temporary),
              (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
            )
            const har = yield* Har.record(page, { url: sent, content: "omit", inFlightAtStop: "wait" })
            const request = yield* NetworkRequest.next(page, { url: sent })
            const response = yield* NetworkResponse.next(page, { url: sent })
            yield* page.goto(`${sent}#hash`, { waitUntil: "load" })
            assert.strictEqual((yield* request).url, sent)
            assert.strictEqual((yield* response).url, sent)
            const output = path.join(directory, "network.har")
            yield* har.exportHar(output)
            const recorded = JSON.parse(fs.readFileSync(output, "utf8"))
            assert.deepStrictEqual(
              recorded.log.entries.map((entry: { request: { url: string } }) => entry.request.url),
              [sent]
            )
          }))
        }), timeout)

      it.effect("omits a rewritten fragment from the request seen by later routes", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const sent = `${origin}/empty.html?changed`
            const seen: Array<string> = []
            let exact = false
            yield* page.route(`${origin}/empty.html*`, ({ request }) => {
              seen.push(request.url)
              return Route.continue
            })
            yield* page.route(sent, () => {
              exact = true
              return Route.fallthrough
            })
            yield* page.route(
              `${origin}/empty.html?original`,
              () => Route.fallthroughWith(HttpClientRequest.setUrl(`${sent}#new`))
            )
            yield* page.goto(`${origin}/empty.html?original`)
            assert.deepStrictEqual({ seen, exact }, { seen: [sent], exact: true })
          }))
        }), timeout)

      it.effect("names the frame that started a dedicated worker as its fetch's frame", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture((origin) => {
            // Move the same-origin iframe past its initial empty about:blank document before
            // starting the worker: on first navigation out of about:blank, Chromium 155 reuses
            // the unassociated BrowserInterfaceBroker pipe while DidCommitNavigation still resets
            // DocumentAssociatedData, racing inline new Worker(...) ahead of commit.
            const workerFrame = fixtureUrl(origin, `<script>new Worker("/fetching-worker.js")</script>`)
            const stepFrame = fixtureUrl(origin, `<script>location.replace(${JSON.stringify(workerFrame)})</script>`)
            return `<iframe src="${stepFrame}"></iframe>`
          })
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const routed = yield* Deferred.make<NetworkRequest.NetworkRequest>()
            yield* page.route(
              `${origin}/json?from=worker`,
              ({ request }) => Deferred.succeed(routed, request).pipe(Effect.andThen(Route.continue))
            )
            const fetched = yield* NetworkRequest.next(page, { url: `${origin}/json?from=worker` })
            yield* page.goto(url)
            const request = yield* fetched
            const iframe = (yield* page.frames).children[0]
            assert.isDefined(iframe)
            assert.deepStrictEqual(NetworkRequest.frame(request), Option.some(iframe.id))
            assert.deepStrictEqual(
              NetworkRequest.frame(yield* Deferred.await(routed)),
              Option.some(iframe.id),
              "the route names the same frame"
            )
          }))
        }), timeout)

      // Only Chromium restores this page with its fetch in flight: Firefox 158 and stock WebKit 2.54.1 load it again
      if (name === "Chromium") {
        it.effect(
          "routes the redirect of an iframe's fetch in flight as its page is restored",
          () =>
            Effect.gen(function*() {
              const { held, origin } = yield* heldSite
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.route(`${origin}/landed`, () => Route.fulfill(HttpServerResponse.text("routed")))
                yield* page.goto(`${origin}/app`, { waitUntil: "load" })
                const response = yield* Effect.promise(() => held)
                yield* page.goto(`${origin}/other`, { waitUntil: "load" })
                assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                response.writeHead(302, { location: "/landed" })
                response.end()
                yield* Expect.toHaveText(page.frame(page.locator("iframe")).locator("body"), "routed")
              }))
            }),
          timeout
        )
      }

      if (name === "Chromium") {
        it.effect(
          "reports the end of a cross-site iframe's fetch in flight as its page is restored",
          () =>
            Effect.gen(function*() {
              const { held, origin } = yield* heldSite
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const sent = yield* NetworkRequest.next(page, { url: "**/pending" })
                yield* page.goto(`${origin}/cross-site`, { waitUntil: "load" })
                const response = yield* Effect.promise(() => held)
                const end = yield* NetworkRequest.end(page, yield* sent)
                yield* page.goto(`${origin}/other`, { waitUntil: "load" })
                // Answered while the page is cached, where the iframe has a session only for the request in flight
                response.end("answered")
                assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                const outer = page.frame(page.locator("iframe"))
                yield* Expect.toHaveText(outer.locator("body"), "answered")
                assert.strictEqual((yield* end.pipe(Deadline.within("5 seconds")))._tag, "Finished")
                // The quiet iframe inside it, which had nothing in flight, is listed with its document too
                yield* Expect.toHaveText(outer.frame(outer.locator("iframe")).locator("body"), "server")
                assert.deepStrictEqual(
                  (yield* page.frames).children.map((child) => child.children.map((frame) => String(frame.url))),
                  [[`${origin.replace("127.0.0.1", "a.localhost")}/quiet`]]
                )
              }))
            }),
          timeout
        )
      }

      if (name === "Chromium") {
        it.effect(
          "goes back while a cached iframe blocked by another tab's alert is two entries back",
          () =>
            Effect.gen(function*() {
              const { held, origin } = yield* heldSite
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const other = yield* SharedContext.newPage
                // Chromium can put this tab and the iframe in the same renderer. Its alert then holds
                // the replies on the cached iframe, which going from /third to /second never restores.
                yield* other.goto(origin.replace("127.0.0.1", "localhost"), { waitUntil: "load" })
                yield* page.goto(`${origin}/cross-site-worker`, { waitUntil: "load" })
                const response = yield* Effect.promise(() => held)
                const release = yield* Deferred.make<void>()
                yield* Dialog.handle(
                  other,
                  (dialog) => Deferred.await(release).pipe(Effect.andThen(Dialog.dismissAll(dialog)))
                )
                const opened = yield* Dialog.next(other)
                yield* other.evaluateInMainWorld(() => alert("hold")).pipe(Effect.forkScoped)
                yield* opened
                yield* Effect.gen(function*() {
                  yield* page.goto(`${origin}/second`, { waitUntil: "load" })
                  yield* page.goto(`${origin}/third`, { waitUntil: "load" })
                  const result = yield* page.back().pipe(Deadline.within("2 seconds"))
                  assert.strictEqual(Option.getOrThrow(result)._tag, "Restored")
                }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
                response.end("answered")
              }))
            }),
          timeout
        )

        it.effect(
          "goes back to a page whose cached iframe is blocked by another tab's alert",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* heldSite
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const other = yield* SharedContext.newPage
                const blocked = origin.replace("127.0.0.1", "localhost")
                yield* other.goto(blocked, { waitUntil: "load" })
                yield* page.goto(`${origin}/first`, { waitUntil: "load" })
                yield* page.evaluateInMainWorld((src: string) =>
                  new Promise<void>((done) => {
                    const frame = document.createElement("iframe")
                    frame.onload = () => done()
                    frame.src = src
                    document.body.append(frame)
                  }), `${blocked}/quiet`)
                const release = yield* Deferred.make<void>()
                yield* Dialog.handle(
                  other,
                  (dialog) => Deferred.await(release).pipe(Effect.andThen(Dialog.dismissAll(dialog)))
                )
                const opened = yield* Dialog.next(other)
                yield* other.evaluateInMainWorld(() => alert("hold")).pipe(Effect.forkScoped)
                yield* opened
                yield* Effect.gen(function*() {
                  yield* page.goto(`${origin}/second`, { waitUntil: "load" })
                  // A browser that gives up on restoring the cached page loads the entry again
                  const result = yield* page.back().pipe(Deadline.within("15 seconds"))
                  assert.strictEqual(Option.getOrThrow(result)._tag, "Committed")
                }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
              }))
            }),
          timeout
        )

        it.effect(
          "reports the end of a fetch of a cross-site iframe's worker in flight as its page is restored",
          () =>
            Effect.gen(function*() {
              const { held, heldAgain, origin } = yield* heldSite
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const sent = yield* NetworkRequest.next(page, { url: "**/pending" })
                const sentAgain = yield* NetworkRequest.next(page, { url: "**/again" })
                yield* page.goto(`${origin}/cross-site-worker`, { waitUntil: "load" })
                const response = yield* Effect.promise(() => held)
                const end = yield* NetworkRequest.end(page, yield* sent)
                yield* page.goto(`${origin}/other`, { waitUntil: "load" })
                assert.lengthOf(yield* page.workers, 0)
                response.end("answered")
                assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                assert.lengthOf(yield* page.workers, 1)
                yield* Expect.toHaveText(page.frame(page.locator("iframe")).locator("body"), /answered/)
                assert.strictEqual((yield* end.pipe(Deadline.within("5 seconds")))._tag, "Finished")
                // Sent as the page was restored, and left in flight as it's left again
                const again = yield* Effect.promise(() => heldAgain)
                const endAgain = yield* NetworkRequest.end(page, yield* sentAgain)
                yield* page.goto(`${origin}/other`, { waitUntil: "load" })
                assert.lengthOf(yield* page.workers, 0)
                again.end("again")
                assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                assert.lengthOf(yield* page.workers, 1)
                assert.strictEqual((yield* endAgain.pipe(Deadline.within("5 seconds")))._tag, "Finished")
              }))
            }),
          timeout
        )

        it.effect(
          "reports the end of a fetch of a cross-site iframe's worker answered as its page is left",
          () =>
            Effect.gen(function*() {
              const { held, heldAgain, origin } = yield* heldSite
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const sent = yield* NetworkRequest.next(page, { url: "**/pending" })
                const again = yield* NetworkRequest.next(page, { url: "**/again" })
                yield* page.goto(`${origin}/cross-site-worker-left`, { waitUntil: "load" })
                yield* Effect.promise(() => held)
                const end = yield* NetworkRequest.end(page, yield* sent)
                yield* page.goto(`${origin}/other`, { waitUntil: "load" })
                assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                yield* Expect.toHaveText(page.frame(page.locator("iframe")).locator("body"), /answered/)
                assert.strictEqual((yield* end.pipe(Deadline.within("5 seconds")))._tag, "Finished")
                // And as the restored page is left again
                yield* Effect.promise(() => heldAgain)
                const secondEnd = yield* NetworkRequest.end(page, yield* again)
                yield* page.goto(`${origin}/other`, { waitUntil: "load" })
                assert.strictEqual(Option.getOrThrow(yield* page.back())._tag, "Restored")
                yield* Expect.toHaveText(page.frame(page.locator("iframe")).locator("body"), /answeredanswered/)
                assert.strictEqual((yield* secondEnd.pipe(Deadline.within("5 seconds")))._tag, "Finished")
              }))
            }),
          timeout
        )
      }

      // Chromium pauses a keepalive request's redirect even after the frame that sent it has detached; Firefox 158
      // sends no request for a keepalive fetch started by a removed iframe's pagehide handler
      if (name === "Chromium") {
        it.effect(
          "names no frame on a routed redirect paused after its frame is removed",
          () =>
            Effect.gen(function*() {
              const { origin, url } = yield* fixture((origin) => {
                const leaving = fixtureUrl(
                  origin,
                  `<script>addEventListener("pagehide", () => { fetch("/redirect-to?to=${
                    encodeURIComponent("/json?from=pagehide")
                  }", { keepalive: true }) })</script>`
                )
                return `<iframe src="${leaving}"></iframe>`
              })
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(url)
                yield* Expect.toBeAttached(page.frame(page.locator("iframe")).locator("script"))
                assert.lengthOf((yield* page.frames).children, 1)
                const removed = yield* Deferred.make<void>()
                const routed = yield* Deferred.make<NetworkRequest.NetworkRequest>()
                // The keepalive request's first hop is held until the iframe is gone, so its redirect pauses after it
                yield* page.route(
                  `${origin}/redirect-to*`,
                  () => Deferred.await(removed).pipe(Effect.andThen(Route.continue))
                )
                yield* page.route(
                  `${origin}/json?from=pagehide`,
                  ({ request }) => Deferred.succeed(routed, request).pipe(Effect.andThen(Route.continue))
                )
                yield* page.evaluate(() => document.querySelector("iframe")?.remove())
                assert.lengthOf((yield* page.frames).children, 0)
                yield* Deferred.succeed(removed, undefined)
                const paused = yield* Deferred.await(routed)
                assert.deepStrictEqual(
                  NetworkRequest.frame(paused),
                  Option.none(),
                  "the redirect, sent by the removed iframe, names no frame"
                )
              }))
            }),
          timeout
        )
      }

      if (attributesDedicatedWorkerRequests[name]) {
        it.effect(
          "attributes a dedicated worker's requests to its worker realm on page, context and routes",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const scriptUrl = (tag: string, js: string) =>
                `${origin}/script?tag=${encodeURIComponent(tag)}&js=${encodeURIComponent(js)}`
              const nestedUrl = scriptUrl(
                "nested",
                `fetch("/json?worker=nested").then((r) => r.text()).then(() => postMessage("nested-done"))`
              )
              const mainUrl = scriptUrl(
                "main",
                `(async () => {
              await fetch("/json?worker=main-req").then((r) => r.text());
              await fetch("/json?worker=main-res").then((r) => r.text());
              await fetch("/redirect-to?to=" + encodeURIComponent("/json?worker=main-redirect")).then((r) => r.text());
              const nested = new Worker(${JSON.stringify(nestedUrl)});
              nested.onmessage = () => postMessage("main-done");
            })()`
              )
              const iframeWorkerUrl = scriptUrl(
                "iframe",
                `fetch("/json?worker=iframe").then((r) => r.text()).then(() => postMessage("iframe-done"))`
              )
              const workerFrame = fixtureUrl(
                origin,
                `<script>new Worker(${
                  JSON.stringify(iframeWorkerUrl)
                }).onmessage = () => parent.postMessage("iframe-done", "*")</script>`
              )
              const stepFrame = fixtureUrl(origin, `<script>location.replace(${JSON.stringify(workerFrame)})</script>`)
              const url = fixtureUrl(
                origin,
                `<script>
              window.workersDone = Promise.all([
                new Promise((resolve) => { new Worker(${
                  JSON.stringify(mainUrl)
                }).onmessage = (event) => resolve(event.data) }),
                new Promise((resolve) => {
                  window.addEventListener("message", (event) => { if (event.data === "iframe-done") resolve(event.data) })
                })
              ])
            </script><iframe src="${stepFrame}"></iframe>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const routedMainReq = yield* Deferred.make<NetworkRequest.NetworkRequest>()
                const routedMainRes = yield* Deferred.make<NetworkRequest.NetworkRequest>()
                const routedIframe = yield* Deferred.make<NetworkRequest.NetworkRequest>()
                const routedNested = yield* Deferred.make<NetworkRequest.NetworkRequest>()
                yield* page.route(
                  `${origin}/json?worker=main-req`,
                  ({ request }) => Deferred.succeed(routedMainReq, request).pipe(Effect.andThen(Route.continue))
                )
                yield* page.route(
                  `${origin}/json?worker=main-res`,
                  ({ request }) => Deferred.succeed(routedMainRes, request).pipe(Effect.andThen(Route.continue)),
                  { phase: "response" }
                )
                yield* page.route(
                  `${origin}/json?worker=iframe`,
                  ({ request }) => Deferred.succeed(routedIframe, request).pipe(Effect.andThen(Route.continue))
                )
                yield* page.route(
                  `${origin}/json?worker=nested`,
                  ({ request }) => Deferred.succeed(routedNested, request).pipe(Effect.andThen(Route.continue))
                )

                const mainWorkerNext = yield* BrowserWorker.next(page, { url: `${origin}/script?tag=main*` })
                const nestedWorkerNext = yield* BrowserWorker.next(page, { url: `${origin}/script?tag=nested*` })
                const iframeWorkerNext = yield* BrowserWorker.next(page, { url: `${origin}/script?tag=iframe*` })

                const pageMainReq = yield* NetworkRequest.next(page, { url: `${origin}/json?worker=main-req` })
                const ctxMainReq = yield* NetworkRequest.next(page.context, { url: `${origin}/json?worker=main-req` })
                const pageMainRes = yield* NetworkRequest.next(page, { url: `${origin}/json?worker=main-res` })
                const pageRedirect = yield* NetworkRequest.next(page, { url: `${origin}/json?worker=main-redirect` })
                const pageIframeReq = yield* NetworkRequest.next(page, { url: `${origin}/json?worker=iframe` })
                const ctxIframeReq = yield* NetworkRequest.next(page.context, { url: `${origin}/json?worker=iframe` })
                const pageNestedReq = yield* NetworkRequest.next(page, { url: `${origin}/json?worker=nested` })
                const ctxNestedReq = yield* NetworkRequest.next(page.context, { url: `${origin}/json?worker=nested` })

                yield* page.goto(url, { waitUntil: "domContentLoaded" })
                yield* page.evaluateInMainWorld(() => (window as any).workersDone)

                const mainWorker = yield* mainWorkerNext
                const nestedWorker = yield* nestedWorkerNext
                const iframeWorker = yield* iframeWorkerNext
                const iframe = (yield* page.frames).children[0]
                assert.isDefined(iframe)

                const expectedMain = {
                  _tag: "Worker",
                  realm: mainWorker.realm,
                  navigable: Option.some(page.id)
                } as const
                assert.deepStrictEqual((yield* pageMainReq).initiator, expectedMain, "main worker fetch on page")
                assert.deepStrictEqual((yield* ctxMainReq).initiator, expectedMain, "main worker fetch on context")
                assert.deepStrictEqual(
                  (yield* Deferred.await(routedMainReq)).initiator,
                  expectedMain,
                  "main worker fetch in request route"
                )
                assert.deepStrictEqual(
                  (yield* pageMainRes).initiator,
                  expectedMain,
                  "main worker response-routed fetch"
                )
                assert.deepStrictEqual(
                  (yield* Deferred.await(routedMainRes)).initiator,
                  expectedMain,
                  "main worker fetch in response route"
                )
                assert.deepStrictEqual((yield* pageRedirect).initiator, expectedMain, "main worker redirected fetch")

                const expectedIframe = {
                  _tag: "Worker",
                  realm: iframeWorker.realm,
                  navigable: Option.some(iframe.id)
                } as const
                assert.deepStrictEqual((yield* pageIframeReq).initiator, expectedIframe, "iframe worker fetch on page")
                assert.deepStrictEqual(
                  (yield* ctxIframeReq).initiator,
                  expectedIframe,
                  "iframe worker fetch on context"
                )
                assert.deepStrictEqual(
                  (yield* Deferred.await(routedIframe)).initiator,
                  expectedIframe,
                  "iframe worker fetch in route"
                )

                const expectedNested = {
                  _tag: "Worker",
                  realm: nestedWorker.realm,
                  navigable: Option.some(page.id)
                } as const
                assert.deepStrictEqual((yield* pageNestedReq).initiator, expectedNested, "nested worker fetch on page")
                assert.deepStrictEqual(
                  (yield* ctxNestedReq).initiator,
                  expectedNested,
                  "nested worker fetch on context"
                )
                assert.deepStrictEqual(
                  (yield* Deferred.await(routedNested)).initiator,
                  expectedNested,
                  "nested worker fetch in route"
                )
              }))
            }),
          timeout
        )
      }

      it.effect(
        "says what started a request: the page's markup, or a script, with its stack",
        () =>
          Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              `<p>causes</p>\n<img src="/json?cause=markup">\n<script>\nfunction go() {\n  return fetch("/json?cause=script")\n}\ngo()\n</script>`
            )
            const reported = yield* status("requests.cause")
            const partial = reported === "partial" ? requestCausesInPart[name] : undefined
            if (reported === "partial") assert.isDefined(partial, `${name} says what it reports of requests.cause`)
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const markup = yield* NetworkRequest.next(page, { url: `${origin}/json?cause=markup` })
              const script = yield* NetworkRequest.next(page, { url: `${origin}/json?cause=script` })
              yield* page.goto(url)
              const parsed = (yield* markup).cause
              const fetched = (yield* script).cause
              if (reported === "unsupported") {
                assert.deepStrictEqual([parsed, fetched], [Option.none(), Option.none()])
                return
              }
              if (partial === "other") {
                const other = Option.some<NetworkRequest.Cause>({ _tag: "Other" })
                assert.deepStrictEqual([parsed, fetched], [other, other], "every cause is Other")
                return
              }
              const document = Option.some(Url.Url.make(yield* page.url))
              const parser = Option.getOrThrow(parsed)
              assert(parser._tag === "Parser", `the <img> is the parser's, not ${parser._tag}`)
              assert.deepStrictEqual([parser.url, parser.line], [document, Option.some(2)], "the <img> on line 2")
              assert.strictEqual(Option.isSome(parser.column), partial !== "noColumn", "a column where one is reported")
              const caller = Option.getOrThrow(fetched)
              assert(caller._tag === "Script", `the fetch is the script's, not ${caller._tag}`)
              // Innermost first; stock WebKit puts the native `fetch` it called before it
              assert.deepInclude(caller.stackTrace.find((frame) => frame.functionName === "go"), {
                url: document,
                line: 5
              })
              assert.strictEqual(caller.stackTrace.at(-1)?.line, 7, "called from the script's top level")
            }))
          }),
        timeout
      )

      it.effect(
        "reports a cross-origin fetch's CORS preflight to the page whose fetch it precedes",
        () =>
          Effect.gen(function*() {
            const { methods: sent, origin: api } = yield* corsSite
            const { url } = yield* fixture(() => "<p>preflight</p>")
            const reported = yield* status("requests.cause")
            const partial = reported === "partial" ? requestCausesInPart[name] : undefined
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const answered = yield* NetworkResponse.next(page, { method: "GET", url: `${api}/data` })
              // Chromium reports CORS preflights on an independent pipe, so their request and response events can
              // arrive after the fetch they precede is answered; await the preflight response before reading history.
              const preflightAnswered = preflightReported[name]
                ? yield* NetworkResponse.next(page, { method: "OPTIONS", url: `${api}/data` })
                : undefined
              const fetched = yield* page.evaluateInMainWorld(
                (target: string) => fetch(target, { headers: { "x-probe": "1" } }).then((response) => response.text()),
                `${api}/data`
              )
              assert.strictEqual(fetched, "{}", "the preflight passed and the fetch was answered")
              assert.deepStrictEqual(sent, ["OPTIONS", "GET"], "the browser sent a preflight")
              const response = yield* answered
              const awaitedPreflight = preflightAnswered === undefined ? undefined : yield* preflightAnswered
              const requests = (yield* NetworkRequest.history(page, { url: `${api}/data` })).entries
              const responses = (yield* NetworkResponse.history(page, { url: `${api}/data` })).entries
              const methods = requests.map((request) => request.method)
              assert.include(methods, "GET", "the fetch is in the page's requests")
              assert.include(responses.map((entry) => entry.hop), response.hop)
              if (!preflightReported[name]) {
                assert.deepStrictEqual(methods, ["GET"], `${name} reports no preflight, only the fetch`)
                assert.lengthOf(responses, 1, "and only the fetch's response")
                return
              }
              const preflight = requests.find((request) => request.method === "OPTIONS")
              assert.isDefined(preflight, `the preflight is in the page's requests: ${JSON.stringify(methods)}`)
              assert(preflight.initiator._tag === "Document", `the page made it, not ${preflight.initiator._tag}`)
              assert.strictEqual(preflight.initiator.navigable, page.id, "the page's frame")
              assert.deepStrictEqual(
                preflight.cause,
                Option.some<NetworkRequest.Cause>(partial === "other" ? { _tag: "Other" } : { _tag: "Preflight" })
              )
              const preflightResponse = responses.find((entry) => entry.hop === preflight.hop)
              assert.isDefined(preflightResponse, "its response is in the page's responses")
              assert.strictEqual(preflightResponse.status, 204)
              assert.deepStrictEqual(awaitedPreflight, preflightResponse)
            }))
          }),
        timeout
      )

      it.effect(
        "reports a routed dedicated worker's cross-origin fetch's response to its page",
        () =>
          Effect.gen(function*() {
            const { origin: api } = yield* corsSite
            const { url } = yield* fixture(() => "<p>worker fetch</p>")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route("**/*", () => Route.continue)
              yield* page.goto(url, { waitUntil: "load" })
              const answered = yield* NetworkResponse.next(page, {
                method: "GET",
                url: `${api}/data`,
                body: (message) => message.text
              })
              const fetched = yield* page.evaluateInMainWorld((target: string) => {
                const source = new Blob([
                  `fetch(${JSON.stringify(target)}, { headers: { "x-probe": "1" } })` +
                  ".then((response) => response.text()).then((text) => postMessage(text), (error) => postMessage(String(error)))"
                ])
                const worker = new Worker(URL.createObjectURL(source))
                Object.assign(window, { worker })
                return new Promise<string>((resolve) => {
                  worker.onmessage = (event) => resolve(event.data)
                })
              }, `${api}/data`)
              assert.strictEqual(fetched, "{}", "the worker's fetch was answered")
              const response = yield* answered
              assert.strictEqual(response.status, 200)
              assert.strictEqual(response.body, "{}", "its body reads")
              const responses = (yield* NetworkResponse.history(page, { method: "GET", url: `${api}/data` })).entries
              assert.include(responses.map((entry) => entry.hop), response.hop, "it is in the page's responses")
            }))
          }),
        timeout
      )

      it.effect("runs call sites 4 and 9: a response body, decoded and filtered", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => button("Add to cart", "fetch('/cart', { method: 'POST' })"))
          const Cart = Schema.Struct({ items: Schema.Array(Schema.Struct({ id: Schema.String })) })
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const added = yield* NetworkResponse.next(
              page,
              { url: `${origin}/cart`, method: "POST", body: HttpIncomingMessage.schemaBodyJson(Cart) },
              (response) => Effect.succeed(response.body.items.length > 0)
            )
            yield* page.getByRole("button", { name: "Add to cart" }).click()
            const response = yield* added
            assert.deepStrictEqual(response.body.items, [{ id: "tea" }])
            assert.strictEqual(response.status, 200)
            assert.deepStrictEqual(yield* response.json, { items: [{ id: "tea" }] })
            assert.strictEqual((yield* NetworkResponse.history(page, { url: `${origin}/cart` })).entries.length, 1)
            assert.strictEqual(
              (yield* NetworkResponse.history(page, { method: "GET", url: `${origin}/cart` })).entries.length,
              0
            )
          }))
        }), timeout)

      it.effect(
        "keeps body decoding pending after reader interruption until its scope closes",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, url } = yield* fixture(() => "<p>body cancellation</p>")
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const decoding = yield* Deferred.make<void>()
            const interrupted = yield* Deferred.make<void>()
            const collection = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
            const pending = yield* NetworkResponse.next(page, {
              url: `${origin}/cart`,
              body: (message) =>
                message.arrayBuffer.pipe(
                  Effect.tap(() => Deferred.succeed(decoding, undefined)),
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
                )
            }).pipe(Scope.provide(collection))
            const fiber = yield* pending.pipe(Effect.forkChild)
            yield* page.evaluateInMainWorld(() => {
              void fetch("/cart", { method: "POST" })
            })
            yield* Deferred.await(decoding).pipe(Effect.timeout("5 seconds"))
            yield* Fiber.interrupt(fiber)
            assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(fiber)))
            assert.isFalse(yield* Deferred.isDone(interrupted))
            yield* Scope.close(collection, Exit.void)
            assert.isTrue(yield* Deferred.isDone(interrupted))
          })),
        timeout
      )

      it.effect(
        "reads scoped redirect neighbors across repeated URLs without tracking other contexts",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* fixture(() => "")
            const page = yield* Browser.newPage()
            const other = yield* Browser.newPage()
            const scope = yield* Effect.acquireRelease(Scope.make(), (scope) => Scope.close(scope, Exit.void))
            const links = yield* NetworkRequest.redirects(page).pipe(Scope.provide(scope))
            const firstSent = yield* NetworkRequest.next(page, { url: `${origin}/redirect-repeat` })
            const completed = yield* NetworkResponse.next(page, {
              url: `${origin}/redirect-repeat`,
              status: 200,
              body: (message) => message.text
            })
            yield* page.goto(`${origin}/redirect-repeat`)
            yield* completed
            const first = yield* firstSent
            const second = Option.getOrThrow(yield* links.to(first))
            const third = Option.getOrThrow(yield* links.to(second))
            assert.strictEqual(first.url, third.url)
            assert.notStrictEqual(first.hop, third.hop)
            assert.strictEqual(Option.getOrThrow(yield* links.from(third)), second)
            assert.strictEqual(Option.getOrThrow(yield* links.from(second)), first)
            assert.isTrue(Option.isNone(yield* links.from(first)))
            assert.isTrue(Option.isNone(yield* links.to(third)))
            const foreign = yield* NetworkRequest.redirects(other)
            const redirectError1 = yield* Effect.flip(foreign.from(first))
            assert(redirectError1.reason._tag === "RedirectUnavailable")
            assert.strictEqual(redirectError1.reason.why, "foreignTarget")
            yield* other.goto(`${origin}/redirect-repeat`, { waitUntil: "load" })
            const otherRequests = (yield* NetworkRequest.history(other, { url: `${origin}/redirect-repeat` })).entries
            assert.strictEqual(otherRequests.length, 3)
            const redirectError2 = yield* Effect.flip(links.from(otherRequests[0]!))
            assert(redirectError2.reason._tag === "RedirectUnavailable")
            assert.strictEqual(redirectError2.reason.why, "foreignTarget")
            const streaming = yield* NetworkRequest.next(page, { url: `${origin}/events` })
            yield* page.evaluateInMainWorld(() => {
              void fetch("/events")
            })
            const redirectError3 = yield* Effect.flip(links.to(yield* streaming))
            assert(redirectError3.reason._tag === "RedirectUnknown")
            assert.strictEqual(redirectError3.reason.why, "inFlight")
            yield* Scope.close(scope, Exit.void)
            const redirectError4 = yield* Effect.flip(links.from(first))
            assert(redirectError4.reason._tag === "RedirectUnavailable")
            assert.strictEqual(redirectError4.reason.why, "released")
            const live = yield* NetworkRequest.redirects(page)
            yield* page.close()
            const redirectError5 = yield* Effect.flip(live.from(first))
            assert(redirectError5.reason._tag === "RedirectUnavailable")
            assert.strictEqual(redirectError5.reason.why, "targetClosed")
          })),
        timeout
      )

      it.effect(
        "ends the redirect chain at a redirect status the browser doesn't follow",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* fixture(() => "")
            const page = yield* SharedContext.newPage
            const links = yield* NetworkRequest.redirects(page)
            const sent = yield* NetworkRequest.next(page, { url: `${origin}/redirect-unfollowed` })
            yield* page.goto(`${origin}/redirect-unfollowed`, { waitUntil: "load" })
            const request = yield* sent
            const hop = Option.getOrThrow(Handles.page(page).runtime.model.hop(request.hop))
            // The model's completion signal avoids depending on response-body collection to test links.
            yield* Deferred.await(hop.end).pipe(Effect.timeout("5 seconds"))
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => document.head.innerHTML),
              "<title>unfollowed</title>"
            )
            assert.isTrue(Option.isNone(yield* links.from(request!)))
            assert.isTrue(Option.isNone(yield* links.to(request!)))
          })),
        timeout
      )

      it.effect(
        "collects a terminal redirect body or refuses it explicitly",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* fixture(() => "")
            const page = yield* SharedContext.newPage
            const response = yield* NetworkResponse.next(page, {
              url: `${origin}/redirect-unfollowed`,
              status: 302,
              body: (message) => message.text
            })
            yield* page.goto(`${origin}/redirect-unfollowed`)
            if (yield* supports("network.responseBody.terminalRedirect")) {
              assert.strictEqual((yield* response).body, "<title>unfollowed</title>")
            } else {
              const error = yield* Effect.flip(response)
              assert.strictEqual(error._tag, "ResponseError")
              if (error._tag === "ResponseError") {
                assert.deepStrictEqual(
                  error.reason,
                  new Reason.Unsupported({
                    capability: "network.responseBody.terminalRedirect",
                    backend: "firefox",
                    hint:
                      "Firefox does not answer network.getData for a terminal response with status 301, 302, 303, 307, or 308 without a Location header"
                  })
                )
              }
            }
          })),
        timeout
      )

      it.effect(
        "collects the body of a 3xx status that isn't a redirect",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* fixture(() => "")
            const page = yield* SharedContext.newPage
            const response = yield* NetworkResponse.next(page, {
              url: `${origin}/multiple-choices`,
              status: 300,
              body: (message) => message.text
            })
            yield* page.goto(`${origin}/multiple-choices`)
            assert.strictEqual((yield* response).body, "<title>choices</title>")
          })),
        timeout
      )

      it.effect(
        "ends manual redirects using the browser completion evidence",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, url } = yield* fixture(() => "<title>fetch redirects</title>")
            const page = yield* SharedContext.newPage
            const links = yield* NetworkRequest.redirects(page)
            yield* page.goto(url)
            const followed = yield* NetworkRequest.next(page, { url: `${origin}/redirect` })
            const successor = yield* NetworkRequest.next(page, { url: `${origin}/landed` })
            yield* page.evaluateInMainWorld(async () => {
              await (await fetch("/redirect")).text()
            })
            yield* successor
            assert.isTrue(Option.isSome(yield* links.to(yield* followed)))
            const manual = yield* NetworkRequest.next(page, { url: `${origin}/redirect` })
            const type = yield* page.evaluateInMainWorld(async () =>
              (await fetch("/redirect", { redirect: "manual" })).type
            )
            assert.strictEqual(type, "opaqueredirect")
            // Flush earlier protocol events through an explicit browser command, without a delay or retry.
            yield* page.evaluateInMainWorld(() => undefined)
            const request = yield* manual
            const hop = Option.getOrThrow(Handles.page(page).runtime.model.hop(request.hop))
            yield* Deferred.await(hop.end).pipe(Effect.timeout("5 seconds"))
            const outcome = yield* links.to(request).pipe(Effect.result)
            // Nothing proves a manual fetch's chain ended: it reads as the observed attempt or as unknown, never `None`
            if (outcome._tag === "Failure") {
              assert(outcome.failure.reason._tag === "RedirectUnknown")
              assert.strictEqual(outcome.failure.reason.why, "completedRedirect")
            } else {
              assert.isTrue(Option.isSome(outcome.success))
            }
            const next = yield* links.to(request).pipe(
              Effect.catchReason("RequestError", "RedirectUnknown", () => Effect.succeedNone)
            )
            if (Option.isSome(next)) {
              // Chromium reports a successor attempt, also exposed by Playwright, then cancels it.
              const attempt = Option.getOrThrow(Handles.page(page).runtime.model.hop(next.value.hop))
              const end = yield* Deferred.await(attempt.end).pipe(Effect.timeout("5 seconds"))
              assert.strictEqual(end._tag, "Failed")
              if (end._tag === "Failed") assert.isTrue(end.canceled)
              assert.isTrue(Option.isNone(yield* links.to(next.value)))
            }
          })),
        timeout
      )

      it.effect("says a redirect hop has no body, and filters responses by status", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => button("Go", "fetch('/redirect')"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const hop = yield* NetworkResponse.next(page, {
              url: `${origin}/redirect`,
              body: (message) => message.text
            })
            const landed = yield* NetworkResponse.next(page, { url: `${origin}/landed`, status: 200 })
            yield* page.getByText("Go").click()
            const error = yield* hop.pipe(Effect.flip)
            assert(NetworkResponse.isResponseError(error), String(error))
            assert(error.reason._tag === "BodyUnavailable")
            assert.strictEqual(error.reason.why, "redirect")
            assert.strictEqual((yield* landed).status, 200)
          }))
        }), timeout)

      it.effect(
        "reports a dedicated worker's script response, with its body, on the page that started it",
        () =>
          Effect.gen(function*() {
            const { origin, url } = yield* fixture(() => button("Work", "window.worker = new Worker('/worker.js')"))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const script = yield* NetworkResponse.next(page, {
                url: `${origin}/worker.js`,
                body: (message) => message.text
              }).pipe(Deadline.within("5 seconds"))
              yield* page.getByText("Work").click()
              const response = yield* script
              assert.strictEqual(response.status, 200)
              assert.strictEqual(response.body, `console.log("from the worker"); postMessage("ready")`)
            }))
          }),
        timeout
      )

      it.effect("reports the response a dedicated worker's redirected script lands on", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() =>
            button("Work", "window.worker = new Worker('/redirect-to?to=/worker.js')")
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const hop = yield* NetworkResponse.next(page, { url: `${origin}/redirect-to?to=/worker.js` })
              .pipe(Deadline.within("5 seconds"))
            const landed = yield* NetworkResponse.next(page, { url: `${origin}/worker.js` })
              .pipe(Deadline.within("5 seconds"))
            yield* page.getByText("Work").click()
            assert.strictEqual((yield* hop).status, 302)
            assert.strictEqual((yield* landed).status, 200)
          }))
        }), timeout)

      it.effect(
        "reads a dedicated worker's script body after the worker closes, except on Chromium, which evicts it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              button("Work", "window.worker = new Worker('/worker.js')") +
              button("Stop", "window.worker.terminate()")
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const started = yield* BrowserWorker.next(page)
            const script = yield* NetworkResponse.next(page, {
              url: `${origin}/worker.js`,
              body: "stream"
            }).pipe(Deadline.within("5 seconds"))
            yield* page.getByText("Work").click()
            const response = yield* script
            const worker = yield* started
            const hop = Option.getOrThrow(Handles.page(page).runtime.model.hop(response.hop))
            yield* Deferred.await(hop.end).pipe(Effect.timeout("5 seconds"))
            yield* page.getByText("Stop").click()
            yield* worker.closed
            const read = yield* response.body.pipe(Stream.runCollect, Deadline.within("5 seconds"), Effect.exit)
            if (name === "Chromium") {
              // Chromium discards the script's body with the worker's session; the page's doesn't keep it
              const error = yield* Effect.flip(read)
              assert.strictEqual(error._tag, "ResponseError")
              if (error._tag === "ResponseError") {
                assert.deepInclude(error.reason, { _tag: "BodyUnavailable", why: "evicted" })
              }
            } else {
              assert.strictEqual(
                new TextDecoder().decode(Buffer.concat(Array.from(yield* read))),
                `console.log("from the worker"); postMessage("ready")`
              )
            }
          })),
        timeout
      )

      it.effect(
        "reports every hop of a dedicated worker's multi-hop script redirect",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const second = "/redirect-to?to=/worker.js"
            const first = `/redirect-to?to=${encodeURIComponent(second)}`
            const { origin, url } = yield* fixture(() => button("Work", `window.worker = new Worker('${first}')`))
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const links = yield* NetworkRequest.redirects(page)
            const initial = yield* NetworkRequest.next(page, { url: `${origin}${first}` })
            const landed = yield* NetworkResponse.next(page, {
              url: `${origin}/worker.js`,
              body: (message) => message.text
            }).pipe(Deadline.within("5 seconds"))
            yield* page.getByText("Work").click()
            assert.strictEqual((yield* landed).status, 200)
            const firstRequest = yield* initial
            const secondRequest = Option.getOrThrow(yield* links.to(firstRequest))
            assert.strictEqual(secondRequest.url, `${origin}${second}`)
            const lastRequest = Option.getOrThrow(yield* links.to(secondRequest))
            assert.strictEqual(lastRequest.url, `${origin}/worker.js`)
            assert.isTrue(Option.isNone(yield* links.to(lastRequest)))
          })),
        timeout
      )

      it.effect(
        "reports a dedicated worker's redirect back to the same script URL",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              button(
                "Work",
                "window.worker = new Worker('/redirect-worker-repeat.js'); window.worker.onmessage = () => document.title = 'ready'"
              )
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            // Chromium reports a dedicated worker's script response on its own CDP session, independent of the page
            // session that answers `Expect.toHaveTitle`, so await the landed response before reading history.
            const landed = yield* NetworkResponse.next(page, {
              url: `${origin}/redirect-worker-repeat.js`,
              status: 200
            }).pipe(Deadline.within("5 seconds"))
            yield* page.getByText("Work").click()
            yield* page.pipe(Expect.toHaveTitle("ready"))
            yield* landed
            const responses = yield* NetworkResponse.history(page, { url: `${origin}/redirect-worker-repeat.js` })
            assert.deepStrictEqual(responses.entries.map((response) => response.status), [302, 200])
          })),
        timeout
      )

      it.effect(
        "does not invent a redirect for a worker script's 300 response",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              button(
                "Work",
                "const worker = new Worker('/worker-choices.js'); worker.onerror = () => document.title = 'blocked'"
              )
            )
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            // Chromium reports a dedicated worker's script response on its own CDP session, independent of the page
            // session that answers `Expect.toHaveTitle`, so await the response before reading history.
            const answered = yield* NetworkResponse.next(page, {
              url: `${origin}/worker-choices.js`,
              status: 300
            }).pipe(Deadline.within("5 seconds"))
            yield* page.getByText("Work").click()
            yield* page.pipe(Expect.toHaveTitle("blocked"))
            yield* answered
            const responses = yield* NetworkResponse.history(page, { url: `${origin}/worker-choices.js` })
            assert.deepStrictEqual(responses.entries.map((response) => response.status), [300])
            const requests = yield* NetworkRequest.history(page, { url: `${origin}/worker-choices.js` })
            assert.strictEqual(requests.entries.length, 1)
          })),
        timeout
      )

      // Stock WebKit reports no response for the redirect a blocked worker script took
      if (name !== "WebKit") {
        it.effect(
          "ends a dedicated worker's redirect hop when its cross-origin script is blocked",
          () =>
            Effect.scoped(Effect.gen(function*() {
              const { origin } = yield* fixture(() => "")
              const foreign = origin.replace("127.0.0.1", "localhost")
              const first = `/redirect-to?to=${encodeURIComponent(`${foreign}/worker.js`)}`
              const page = yield* SharedContext.newPage
              yield* page.goto(
                fixtureUrl(
                  origin,
                  button(
                    "Work",
                    `const worker = new Worker('${first}'); worker.onerror = () => document.title = 'blocked'`
                  )
                )
              )
              const initial = yield* NetworkRequest.next(page, { url: `${origin}${first}` })
              const redirect = yield* NetworkResponse.next(page, { url: `${origin}${first}` })
                .pipe(Deadline.within("5 seconds"))
              yield* page.getByText("Work").click()
              yield* page.pipe(Expect.toHaveTitle("blocked"))
              const request = yield* initial
              const hop = Option.getOrThrow(Handles.page(page).runtime.model.hop(request.hop))
              yield* Deferred.await(hop.end).pipe(Effect.timeout("5 seconds"))
              assert.strictEqual((yield* redirect).status, 302)
            })),
          timeout
        )
      }

      it.effect(
        "attributes a dedicated worker's script and fetch in an out-of-process iframe",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { origin } = yield* fixture(() => "")
            const foreign = origin.replace("127.0.0.1", "localhost")
            const page = yield* SharedContext.newPage
            yield* page.goto(fixtureUrl(origin, "<title>parent</title>"))
            const script = yield* NetworkResponse.next(page, {
              url: `${foreign}/fetching-worker.js`,
              body: (message) => message.text
            }).pipe(Deadline.within("5 seconds"))
            const fetched = yield* NetworkResponse.next(page, { url: `${foreign}/json?from=worker` })
              .pipe(Deadline.within("5 seconds"))
            yield* page.evaluateInMainWorld((url) => {
              const frame = document.createElement("iframe")
              frame.src = url
              document.body.append(frame)
            }, fixtureUrl(foreign, "<script>new Worker(\"/fetching-worker.js\")</script>"))
            assert.strictEqual((yield* script).status, 200)
            assert.strictEqual((yield* fetched).status, 200)
          })),
        timeout
      )

      it.effect("says at once that an event stream's body never finishes", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => button("Listen", "window.source = new EventSource('/events')"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const stream = yield* NetworkResponse.next(page, {
              url: `${origin}/events`,
              body: (message) => message.text
            })
            yield* page.getByText("Listen").click()
            // Well within the deadline, which a wait for the body's end would have used up (QUIRKS.md, Q40)
            const error = yield* stream.pipe(Effect.flip, Deadline.within("5 seconds"))
            assert(NetworkResponse.isResponseError(error), String(error))
            assert(error.reason._tag === "BodyUnavailable")
            assert.strictEqual(error.reason.why, "streaming")
          }))
        }), timeout)

      it.effect("fails a read whose filter doesn't compile, as a subscription would", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => "<p>nothing</p>")
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            const reads: ReadonlyArray<Effect.Effect<unknown, Subscription.SubscriptionError>> = [
              NetworkRequest.history(page, { url: "https://example.com/:id(" }),
              PageNavigation.history(page, { url: "https://example.com/:id(" })
            ]
            for (const read of reads) {
              const error = yield* Effect.flip(read)
              assert(Subscription.isSubscriptionError(error), String(error))
              assert.strictEqual(error.reason._tag, "InvalidInput")
            }
          }))
        }), timeout)

      // ── BrowserWorker ──

      it.effect(
        "hands out a page's worker, evaluates and holds handles in it where the backend can, and sees it end",
        () =>
          Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              button("Start", "window.worker = new Worker('/worker.js')") + button("Stop", "window.worker.terminate()")
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const started = yield* BrowserWorker.next(page)
              yield* page.getByText("Start").click()
              const worker = yield* started
              assert.deepStrictEqual([worker.kind, worker.url], ["dedicated", `${origin}/worker.js`])
              assert.isTrue((yield* page.workers).includes(worker))
              assert.isTrue((yield* page.context.workers).includes(worker))
              const evaluated = worker.evaluate((n: number) => [self.location.pathname, n * 2, new Map([["a", 1]])], 21)
              const held = worker.evaluateHandle(() => self)
              if (!(yield* supports("workers.evaluate"))) {
                for (const refused of [Effect.asVoid(evaluated), Effect.asVoid(held)]) {
                  const error = yield* Effect.flip(refused)
                  assert(BrowserWorker.isBrowserWorkerError(error), String(error))
                  assert.deepInclude(error.reason, { _tag: "Unsupported", capability: "workers.evaluate" })
                }
                yield* page.getByText("Stop").click()
                assert.strictEqual((yield* worker.closed)._tag, "RealmDestroyed")
                return
              }
              assert.deepStrictEqual(yield* evaluated, ["/worker.js", 42, new Map([["a", 1]])])
              // A handle in the worker's realm crosses into its calls as itself, and ends with the worker
              const global = yield* held
              assert.strictEqual(global.realm, worker.realm)
              assert.strictEqual(yield* global.evaluate((scope) => scope.location.pathname), "/worker.js")
              const doubled = yield* worker.evaluateHandle((n: number) => ({ n: n * 2 }), 21)
              assert.strictEqual(yield* worker.evaluate((value) => value.n, doubled as unknown as { n: number }), 42)
              yield* page.getByText("Stop").click()
              assert.strictEqual((yield* worker.closed)._tag, "RealmDestroyed")
              assert.deepStrictEqual(yield* page.workers, [])
              const gone = yield* Effect.flip(global.evaluate((scope) => scope.location.pathname))
              assert.strictEqual(gone._tag, "TargetGone", String(gone))
              const ended = yield* Effect.flip(worker.evaluateHandle(() => self))
              assert.strictEqual(ended._tag, "TargetGone", String(ended))
            }))
          }),
        timeout
      )

      it.effect(
        "ends a running dedicated worker with its page's reason when the page is closed",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const { url } = yield* fixture(() => "<script>window.worker = new Worker('/worker.js')</script>")
            const page = yield* SharedContext.newPage
            const started = yield* BrowserWorker.next(page)
            yield* page.goto(url)
            const worker = yield* started
            yield* page.close({ reason: "The checkout finished" })
            const closed = yield* worker.closed
            assert.deepInclude(closed, { _tag: "PageClosed", by: "command", reason: "The checkout finished" })
          })),
        timeout
      )

      it.effect(
        "hands out a worker that a page's worker starts, and evaluates and hears it",
        () =>
          Effect.gen(function*() {
            const { origin, url } = yield* fixture(() =>
              button("Start", "window.worker = new Worker('/nesting-worker.js')")
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url)
              const outerStarted = yield* BrowserWorker.next(page, { url: `${origin}/nesting-worker.js` })
              const nestedStarted = yield* BrowserWorker.next(page, { url: `${origin}/worker.js` })
              const logged = yield* ConsoleMessage.next(page.context, { text: "from the worker" })
              yield* page.getByText("Start").click()
              const outer = yield* outerStarted
              const nested = yield* nestedStarted
              assert.deepStrictEqual([nested.kind, nested.url], ["dedicated", `${origin}/worker.js`])
              const listed = yield* page.workers
              assert.isTrue(listed.includes(outer), "the page's own worker")
              assert.isTrue(listed.includes(nested), "the worker its worker started")
              const message = yield* logged
              // Firefox attributes a dedicated worker's console to its page (its `console` capability)
              assert.strictEqual(message.origin._tag, name === "Firefox" ? "Page" : "Worker")
              if (yield* supports("workers.evaluate")) {
                assert.strictEqual(yield* nested.evaluate(() => self.location.pathname), "/worker.js")
              }
            }))
          }),
        timeout
      )

      for (const [where, target] of [["another site", "crossSite"], ["the same origin", "origin"]] as const) {
        it.effect(
          `sees a page's dedicated worker end by the time goto to ${where} returns`,
          () =>
            Effect.gen(function*() {
              const served = yield* site
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const started = yield* BrowserWorker.next(page)
                yield* page.goto(fixtureUrl(served.origin, "<script>window.worker = new Worker('/worker.js')</script>"))
                const worker = yield* started
                const ended = yield* Deferred.make<Target.CloseReason>()
                yield* Effect.forkScoped(Effect.flatMap(worker.closed, (reason) => Deferred.succeed(ended, reason)))
                yield* page.goto(fixtureUrl(served[target], "<p>next</p>"))
                yield* Effect.yieldNow
                const now = { listed: (yield* page.workers).length, closed: yield* Deferred.isDone(ended) }
                yield* Effect.sleep("1 second")
                const later = { listed: (yield* page.workers).length, closed: yield* Deferred.isDone(ended) }
                assert.deepStrictEqual(now, { listed: 0, closed: true }, `a second later: ${JSON.stringify(later)}`)
                if (yield* supports("workers.evaluate")) {
                  const gone = yield* Effect.flip(worker.evaluate(() => 42))
                  assert.strictEqual(gone._tag, "TargetGone", String(gone))
                }
              }))
            }),
          timeout
        )
      }

      if (name === "Chromium" || name === "Firefox") {
        it.effect(
          "lists the dedicated worker of a page restored from the back/forward cache",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const script =
                "self.onmessage = ({ data }) => { self.count += data; self.postMessage(self.count) }; self.count = 0"
              const workerUrl = `/script?js=${encodeURIComponent(script)}`
              const page = yield* SharedContext.newPage
              const started = yield* BrowserWorker.next(page)
              yield* page.goto(
                fixtureUrl(origin, `<script>window.worker = new Worker(${JSON.stringify(workerUrl)})</script>`)
              )
              const worker = yield* started
              const count = yield* page.evaluateInMainWorld(() => {
                const worker = Reflect.get(window, "worker") as Worker
                return new Promise<number>((resolve) => {
                  worker.addEventListener("message", (event: MessageEvent<number>) => resolve(event.data), {
                    once: true
                  })
                  worker.postMessage(42)
                })
              })
              assert.strictEqual(count, 42)
              const intervening = yield* BrowserWorker.next(page)
              const replyUrl = `/script?js=${encodeURIComponent("self.onmessage = () => self.postMessage(0)")}`
              yield* leaveFromPage(
                page,
                fixtureUrl(origin, `<script>window.other = new Worker(${JSON.stringify(replyUrl)})</script>`)
              )
              const other = yield* intervening
              const closed = yield* worker.closed
              // Firefox may not keep a page left while its worker is still loading, which the page going forward needs
              yield* page.evaluateInMainWorld(() => {
                const other = Reflect.get(window, "other") as Worker
                return new Promise<number>((resolve) => {
                  other.addEventListener("message", (event: MessageEvent<number>) => resolve(event.data), {
                    once: true
                  })
                  other.postMessage(0)
                })
              })

              const back = yield* page.back()
              assert.strictEqual(Option.getOrThrow(back)._tag, "Restored")
              const workers = yield* page.workers
              assert.lengthOf(workers, 1, "the restored page lists only its dedicated worker")
              assert.deepStrictEqual(yield* worker.closed, closed)
              const restored = workers[0]!
              assert.strictEqual(restored.url, worker.url)
              assert.notStrictEqual(restored.realm, worker.realm)
              if (yield* supports("workers.evaluate")) {
                const gone = yield* Effect.flip(worker.evaluate(() => Reflect.get(self, "count")))
                assert.strictEqual(gone._tag, "TargetGone", String(gone))
                assert.strictEqual(yield* restored.evaluate(() => Reflect.get(self, "count")), 42)
              }
              assert.strictEqual((yield* other.closed)._tag, "RealmDestroyed")
              const forward = yield* page.forward()
              assert.strictEqual(Option.getOrThrow(forward)._tag, "Restored")
              const forwarded = yield* page.workers
              assert.deepStrictEqual(forwarded.map((worker) => worker.url), [other.url])
              assert.notStrictEqual(forwarded[0]!.realm, other.realm)
            }),
          timeout
        )
      }

      if (name === "Chromium") {
        it.effect(
          "restores a cross-site frame's dedicated worker and the worker it started",
          () =>
            Effect.gen(function*() {
              const { origin, crossSite } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.route("**/unused", () => Route.continue)
              const outerStarted = yield* BrowserWorker.next(page, { url: `${crossSite}/nesting-worker.js` })
              const innerStarted = yield* BrowserWorker.next(page, { url: `${crossSite}/worker.js` })
              const frame = fixtureUrl(crossSite, "<script>window.worker = new Worker('/nesting-worker.js')</script>")
              yield* page.goto(fixtureUrl(origin, `<iframe src="${frame}"></iframe>`))
              const outer = yield* outerStarted
              const inner = yield* innerStarted
              yield* inner.evaluate(() => Reflect.set(self, "count", 42))
              yield* page.goto(`${origin}/empty.html`)

              const back = yield* page.back()
              assert.strictEqual(Option.getOrThrow(back)._tag, "Restored")
              const workers = yield* page.workers
              assert.sameMembers(workers.map((worker) => worker.url), [outer.url, inner.url])
              const restored = workers.find((worker) => worker.url === inner.url)!
              assert.notStrictEqual(restored.realm, inner.realm)
              assert.strictEqual(yield* restored.evaluate(() => Reflect.get(self, "count")), 42)

              yield* page.goto(`${origin}/empty.html`)
              assert.deepStrictEqual((yield* page.workers).map((worker) => worker.url), [])
            }),
          timeout
        )
      }

      it.effect(
        "ends a cross-site frame's dedicated worker when the frame is removed",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const started = yield* BrowserWorker.next(page)
              const ran = yield* ConsoleMessage.next(page.context, { text: "from the worker" })
              const inner = fixtureUrl(served.crossSite, "<script>window.worker = new Worker('/worker.js')</script>")
              yield* page.goto(fixtureUrl(served.origin, `<iframe id="inner" src="${inner}"></iframe>`))
              const worker = yield* started
              yield* ran
              yield* page.evaluateInMainWorld(() => document.getElementById("inner")!.remove())
              const reason = yield* worker.closed.pipe(Effect.timeoutOption("3 seconds"))
              assert.deepStrictEqual(
                { listed: (yield* page.workers).length, closed: Option.isSome(reason) },
                { listed: 0, closed: true }
              )
            }))
          }),
        timeout
      )

      if (name === "Firefox") {
        it.effect("does not return a handle bound to a retired realm after a download", () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.setContent("<p>written in place</p>")
            const ready = yield* ConsoleMessage.next(page, { text: "waiting for download" })
            const pending = yield* Effect.forkScoped(
              page.evaluateHandleInMainWorld(() =>
                new Promise<number>((resolve) => {
                  window.addEventListener("finish", () => resolve(42), { once: true })
                  console.log("waiting for download")
                })
              ).pipe(Effect.result)
            )
            yield* ready
            yield* page.goto(`${origin}/download`, { accept: ["download"], waitUntil: "commit" })
            yield* page.evaluateInMainWorld(() => window.dispatchEvent(new Event("finish")))
            const result = yield* Fiber.join(pending)
            if (result._tag === "Failure") {
              assert.strictEqual(result.failure._tag, "TargetGone")
            } else {
              const read = yield* result.success.evaluate((value) => value).pipe(Effect.result)
              assert.strictEqual(read._tag, "Success", "the returned handle must still be usable")
              if (read._tag === "Success") assert.strictEqual(read.success, 42)
            }
          }), timeout)

        it.effect(
          "reports a pre-download exception once when later console traffic fills the replay history",
          () =>
            Effect.gen(function*() {
              const { origin } = yield* site
              const page = yield* SharedContext.newPage
              yield* page.setContent("<p>written in place</p>")
              const thrown = yield* UncaughtException.next(page, { message: "before console burst" })
              yield* page.evaluateInMainWorld(() => {
                setTimeout(() => {
                  throw new Error("before console burst")
                })
              })
              yield* thrown
              // Firefox still replays the exception after this many distinct console entries.
              yield* page.evaluateInMainWorld(() => {
                for (let i = 0; i < 2048; i++) console.log(i)
              })
              const history = UncaughtException.history(page, { message: "before console burst" })
              assert.strictEqual((yield* history).entries.length, 1)
              const download = yield* page.goto(`${origin}/download`, { accept: ["download"], waitUntil: "commit" })
              assert.strictEqual(download._tag, "BecameDownload")
              yield* page.evaluateInMainWorld(() => document.title)
              assert.strictEqual((yield* history).entries.length, 1)
            }),
          timeout
        )
      }

      // On Firefox, the download gives a page still in its initial about:blank a new realm for the same window
      it.effect("keeps a page's dedicated worker when goto becomes a download", () =>
        Effect.gen(function*() {
          const { origin } = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.setContent("<p>written in place</p>")
            const started = yield* BrowserWorker.next(page)
            yield* page.evaluateInMainWorld(() => {
              const source = new Blob(["onmessage = (event) => postMessage(event.data + 1)"])
              Object.assign(window, { worker: new Worker(URL.createObjectURL(source)) })
            })
            const worker = yield* started
            const ask = (slot: "worker" | "second", value: number) =>
              page.evaluateInMainWorld(({ slot, value }) =>
                new Promise<number>((resolve) => {
                  const target = (window as unknown as Record<string, Worker>)[slot]!
                  target.onmessage = (event) => resolve(event.data)
                  target.postMessage(value)
                }), { slot, value })
            assert.strictEqual(yield* ask("worker", 1), 2)
            const logged = yield* ConsoleMessage.next(page, { text: "before download" })
            const thrown = yield* UncaughtException.next(page, { message: "before download" })
            yield* page.evaluateInMainWorld(() => {
              console.log("before download")
              setTimeout(() => {
                throw new Error("before download")
              })
            })
            yield* logged
            yield* thrown
            const navigation = yield* page.goto(`${origin}/download`, { accept: ["download"] })
            assert.strictEqual(navigation._tag, "BecameDownload")
            assert.strictEqual(yield* ask("worker", 2), 3)
            const history = yield* ConsoleMessage.history(page, { text: "before download" })
            const errors = yield* UncaughtException.history(page, { message: "before download" })
            assert.deepStrictEqual(
              { messages: history.entries.length, exceptions: errors.entries.length },
              { messages: 1, exceptions: 1 }
            )
            assert.deepStrictEqual(yield* page.workers, [worker])
            const startedSecond = yield* BrowserWorker.next(page)
            yield* page.evaluateInMainWorld(() => {
              const source = new Blob(["onmessage = (event) => postMessage(event.data + 10)"])
              Object.assign(window, { second: new Worker(URL.createObjectURL(source)) })
            })
            const second = yield* startedSecond
            assert.strictEqual(yield* ask("worker", 3), 4)
            assert.strictEqual(yield* ask("second", 3), 13)
            const listed = yield* page.workers
            assert.strictEqual(listed.length, 2)
            assert.isTrue(listed.includes(worker), "the worker started before the download")
            assert.isTrue(listed.includes(second), "the worker started after the download")
            yield* page.goto(fixtureUrl(origin, "<p>next</p>"))
            assert.isEmpty(yield* page.workers)
            yield* worker.closed
            yield* second.closed
          }))
        }), timeout)

      it.effect("keeps the new document's worker through same-document navigation", () =>
        Effect.gen(function*() {
          const served = yield* site
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const url = fixtureUrl(served.origin, "<script>window.worker = new Worker('/worker.js')</script>")
            const started = yield* BrowserWorker.next(page)
            yield* page.goto(url)
            const old = yield* started
            const replaced = yield* BrowserWorker.next(page)
            yield* page.goto(url)
            const current = yield* replaced
            assert.deepStrictEqual(yield* page.workers, [current])
            yield* page.evaluateInMainWorld(() => {
              history.pushState(null, "", "#pushed")
              location.hash = "same-document"
            })
            assert.deepStrictEqual(yield* page.workers, [current])
            if (yield* supports("workers.evaluate")) {
              assert.strictEqual(yield* current.evaluate(() => 42), 42)
              assert.strictEqual((yield* Effect.flip(old.evaluate(() => 42)))._tag, "TargetGone")
            }
          }))
        }), timeout)

      it.effect("finds a context's service worker where the backend says whose it is", () =>
        Effect.gen(function*() {
          const { origin, url } = yield* fixture(() => button("Register", "navigator.serviceWorker.register('/sw.js')"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(url)
            const invalid = yield* BrowserWorker.next(page, { kind: "service" }).pipe(Effect.asVoid, Effect.flip)
            assert.strictEqual(invalid.reason._tag, "InvalidInput", "a page's workers are dedicated")
            if (name !== "Chromium") {
              const error = yield* BrowserWorker.next(page.context, { kind: "service" }).pipe(
                Effect.asVoid,
                Effect.flip
              )
              assert(error.reason._tag === "Unsupported", String(error))
              assert.strictEqual(error.reason.capability, "workers.service")
              return
            }
            const registered = yield* BrowserWorker.next(page.context, { kind: "service" })
            yield* page.getByText("Register").click()
            const worker = yield* registered
            assert.deepStrictEqual([worker.kind, worker.url], ["service", `${origin}/sw.js`])
          }))
        }), timeout)

      // ── NetworkConnection ──

      it.effect("reports a WebSocket, its frames and its close, where the backend can", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() =>
            button(
              "Open",
              "window.socket = new WebSocket('ws://' + location.host + '/ws'); socket.onopen = () => document.getElementById('state').textContent = 'connected'"
            ) + button("Send", "socket.send('ping')") + button("Close", "socket.close()") +
            `<p id="state">waiting</p>`
          )
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            if (name === "Firefox") {
              const reads: ReadonlyArray<Effect.Effect<unknown, Subscription.SubscriptionError, Scope.Scope>> = [
                NetworkConnection.next(page).pipe(Effect.asVoid),
                NetworkConnection.history(page)
              ]
              for (const read of reads) {
                const error = yield* Effect.flip(read)
                assert(error.reason._tag === "Unsupported", String(error))
                assert.strictEqual(error.reason.capability, "networkConnections")
              }
              return
            }
            const opened = yield* NetworkConnection.next(page, { kind: "webSocket" })
            yield* page.getByText("Open").click()
            const socket = yield* opened
            assert.strictEqual(socket.kind, "webSocket")
            assert.match(socket.url, /^ws:\/\/127\.0\.0\.1:\d+\/ws$/)
            const frames = yield* socket.frames
            const collected = yield* frames.pipe(Stream.take(2), Stream.runCollect, Effect.forkChild)
            yield* page.getByText("connected").pipe(Expect.toBeVisible)
            yield* page.getByText("Send").click()
            const [sent, received] = Array.from(yield* Fiber.join(collected))
            assert.deepStrictEqual([sent!.direction, sent!.payload], ["sent", { _tag: "Text", text: "ping" }])
            assert.deepStrictEqual(
              [received!.direction, received!.payload],
              ["received", {
                _tag: "Text",
                text: "ping"
              }]
            )
            yield* page.getByText("Close").click()
            assert.strictEqual((yield* socket.closed)._tag, "NetworkConnectionClosed")
          }))
        }), timeout)

      // Firefox's adapter lists no network connections, which the case above checks
      if (name !== "Firefox") {
        it.effect(
          "ends a WebSocket its page leaves open as it navigates",
          () =>
            Effect.gen(function*() {
              const { url } = yield* fixture(() =>
                button(
                  "Open",
                  "window.socket = new WebSocket('ws://' + location.host + '/ws'); socket.onopen = () => document.getElementById('state').textContent = 'connected'"
                ) + `<p id="state">waiting</p>`
              )
              yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                yield* page.goto(url, { waitUntil: "load" })
                const opened = yield* NetworkConnection.next(page, { kind: "webSocket" })
                yield* page.getByText("Open").click()
                const socket = yield* opened
                yield* page.getByText("connected").pipe(Expect.toBeVisible)
                yield* page.goto(`${url}&next`, { waitUntil: "load" })
                const reason = yield* socket.closed.pipe(Effect.timeoutOption("5 seconds"))
                assert.strictEqual(Option.getOrUndefined(reason)?._tag, "NetworkConnectionClosed")
              }))
            }),
          timeout
        )
      }

      // Chromium alone reports an EventSource as a connection
      if (name === "Chromium") {
        it.effect("ends an EventSource the page closes", () =>
          Effect.gen(function*() {
            const { url } = yield* fixture(() =>
              button(
                "Open",
                "window.source = new EventSource('/events'); source.onmessage = () => document.getElementById('state').textContent = 'connected'"
              ) + button("Close", "source.close()") + `<p id="state">waiting</p>`
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const opened = yield* NetworkConnection.next(page, { kind: "eventSource" })
              yield* page.getByText("Open").click()
              const source = yield* opened
              yield* page.getByText("connected").pipe(Expect.toBeVisible)
              yield* page.getByText("Close").click()
              const reason = yield* source.closed.pipe(Effect.timeoutOption("5 seconds"))
              assert.strictEqual(Option.getOrUndefined(reason)?._tag, "NetworkConnectionClosed")
            }))
          }), timeout)
      }

      it.effect(
        "ends a WebSocket whose handshake the server refuses as failed, where the backend can",
        () =>
          Effect.gen(function*() {
            if (name === "Firefox") return
            const { url } = yield* fixture(() =>
              button("Open", "window.socket = new WebSocket('ws://' + location.host + '/ws-refused')")
            )
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(url, { waitUntil: "load" })
              const opened = yield* NetworkConnection.next(page, { kind: "webSocket" })
              yield* page.getByText("Open").click()
              const socket = yield* opened
              const reason = yield* socket.closed
              assert(reason._tag === "NetworkConnectionFailed", reason._tag)
              // The browser's own message: Chromium names the status, WebKit only the refusal
              assert.match(
                reason.error,
                name === "Chromium" ? /response code: 400/ : /did not accept the WebSocket handshake/
              )
            }))
          }),
        timeout
      )

      it.effect("reports an EventSource's messages where the backend can", () =>
        Effect.gen(function*() {
          const { url } = yield* fixture(() => button("Listen", "window.source = new EventSource('/events')"))
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url)
            if (name !== "Chromium") {
              const error = yield* NetworkConnection.next(page, { kind: "eventSource" }).pipe(
                Effect.asVoid,
                Effect.flip
              )
              assert(error.reason._tag === "Unsupported", String(error))
              return
            }
            const opened = yield* NetworkConnection.next(page, { kind: "eventSource" })
            yield* page.getByText("Listen").click()
            const source = yield* opened
            const frames = yield* source.frames
            // Chromium reports the connection with its first message, so the frames from now on start at the second
            const [frame] = Array.from(yield* frames.pipe(Stream.take(1), Stream.runCollect))
            assert.deepStrictEqual(frame!.payload, { _tag: "Text", text: "two" })
          }))
        }), timeout)
    })
  })
