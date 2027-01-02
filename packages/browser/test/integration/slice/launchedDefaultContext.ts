/**
 * A launch's `defaultContext` options, through every backend's public API: one launch per backend, whose default
 * context is configured at launch. The rule: launch options reach the default context's startup page and the pages
 * opened in it later. Each option is sampled where the capability table says the backend has it; one it lacks is
 * left out of the launch, which would fail, and its absence checked against the table. A creation-only option the
 * backend can't set at launch is refused before the browser starts, so that case costs no launch. One more launch
 * shows the options for the browser's process: the environment it starts with, and where its temporary profile is.
 */
import { assert, describe, it, layer } from "@effect/vitest"
import { Browser, Deadline, Download, Expect, type Page, Popup, UserContext } from "@usestrider/browser"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as fs from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import type * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { status, supports } from "./capabilities.ts"

const timeout = 60_000

/** The options a backend's launch samples, as its capability table names them. */
export type Sampled =
  | "bypassCSP"
  | "interception.auth"
  | "downloads"
  | "acceptInsecureCerts"
  | "userContexts.proxy.credentials"

const sampledOptions: ReadonlyArray<Sampled> = [
  "bypassCSP",
  "interception.auth",
  "downloads",
  "acceptInsecureCerts",
  "userContexts.proxy.credentials"
]

class Site extends Context.Service<Site, {
  readonly origin: string
  readonly secure: string
  readonly downloads: string
  readonly sampled: ReadonlyArray<Sampled>
  readonly proxyServer: string
  /** The URLs the launch's proxy was asked for, in order. */
  readonly proxied: ReadonlyArray<string>
}>()("slice/launchedDefaultContext/Site") {}

const listen = <S extends net.Server>(server: S) =>
  Effect.acquireRelease(
    Effect.callback<S>((resume) => void server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))),
    (server) =>
      Effect.callback<void>((resume) => {
        ;(server as unknown as http.Server).closeAllConnections()
        server.close(() => resume(Effect.void))
      })
  ).pipe(Effect.map((server) => (server.address() as net.AddressInfo).port))

const page = (title: string) => `<title>${title}</title>`

/** A plain HTTP site: a page, one under a policy that forbids scripts, one behind Basic credentials, and a file. */
const plain = listen(http.createServer((request, response) => {
  if (request.url === "/csp") {
    response.writeHead(200, { "content-type": "text/html", "content-security-policy": "script-src 'none'" })
    response.end(`${page("blocked")}<script>document.title = "ran"</script>`)
  } else if (request.url === "/secret") {
    if (request.headers.authorization === `Basic ${Buffer.from("strider:secret").toString("base64")}`) {
      response.writeHead(200, { "content-type": "text/html" })
      response.end(page("authorized"))
    } else {
      response.writeHead(401, { "content-type": "text/html", "www-authenticate": `Basic realm="strider"` })
      response.end(page("unauthorized"))
    }
  } else if (request.url === "/download") {
    response.writeHead(200, { "content-type": "text/plain", "content-disposition": "attachment; filename=hello.txt" })
    response.end("hello, download")
  } else {
    response.writeHead(200, { "content-type": "text/html" })
    response.end(`${page("hello")}<p data-qa="greeting">hi</p><a href="/download" download>Export</a>`)
  }
}))

const certificate = (name: string) =>
  fs.readFileSync(path.join(import.meta.dirname, "../../fixtures/client-certificates", name))

/** An HTTPS site signed by a test CA no browser trusts. */
const secure = listen(https.createServer({ key: certificate("server-key.pem"), cert: certificate("server.pem") }, (
  _request,
  response
) => {
  response.writeHead(200, { "content-type": "text/html" })
  response.end(page("secure"))
}))

/**
 * A forward proxy that answers every request itself, recording the URL it was asked for. With `credentials`, it asks
 * for them first, as a proxy does, and records only requests that carry them.
 */
const proxy = (proxied: Array<string>, credentials: boolean) =>
  listen(http.createServer((request, response) => {
    if (
      credentials &&
      request.headers["proxy-authorization"] !== `Basic ${Buffer.from("proxy:secret").toString("base64")}`
    ) {
      response.writeHead(407, { "content-type": "text/html", "proxy-authenticate": `Basic realm="proxy"` })
      response.end(page("proxy unauthorized"))
      return
    }
    proxied.push(request.url ?? "")
    response.writeHead(200, { "content-type": "text/html" })
    response.end(page("proxied"))
  }))

const title = (page: Page.Page) => page.evaluateInMainWorld(() => document.title)

/** The title of `url` in `page`, or undefined if it didn't load. A commit can precede the body the title is in. */
const load = Effect.fnUntraced(function*(page: Page.Page, url: string) {
  const loaded = yield* page.goto(url, { waitUntil: "load" }).pipe(Effect.exit)
  return Exit.isFailure(loaded) ? undefined : yield* title(page)
})

/** What a launch sets of the browser's process, beside its default context. */
export interface ProcessOptions {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly temporaryDirectory?: string | undefined
  readonly args?: ReadonlyArray<string> | undefined
}

/**
 * @param launch The backend's launch layer, with these options as its `defaultContext`, and those of its process.
 * @param sampled The options this backend's launch sets; the rest are checked as absent from its capability table.
 */
export const launchedDefaultContext = (
  name: string,
  launch: (defaultContext: UserContext.Options, process?: ProcessOptions) => Layer.Layer<Browser.Browser, unknown>,
  sampled: ReadonlyArray<Sampled>
) =>
  describe(`${name} launched default context options`, () => {
    const options = (origin: string, downloads: string, proxyPort: number): UserContext.Options => ({
      // Every backend has this one, which Strider applies itself
      testIdAttribute: "data-qa",
      // And this one: relative URLs resolve against it
      baseURL: `${origin}/`,
      ...(sampled.includes("bypassCSP") ? { bypassCSP: true } : {}),
      ...(sampled.includes("interception.auth")
        ? { httpCredentials: { origin, username: "strider", password: Redacted.make("secret") } }
        : {}),
      ...(sampled.includes("downloads") ? { downloads: { directory: downloads } } : {}),
      ...(sampled.includes("acceptInsecureCerts") ? { acceptInsecureCerts: true } : {}),
      // Every launched backend takes a proxy; the sites listen on 127.0.0.1, which the bypass list keeps direct
      proxy: {
        server: `http://127.0.0.1:${proxyPort}`,
        bypass: ["bypassed.test", "127.0.0.1"],
        ...(sampled.includes("userContexts.proxy.credentials")
          ? { credentials: { username: "proxy", password: Redacted.make("secret") } }
          : {})
      }
    })
    const backend = Layer.unwrap(Effect.gen(function*() {
      const origin = `http://127.0.0.1:${yield* plain}`
      const secureOrigin = `https://127.0.0.1:${yield* secure}`
      const downloads = yield* Effect.acquireRelease(
        Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "strider-launch-downloads-"))),
        (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
      )
      const proxied: Array<string> = []
      const proxyPort = yield* proxy(proxied, sampled.includes("userContexts.proxy.credentials"))
      return Layer.merge(
        launch(options(origin, downloads, proxyPort)),
        Layer.succeed(Site)({
          origin,
          secure: secureOrigin,
          downloads,
          sampled,
          proxied,
          proxyServer: `http://127.0.0.1:${proxyPort}`
        })
      )
    }))

    layer(backend, { excludeTestServices: true, timeout })((it) => {
      it.effect(
        "applies them to the startup page and to pages opened in the default context later",
        () =>
          Effect.gen(function*() {
            const site = yield* Site
            for (const option of sampledOptions) {
              // A backend that has the option samples it, and one that lacks it leaves it out
              assert.strictEqual(yield* supports(option), site.sampled.includes(option), option)
            }
            const context = yield* (yield* Browser.Browser).defaultContext.control
            const [startup] = yield* context.pages.waitFor((pages) => pages.length > 0)
            const opened = yield* context.newPage
            for (const each of [startup!, opened]) {
              assert.strictEqual(yield* load(each, `${site.origin}/`), "hello")
              assert.strictEqual(yield* load(each, "/"), "hello")
              assert.strictEqual(yield* each.getByTestId("greeting").readText, "hi")
              if (site.sampled.includes("bypassCSP")) {
                assert.strictEqual(yield* load(each, `${site.origin}/csp`), "ran")
              }
              if (site.sampled.includes("interception.auth")) {
                assert.strictEqual(yield* load(each, `${site.origin}/secret`), "authorized")
              }
              if (site.sampled.includes("acceptInsecureCerts")) {
                assert.strictEqual(yield* load(each, `${site.secure}/`), "secure")
              }
            }
            if (yield* supports("popups.opener")) {
              yield* opened.goto(`${site.origin}/`, { waitUntil: "load" })
              const popup = yield* Popup.next(opened)
              yield* opened.evaluateInMainWorld((url) => {
                const link = document.createElement("a")
                link.href = url
                link.target = "_blank"
                link.rel = "opener"
                link.textContent = "Secure popup"
                document.body.append(link)
              }, `${site.secure}/`)
              yield* opened.getByRole("link", { name: "Secure popup" }).click()
              const child = yield* popup
              yield* child.pipe(Expect.toHaveTitle("secure"))
            }
            // A context of its own keeps the browser's defaults
            const other = yield* Browser.newPage()
            if (site.sampled.includes("bypassCSP")) {
              assert.strictEqual(yield* load(other, `${site.origin}/csp`), "blocked")
            }
            if (site.sampled.includes("acceptInsecureCerts")) {
              assert.isUndefined(yield* load(other, `${site.secure}/`))
            }
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("writes the default context's downloads to the directory it names", () =>
        Effect.gen(function*() {
          const site = yield* Site
          if (!site.sampled.includes("downloads")) {
            return
          }
          const context = yield* (yield* Browser.Browser).defaultContext.control
          const page = yield* context.newPage
          yield* page.goto(`${site.origin}/`)
          const download = yield* Download.next(page)
          yield* page.getByText("Export").click()
          const file = yield* download
          yield* file.finished
          const written = fs.readdirSync(site.downloads)
          assert.isAbove(written.length, 0)
          assert.include(
            written.map((each) => fs.readFileSync(path.join(site.downloads, each), "utf8")),
            "hello, download"
          )
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "sends the default context's requests through the launch's proxy, and no other context's",
        () =>
          Effect.gen(function*() {
            const site = yield* Site
            const context = yield* (yield* Browser.Browser).defaultContext.control
            const [startup] = yield* context.pages.waitFor((pages) => pages.length > 0)
            const opened = yield* context.newPage
            for (const each of [startup!, opened]) {
              const before = site.proxied.length
              assert.strictEqual(yield* load(each, "http://proxied.test/"), "proxied")
              assert.include(site.proxied.slice(before), "http://proxied.test/")
              // A link-local address isn't loopback, so it goes through the proxy too
              assert.strictEqual(
                yield* load(each, "http://169.254.3.4/link-local").pipe(Deadline.within("5 seconds")),
                "proxied"
              )
              assert.include(site.proxied.slice(before), "http://169.254.3.4/link-local")
              // Loopback goes through the proxy unless the bypass list names it
              assert.strictEqual(yield* load(each, "http://localhost/"), "proxied")
              assert.include(site.proxied.slice(before), "http://localhost/")
              // Bypassed hosts go direct: the first has no address, and the second is the site
              assert.isUndefined(yield* load(each, "http://bypassed.test/"))
              assert.strictEqual(yield* load(each, `${site.origin}/`), "hello")
            }
            // A context created without a proxy goes direct, as it would in a browser launched without one
            const other = yield* Browser.newPage()
            const before = site.proxied.length
            assert.isUndefined(yield* load(other, "http://proxied.test/"))
            assert.strictEqual(yield* load(other, `${site.origin}/`), "hello")
            assert.deepStrictEqual(site.proxied.slice(before), [])
            assert.notInclude(site.proxied.join(" "), "bypassed.test")
            assert.notInclude(site.proxied.join(" "), "127.0.0.1")
          }).pipe(Effect.scoped),
        timeout
      )

      it.effect("retains the launch proxy's credential binding for later contexts", () =>
        Effect.gen(function*() {
          if ((yield* status("userContexts.proxy.credentials")) !== "partial") {
            return
          }
          const site = yield* Site
          for (const password of ["different-proxy-password", undefined]) {
            const error = yield* Browser.newContext({
              proxy: {
                server: site.proxyServer,
                ...(password === undefined ? {} : {
                  credentials: { username: "proxy", password: Redacted.make(password) }
                })
              }
            }).pipe(Effect.flip)
            assert(UserContext.isUserContextError(error) && error.reason._tag === "Unsupported")
            assert.strictEqual(error.reason.capability, "userContexts.proxy.credentials.isolation")
          }
          // Matching credentials remain usable after the conflicting creations were refused.
          const page = yield* Browser.newPage({
            proxy: {
              server: site.proxyServer,
              credentials: { username: "proxy", password: Redacted.make("secret") }
            }
          })
          assert.strictEqual(yield* load(page, "http://proxied.test/"), "proxied")
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "starts the browser with the environment given, and its temporary profile in the directory named",
        () =>
          Effect.gen(function*() {
            const site = yield* Site
            const temporaryDirectory = yield* Effect.acquireRelease(
              Effect.sync(() => fs.mkdtempSync(path.join(os.tmpdir(), "strider-launch-profiles-"))),
              (directory) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
            )
            // The whole environment, with a time zone the suite's own launches don't have
            const env = { ...globalThis.process.env, TZ: "Asia/Tokyo" }
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Layer.build(launch({}, { env, temporaryDirectory }))
              const page = yield* Effect.provide(Browser.newPage(), context)
              yield* page.goto(`${site.origin}/`, { waitUntil: "load" })
              assert.strictEqual(
                yield* page.evaluateInMainWorld(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
                "Asia/Tokyo"
              )
              const profiles = fs.readdirSync(temporaryDirectory)
              assert.isAbove(profiles.length, 0)
              for (const profile of profiles) assert.match(profile, /^strider-(chromium|firefox|webkit)-/)
            }))
            // Deleted once the browser exits
            assert.deepStrictEqual(fs.readdirSync(temporaryDirectory), [])
          }).pipe(Effect.scoped),
        timeout
      )
    })

    it.effect(
      "opens a URL among the launch's arguments as the browser's first tab, and no other",
      () =>
        Effect.gen(function*() {
          const origin = `http://127.0.0.1:${yield* plain}`
          const context = yield* Layer.build(launch({}, { args: [`${origin}/`] }))
          const browser = yield* Effect.provide(Browser.Browser, context)
          const url = `${origin}/`
          // Every tab the launch opens is listed by the time it's connected, and one of them loads the page
          const listed = yield* browser.pages.waitFor((pages) => pages.length > 0)
          yield* Effect.raceAll(listed.map((page) => page.url.waitFor((loaded) => loaded === url)))
          assert.deepStrictEqual(yield* Effect.forEach(yield* browser.pages, (page) => page.url), [url])
        }).pipe(Effect.scoped),
      timeout
    )

    it.effect(
      "closes every page of the launch, its startup page included, and opens and drives a new one",
      () =>
        Effect.gen(function*() {
          const origin = `http://127.0.0.1:${yield* plain}`
          const context = yield* Layer.build(launch({}))
          yield* Effect.gen(function*() {
            const browser = yield* Browser.Browser
            const defaultContext = yield* browser.defaultContext.control
            yield* defaultContext.pages.waitFor((pages) => pages.length > 0)
            // Every page the browser has: the startup page is its only tab, so closing it closes the last one
            for (const page of yield* defaultContext.pages) {
              yield* page.close()
              assert.strictEqual(
                yield* page.closed.pipe(Effect.map((reason) => reason._tag)),
                "PageClosed"
              )
            }
            assert.deepStrictEqual(yield* browser.pages, [])
            const page = yield* Browser.newPage()
            assert.strictEqual(yield* load(page, `${origin}/`), "hello")
            assert.strictEqual(yield* page.getByText("hi").readText, "hi")
          }).pipe(Effect.provide(context))
        }).pipe(Effect.scoped),
      timeout
    )

    it.effect("refuses a creation-only option the backend can't set at launch", () =>
      Effect.gen(function*() {
        const error = yield* Layer.build(launch({ requestTiming: true })).pipe(Effect.flip)
        assert(UserContext.isUserContextError(error), String(error))
        assert.strictEqual(error.reason._tag, "Unsupported")
        assert.deepInclude(error.reason, { capability: "network.timing" })
      }).pipe(Effect.scoped), timeout)
  })
