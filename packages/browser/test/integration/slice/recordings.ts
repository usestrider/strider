/**
 * Recordings on every backend's layer: a HAR with its timings, bodies, statuses and redactions, as
 * one file or a zip with the bodies beside it; and a trace whose steps nest in the program's spans, with
 * screenshots, console messages, exceptions, network entries and screencast frames; the bodies
 * requests sent and the headers they were sent with; and a HAR replayed as a route.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { assert, describe, layer } from "@effect/vitest"
import {
  Browser,
  Capability,
  Condition,
  ConsoleMessage,
  Deadline,
  Diagnostics,
  Dialog,
  Expect,
  Har,
  NetworkConnection,
  NetworkRequest,
  NetworkRequestEnd,
  NetworkResponse,
  Operation,
  Page,
  PageLifecycle,
  PageNavigation,
  Route,
  Trace
} from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Fiber from "effect/Fiber"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { gzipSync } from "node:zlib"
import { LocatorImpl } from "../../../src/internal/locator.ts"
import { site } from "../adapter/harness.ts"
import { fullySupports, keepsCutOffDocumentBody, reportsBlockedRequests, status, supports } from "./capabilities.ts"
import { navigationFailure } from "./navigationFailure.ts"
import { serve } from "./responseSecurity.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

/** A page on the local site, showing `html`. */
const fixture = Effect.fnUntraced(function*(html: string) {
  const served = yield* site
  return `${served.origin}/fixture?html=${encodeURIComponent(html)}`
})

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), "strider-recordings-"))

/** A zip's entries, as bytes. */
const unzip = (file: string) =>
  Stream.make(new Uint8Array(fs.readFileSync(file))).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.runCollect(entry.body).pipe(Effect.map((chunks) => {
        const all = Array.from(chunks)
        const bytes = new Uint8Array(all.reduce((size, chunk) => size + chunk.length, 0))
        let at = 0
        for (const chunk of all) {
          bytes.set(chunk, at)
          at += chunk.length
        }
        return [entry.header.path, bytes] as const
      }))
    ),
    Stream.runCollect,
    Effect.map((entries) => new Map(entries))
  )

const text = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes)

// A frame's snapshots, expanded as the trace viewer reads them: a reference `[[capturesAgo, index]]` is the node at
// `index`, counting text and elements in post-order, of the frame's snapshot that many before, read in that one
const nodesOf = (snapshot: Record<string, any>): Array<unknown> => {
  const nodes: Array<unknown> = []
  const visit = (node: unknown) => {
    if (typeof node === "string") nodes.push(node)
    else if (Array.isArray(node) && typeof node[0] === "string") {
      for (const child of node.slice(2)) visit(child)
      nodes.push(node)
    }
  }
  visit(snapshot.html)
  return nodes
}
const expand = (all: ReadonlyArray<Record<string, any>>, snapshot: Record<string, any>): any => {
  const frames = all.filter((each) => each.frameId === snapshot.frameId)
  const visit = (node: unknown, index: number): any => {
    if (typeof node === "string") return node
    const array = node as Array<any>
    if (Array.isArray(array[0])) {
      const [ago, at] = array[0] as [number, number]
      return visit(nodesOf(frames[index - ago]!)[at], index - ago)
    }
    const [name, attributes, ...children] = array
    return [name, attributes ?? {}, ...children.map((child) => visit(child, index))]
  }
  return visit(snapshot.html, frames.indexOf(snapshot))
}
const find = (node: any, matches: (node: any) => boolean): any => {
  if (!Array.isArray(node)) return undefined
  if (matches(node)) return node
  for (const child of node.slice(2)) {
    const found = find(child, matches)
    if (found !== undefined) return found
  }
  return undefined
}
const textOf = (node: any): string =>
  typeof node === "string" ? node : Array.isArray(node) ? node.slice(2).map(textOf).join("") : ""

const lines = (bytes: Uint8Array | undefined) =>
  text(bytes).trim().split("\n").filter((line) => line !== "").map((line) => JSON.parse(line))

// A button that fetches JSON with credentials of its own, and writes what came back
const fetcher = `<button>Fetch</button><p id="out">waiting</p>
<script>
  document.querySelector("button").onclick = () =>
    fetch("/json", { headers: { authorization: "Bearer secret-token" } })
      .then((r) => r.text())
      .then((t) => { document.getElementById("out").textContent = t })
</script>`

/** A page that opens a WebSocket as it loads, sends `ping`, which the site echoes, and closes it on the echo. */
const socketExchange = `<title>socket</title><script>
  window.exchanged = new Promise((resolve) => {
    const socket = new WebSocket("ws://" + location.host + "/ws");
    socket.onopen = () => socket.send("ping");
    socket.onmessage = () => socket.close();
    socket.onclose = () => resolve();
  });
</script>`

interface HarEntry {
  readonly request: {
    readonly url: string
    readonly headers: ReadonlyArray<{ name: string; value: string }>
    readonly bodySize: number
  }
  readonly response: {
    readonly status: number
    readonly bodySize: number
    readonly _transferSize?: number
    readonly statusText: string
    readonly httpVersion: string
    readonly cookies: ReadonlyArray<{ name: string; value: string; path?: string }>
    readonly headers: ReadonlyArray<{ name: string; value: string }>
    readonly content: {
      readonly mimeType: string
      readonly text?: string
      readonly _file?: string
      readonly size: number
      readonly compression?: number
    }
  }
  readonly timings: Record<string, number>
  readonly _incomplete?: boolean
}

/**
 * Adds a script from `url` to the page, which the browser blocks before sending its request, and checks how the request
 * ends: where the backend reports blocked requests, as failed, with `reason` on Chromium and some error text elsewhere;
 * where it doesn't, the requests the page reported up to an unblocked `sentinel` it fetches after the script's `error`
 * event don't include it.
 */
const blockedScript = Effect.fnUntraced(
  function*(name: string, page: Page.Page, url: string, sentinel: string, reason: string) {
    const ended = yield* NetworkRequestEnd.next(page, { url })
    const requests = yield* NetworkRequest.stream(page)
    const reported = yield* requests.pipe(
      Stream.map((request) => request.url),
      Stream.takeUntil((reported) => reported === sentinel),
      Stream.runCollect,
      Effect.forkChild
    )
    const outcome = yield* page.evaluateInMainWorld((src) =>
      new Promise<string>((resolve) => {
        const script = document.createElement("script")
        script.src = src
        script.onerror = () => resolve("error")
        script.onload = () => resolve("load")
        document.head.append(script)
      }), url)
    assert.strictEqual(outcome, "error")
    yield* page.evaluateInMainWorld((sentinel) => void fetch(sentinel).catch(() => {}), sentinel)
    const urls = Array.from(yield* Fiber.join(reported))
    if (!reportsBlockedRequests[name as keyof typeof reportsBlockedRequests]) {
      assert.notInclude(urls, url, `${url} isn't reported`)
      return
    }
    assert.include(urls, url)
    const end = yield* ended
    assert(end._tag === "Failed", end._tag)
    assert.isAbove(end.failure.errorText.length, 0)
    if (name === "Chromium") assert.strictEqual(end.failure.errorText, reason)
  }
)

export const recordings = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} recordings`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect("reads a protocol request failure with honest cancellation evidence", () =>
        Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const failedSite = yield* navigationFailure
          const sent = yield* NetworkRequest.next(page, { url: `${failedSite.origin}/failure` })
          yield* page.goto(`${failedSite.origin}/failure`).pipe(Effect.exit)
          const request = yield* sent
          const failure = Option.getOrThrow(yield* NetworkRequest.failure(page, request))
          assert.isAbove(failure.errorText.length, 0)
          assert.deepStrictEqual(
            failure.canceled,
            (yield* fullySupports("network.failure")) ? Option.some(false) : Option.none()
          )
          assert.deepStrictEqual(yield* NetworkRequest.failure(page.context, request), Option.some(failure))
        })))

      it.effect("keeps HTTP errors successful and refuses failure lookup after owner closure", () =>
        Effect.scoped(Effect.gen(function*() {
          const { page, request } = yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const served = yield* site
            const sent = yield* NetworkRequest.next(page, { url: `${served.origin}/missing` })
            yield* page.goto(`${served.origin}/missing`)
            const request = yield* sent
            assert.isTrue(Option.isNone(yield* NetworkRequest.failure(page, request)))
            return { page, request }
          }))
          const error = yield* NetworkRequest.failure(page, request).pipe(Effect.flip)
          assert.deepInclude(error.reason, { _tag: "RequestUnavailable", why: "ownerLost" })
        })))

      it.effect("reports an HTTP error as finished and an aborted request as failed, with its text", () =>
        Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const { origin } = yield* site
          yield* page.route(`${origin}/blocked`, () => Route.abort())
          const missing = yield* NetworkRequestEnd.next(page, { url: `${origin}/missing` })
          const blocked = yield* NetworkRequestEnd.next(page, { url: `${origin}/blocked` })
          yield* page.goto(`${origin}/missing`)
          assert.strictEqual((yield* missing)._tag, "Finished")
          yield* page.evaluateInMainWorld(() => {
            void fetch("/blocked").catch(() => undefined)
            return true
          })
          const failed = yield* blocked
          assert.strictEqual(failed._tag, "Failed")
          if (failed._tag === "Failed") assert.isAbove(failed.failure.errorText.length, 0)
        })))

      it.effect("reports a script the page's content security policy blocks as failed, with its reason", () =>
        Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const { origin } = yield* site
          yield* page.goto(`${origin}/csp`)
          yield* blockedScript(
            name,
            page,
            `http://localhost:${new URL(origin).port}/script?js=1`,
            `${origin}/json?after=blocked`,
            "csp"
          )
        })))

      if (name === "Chromium") {
        it.effect("reports a CSP-blocked frame navigation with its reason", () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const { origin } = yield* site
            yield* page.goto(`${origin}/strict-csp`)
            const url = `${origin}/child?blocked-navigation`
            const navigation = yield* PageNavigation.next(page, { url, frames: "all" })
            yield* page.evaluateInMainWorld((src) => {
              const frame = document.createElement("iframe")
              frame.src = src
              document.body.append(frame)
            }, url)
            const error = yield* navigation.pipe(Effect.flip)
            assert(Page.isPageError(error), String(error))
            assert.deepInclude(error.reason, { _tag: "NavigationFailed", netError: "net::ERR_BLOCKED_BY_CSP" })
          })))
      }

      it.effect("reports an HTTPS page's script over plain HTTP as failed, with its reason", () =>
        Effect.scoped(Effect.gen(function*() {
          const served = yield* serve(true)
          const context = yield* Browser.newContext({ acceptInsecureCerts: true })
          const page = yield* context.newPage
          yield* page.goto(`${served.origin}/`)
          // Not loopback, which browsers count as secure; the block comes before the name would resolve
          yield* blockedScript(
            name,
            page,
            "http://mixed-content.invalid/script.js",
            `${served.origin}/?after=blocked`,
            "mixed-content"
          )
        })))

      it.effect("reports request ends to a context subscription from a page opened after it", () =>
        Effect.scoped(Effect.gen(function*() {
          const context = yield* SharedContext.current
          const { origin } = yield* site
          const ended = yield* NetworkRequestEnd.next(context, { url: `${origin}/hello`, end: "finished" })
          const page = yield* SharedContext.newPage
          yield* page.goto(`${origin}/hello`)
          const end = yield* ended
          assert.strictEqual(end.request.url, `${origin}/hello`)
        })))

      it.effect("waits for one request's end, and gives it at once once it has ended", () =>
        Effect.scoped(Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const { origin } = yield* site
          yield* page.goto(`${origin}/hello`)
          const release = yield* Deferred.make<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
          yield* page.route(`${origin}/json`, () => Deferred.await(release).pipe(Effect.andThen(Route.continue)))
          const next = yield* NetworkRequest.next(page, { url: `${origin}/json` })
          yield* page.evaluateInMainWorld(() => {
            void fetch("/json")
            return true
          })
          const request = yield* next
          const ended = yield* NetworkRequest.end(page, request)
          const waiting = yield* ended.pipe(Effect.forkScoped)
          yield* Effect.yieldNow
          assert.isUndefined(waiting.pollUnsafe())
          yield* Deferred.succeed(release, undefined)
          const end = yield* Fiber.join(waiting)
          assert.strictEqual(end._tag, "Finished")
          assert.strictEqual(end.request, request)
          assert.strictEqual((yield* ended).request, request)
        })))

      it.effect("associates an observed request with its response before and after arrival", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(`${origin}/hello`)
          const release = yield* Deferred.make<void>()
          yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined))
          yield* page.route(`${origin}/json`, () => Deferred.await(release).pipe(Effect.andThen(Route.continue)))
          const next = yield* NetworkRequest.next(page, { url: `${origin}/json` })
          yield* page.evaluateInMainWorld(() => {
            void fetch("/json")
            return true
          })
          const request = yield* next
          const response = yield* NetworkRequest.response(page, request)
          const waiting = yield* response.pipe(Effect.forkScoped)
          yield* Effect.yieldNow
          assert.isUndefined(waiting.pollUnsafe())
          yield* Deferred.succeed(release, undefined)
          const arrived = Option.getOrThrow(yield* Fiber.join(waiting))
          assert.strictEqual(arrived.status, 200)
          assert.strictEqual(arrived.hop, request.hop)
          assert.deepStrictEqual(yield* (yield* NetworkRequest.response(page.context, request)), Option.some(arrived))
          const foreign = yield* Browser.newContext()
          const error = yield* NetworkRequest.response(foreign, request).pipe(Effect.asVoid, Effect.flip)
          assert.deepInclude(error.reason, { _tag: "ResponseUnavailable", why: "foreignTarget" })
        })))

      it.effect("returns no response for a request aborted before receiving headers", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          yield* page.goto(`${origin}/hello`)
          yield* page.route(`${origin}/json`, () => Route.abort())
          const next = yield* NetworkRequest.next(page, { url: `${origin}/json` })
          yield* page.evaluateInMainWorld(async () => {
            await fetch("/json").catch(() => {})
            return true
          })
          const wait = yield* NetworkRequest.response(page, yield* next)
          assert.deepStrictEqual(yield* wait, Option.none())
        })))

      it.effect("associates each redirect hop with its own response", () =>
        Effect.scoped(Effect.gen(function*() {
          const { origin } = yield* site
          const page = yield* SharedContext.newPage
          const redirect = yield* NetworkRequest.next(page, { url: `${origin}/redirect` })
          const landed = yield* NetworkRequest.next(page, { url: `${origin}/landed` })
          yield* page.goto(`${origin}/redirect`, { waitUntil: "load" })
          const first = yield* redirect
          const last = yield* landed
          const firstResponse = Option.getOrThrow(yield* (yield* NetworkRequest.response(page, first)))
          const lastResponse = Option.getOrThrow(yield* (yield* NetworkRequest.response(page, last)))
          assert.notStrictEqual(first.hop, last.hop)
          assert.strictEqual(firstResponse.hop, first.hop)
          assert.strictEqual(firstResponse.status, 302)
          assert.strictEqual(lastResponse.hop, last.hop)
          assert.strictEqual(lastResponse.status, 200)
        })))

      it.effect(
        "records URL expectation evidence with export-time redaction",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const served = yield* site
            const requested = `${served.origin}/json?token=observed-token-secret#observed-fragment-secret`
            const expected = `${served.origin}/done?token=expected-token-secret#expected-fragment-secret`
            yield* page.goto(requested)
            const actual = yield* page.url
            assert.include(actual, "observed-token-secret")
            const trace = yield* Trace.record(page)
            const error = yield* page.pipe(
              Expect.toHaveURL(expected),
              Deadline.within("300 millis"),
              Operation.named("checkout", { attributes: { "browser.page.id": page.id } }),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(error), String(error))
            assert.isAbove(error.history.length, 0)
            const rethrown = yield* Effect.fail(error).pipe(
              Operation.named("retry checkout", { attributes: { "browser.page.id": page.id } }),
              Effect.flip
            )
            assert.strictEqual(rethrown, error)
            for (const preset of ["strict", "local", "strict"] as const) {
              const out = path.join(directory(), `${preset}.zip`)
              yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
              const content = text((yield* unzip(out)).get("trace.trace"))
              const failures = lines(new TextEncoder().encode(content)).filter((event) =>
                event.type === "after" && event.error
              )
                .map((event) => event.error)
              assert.strictEqual(failures.length, 3)
              assert.isTrue(failures.every((failure) => failure.message === failures[0].message))
              const failure = failures[0]
              assert.strictEqual(failure.name, "ExpectationFailed")
              assert.include(failure.message, "Last observed:")
              if (preset === "local") {
                assert.include(failure.message, actual)
                assert.include(failure.message, expected)
              } else {
                assert.include(failure.message, `${served.origin}/json?token=REDACTED`)
                assert.include(failure.message, `${served.origin}/done?token=REDACTED`)
                for (
                  const secret of [
                    "observed-token-secret",
                    "observed-fragment-secret",
                    "expected-token-secret",
                    "expected-fragment-secret"
                  ]
                ) {
                  assert.notInclude(content, secret)
                }
              }
            }
            assert.include(error.message, expected)
            assert.include(JSON.stringify(error.history), actual)
          })),
        timeout
      )
      it.effect(
        "exports a frame locator's tag failure under the preset active at export",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const served = yield* site
            const frameUrl = `${served.origin}/fixture?html=frame&token=locator-prefix-secret#frame`
            yield* page.goto(
              `${served.origin}/fixture?html=${encodeURIComponent(`<iframe src="${frameUrl}"></iframe>`)}`,
              { waitUntil: "load" }
            )
            const trace = yield* Trace.record(page).pipe(Diagnostics.withPreset("local"))
            const payload = "frame-script-payload-secret"
            const error = yield* page.frame(page.locator(`iframe[src='${frameUrl}']`)).addScriptTag({
              url: `javascript:void('${payload}')`
            })
              .pipe(Diagnostics.withPreset("local"), Effect.flip)
            assert(error._tag === "LocatorError" && error.reason._tag === "ResourceFailed", String(error))
            assert.include(error.message, payload)
            assert.include(error.locator, frameUrl)
            for (const preset of ["strict", "local"] as const) {
              const out = path.join(directory(), `${preset}.zip`)
              yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
              const content = text((yield* unzip(out)).get("trace.trace"))
              const failure = lines(new TextEncoder().encode(content)).find((event) =>
                event.type === "after" && event.error
              )
              assert.isString(failure?.error?.message)
              if (preset === "local") {
                assert.strictEqual(failure?.error?.message, error.message)
              } else {
                const locator = error.locator.replace(frameUrl, `${served.origin}/fixture?html=REDACTED&token=REDACTED`)
                assert.include(failure?.error?.message, `FrameLocator.addScriptTag ${locator}: REDACTED didn't load`)
                assert.notInclude(failure.error.message, payload)
              }
            }
          })),
        timeout
      )

      for (
        const [source, boundary] of [
          ["url", "direct"],
          ["title", "direct"],
          ["title", "guarded"],
          ["url", "watchable map"],
          ["url", "effect map"],
          ["title", "effect map"],
          ["url", "reconstruction"],
          ["title", "reconstruction"],
          ["url", "live"],
          ["title", "live"]
        ] as const
      ) {
        it.effect(
          `redacts generic ${source} expectation evidence with ${boundary} boundary`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const title = "generic-title-secret"
              const requested = `${yield* fixture(
                `<title>${title}</title>`
              )}&token=generic-url-secret#generic-fragment-secret`
              yield* page.goto(requested, { waitUntil: "load" })
              const actual = yield* page[source]
              assert.include(actual, source === "url" ? "generic-url-secret" : title)
              assert.notStrictEqual(page.title, page.title)
              const live = boundary === "live" ? yield* Trace.record(page) : undefined
              const direct = boundary === "guarded" ? (yield* page.inspect)[source] : page[source]
              const subject = boundary === "watchable map" ?
                page.url.map((value) => value)
                : boundary === "effect map" ?
                Effect.map(page[source], (value: string) => value)
                : direct
              const error = yield* Expect.that(
                subject,
                Condition.make<string>("to satisfy an always-false condition", () => false)
              ).pipe(
                Deadline.within("300 millis"),
                Operation.named(`generic ${source} check`, { attributes: { "browser.page.id": page.id } }),
                Effect.flip
              )
              assert(Expect.isExpectationFailed(error), String(error))
              assert.include(JSON.stringify(error.history), actual)
              const trace = live ?? (yield* Trace.record(page))
              const exported = boundary === "reconstruction" ? new Expect.ExpectationFailed({ ...error }) : error
              const rethrown = yield* Effect.fail(exported).pipe(
                Operation.named(`rethrow generic ${source}`, { attributes: { "browser.page.id": page.id } }),
                Effect.flip
              )
              assert.strictEqual(rethrown, exported)
              const evidence = path.resolve(".data/expect-source-evidence")
              fs.mkdirSync(evidence, { recursive: true })
              for (const preset of ["strict", "local", "strict"] as const) {
                const out = path.join(evidence, `${name}-${source}-${boundary}-${preset}.zip`)
                yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
                const content = text((yield* unzip(out)).get("trace.trace"))
                fs.writeFileSync(out.replace(/\.zip$/, ".trace"), content)
                const failures = lines(new TextEncoder().encode(content)).filter((event) =>
                  event.type === "after" && event.error?.name === "ExpectationFailed"
                )
                if (live === undefined) assert.strictEqual(failures.length, 1)
                else assert.isAtLeast(failures.length, 2)
                for (const event of failures) {
                  assert.include(event.error.message, "to satisfy an always-false condition")
                  assert.notInclude(event.error.message, "to have the URL")
                  assert.notInclude(event.error.message, "to have the title")
                  assert.include(event.error.message, "Last observed:")
                  assert.include(event.error.message, "History:")
                  for (const secret of source === "url" ? ["generic-url-secret", "generic-fragment-secret"] : [title]) {
                    if (
                      (boundary === "direct" || boundary === "guarded" || boundary === "live") && preset === "strict"
                    ) {
                      assert.notInclude(event.error.message, secret)
                    } else assert.include(event.error.message, secret)
                  }
                }
              }
            })),
          timeout
        )
      }

      it.effect(
        "keeps password expectation values out of trace errors under both presets",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<input type=\"password\" aria-label=\"Password\">"))
            yield* page.getByLabel("Password").fill(Redacted.make("typed-password-secret"))
            const trace = yield* Trace.record(page)
            const error = yield* page.getByLabel("Password").pipe(
              Expect.toHaveValue("expected-password-secret"),
              Deadline.within("300 millis"),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(error), String(error))
            for (const preset of ["strict", "local"] as const) {
              const out = path.join(directory(), `${preset}.zip`)
              yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
              const content = text((yield* unzip(out)).get("trace.trace"))
              const failure = lines(new TextEncoder().encode(content)).find((event) =>
                event.type === "after" && event.error
              )?.error
              assert.strictEqual(failure.name, "ExpectationFailed")
              if (error.history.length === 0) assert.notInclude(failure.message, "Last observed:")
              else assert.include(failure.message, "Last observed: REDACTED")
              assert.notInclude(content, "typed-password-secret")
              assert.notInclude(content, "expected-password-secret")
            }
            assert.include(error.message, "expected-password-secret")
            assert.isTrue(error.history.every((entry) => entry.value === "typed-password-secret"))
          })),
        timeout
      )

      it.effect(
        "keeps real title failures classified through enclosing operations and rethrows",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<title>observed-title-secret</title>"))
            const trace = yield* Trace.record(page)
            const error = yield* page.pipe(
              Expect.toHaveTitle("expected-title-secret"),
              Deadline.within("300 millis"),
              Operation.named("checkout", { attributes: { "browser.page.id": page.id } }),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(error), String(error))
            const rethrown = yield* Effect.fail(error).pipe(
              Operation.named("retry checkout", { attributes: { "browser.page.id": page.id } }),
              Effect.flip
            )
            assert.strictEqual(rethrown, error)
            for (const preset of ["strict", "local", "strict"] as const) {
              const out = path.join(directory(), `${preset}.zip`)
              yield* trace.exportTrace(out).pipe(Diagnostics.withPreset(preset))
              const content = text((yield* unzip(out)).get("trace.trace"))
              const failures = lines(new TextEncoder().encode(content)).filter((event) =>
                event.type === "after" && event.error
              )
                .map((event) => event.error)
              assert.strictEqual(failures.length, 3)
              assert.isTrue(failures.every((failure) => failure.message === failures[0].message))
              for (const secret of ["observed-title-secret", "expected-title-secret"]) {
                if (preset === "strict") assert.notInclude(content, secret)
                else if (secret === "expected-title-secret" || error.history.length > 0) {
                  assert.include(failures[0].message, secret)
                }
              }
            }
            assert.include(error.message, "expected-title-secret")
          })),
        timeout
      )

      it.effect(
        "records a HAR with statuses, protocols, bodies and the library's timings, redacted",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const url = `${served.origin}/fixture?html=${encodeURIComponent(fetcher)}`
            const out = path.join(directory(), "session.har")
            const full = path.join(directory(), "full.har")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const har = yield* Har.record(page, { content: "embed" })
              const cookieResponse = yield* NetworkResponse.next(page, { url: `${served.origin}/cookie` })
              // Its load finishes before the page leaves it: one the next navigation cut off has no body on every backend
              yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
              // The response carries the cookie it sets on every backend: Chromium's in an ExtraInfo (QUIRKS.md, Q158)
              assert.include((yield* cookieResponse).headers["set-cookie"], "flavor=oat")
              yield* page.goto(url)
              // The response's body, read once its hop has finished: an export then has it
              const fetched = yield* NetworkResponse.next(page, { url: "**/json", body: (message) => message.text })
              yield* page.getByRole("button", { name: "Fetch" }).click()
              assert.strictEqual((yield* fetched).body, `{"hello":"world"}`)
              yield* har.entries.waitFor((count) => count >= 3)
              yield* har.exportHar(out)
              yield* har.exportHar(full, { include: ["cookies", "authorizationHeaders"] })
            }))
            const entries: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            const json = entries.find((entry) => entry.request.url === `${served.origin}/json`)!
            assert.isDefined(json, entries.map((entry) => entry.request.url).join(", "))
            assert.deepInclude(json.response, { status: 200, statusText: "OK", httpVersion: "http/1.1" })
            assert.strictEqual(json.response.content.text, `{"hello":"world"}`)
            assert.strictEqual(json.response.content.mimeType, "application/json")
            assert.deepInclude(json.response.headers, { name: "x-test", value: "yes" })
            assert.deepInclude(json.timings, { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0 })
            assert.isAtLeast(json.timings.wait!, 0)
            assert.isAtLeast(json.timings.receive!, 0)
            assert.isUndefined(json._incomplete)
            // Secrets are redacted unless their class is included
            assert.deepInclude(json.request.headers, { name: "authorization", value: "REDACTED" })
            const cookie = entries.find((entry) => entry.request.url === `${served.origin}/cookie`)!
            assert.deepInclude(cookie.response.cookies, { name: "flavor", value: "REDACTED", path: "/" })
            // The document the page left at once still has its body: Chromium keeps it for a recording (Q160), and
            // the WebKit adapter reads it as its load finishes (Q179)
            assert.strictEqual(cookie.response.content.text, "<title>cookie</title>")
            // The page's URL, and the Referer that repeats it, hold the fixture's script, so the secrets' own
            // headers are checked rather than the whole file
            for (const entry of entries) {
              for (const header of [...entry.request.headers, ...entry.response.headers]) {
                if (!["authorization", "cookie", "set-cookie"].includes(header.name)) continue
                assert.notInclude(header.value, "secret-token")
                assert.notInclude(header.value, "oat")
              }
            }
            const included: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(full, "utf8")).log.entries
            assert.deepInclude(
              included.find((entry) => entry.request.url === `${served.origin}/json`)!.request.headers,
              { name: "authorization", value: "Bearer secret-token" }
            )
            assert.deepInclude(
              included.find((entry) => entry.request.url === `${served.origin}/cookie`)!.response.cookies,
              { name: "flavor", value: "oat", path: "/" }
            )
          }),
        timeout
      )

      it.effect(
        "records a document the page left before its response ended, with its body where the backend keeps it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const query = `?${crypto.randomUUID()}`
            const url = `${served.origin}/unended${query}`
            const out = path.join(directory(), "left.har")
            const page = yield* SharedContext.newPage
            const har = yield* Har.record(page, { content: "embed" })
            const sent = yield* NetworkRequest.next(page, { url })
            // The document commits on its body, which the server sends whole, but its response hasn't ended
            yield* page.goto(url)
            const ended = yield* NetworkRequest.end(page, yield* sent)
            const next = yield* page.goto(yield* fixture("<title>next</title>")).pipe(Effect.forkScoped)
            const kept = keepsCutOffDocumentBody[name as keyof typeof keepsCutOffDocumentBody]
            if (!kept) {
              // The next commit cuts the load off, and its request ends then as aborted, before its response ends
              yield* Fiber.join(next)
              const end = yield* ended.pipe(Deadline.within("1 second"))
              assert.strictEqual(end._tag, "Failed")
              if (end._tag === "Failed") assert.include(end.failure.errorText, "ABORTED")
            } else {
              // A recording on WebKit holds the navigation until the current document's load ends, to read its body
              // (Q179), so the response ends while the navigation waits
              yield* Fiber.join(next).pipe(Effect.timeoutOption("1 second"))
            }
            yield* Effect.promise(() => fetch(`${served.origin}/end${query}`))
            yield* Fiber.join(next)
            if (kept) assert.strictEqual((yield* ended.pipe(Deadline.within("1 second")))._tag, "Finished")
            yield* har.exportHar(out)
            const entries: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            const entry = entries.find((entry) => entry.request.url === url)!
            assert.isDefined(entry, entries.map((entry) => entry.request.url).join(", "))
            assert.isUndefined(entry._incomplete)
            assert.strictEqual(
              entry.response.content.text,
              kept ? `<title>unended</title><!--${" ".repeat(4096)}-->` : undefined
            )
          })),
        timeout
      )

      it.effect(
        "writes a page for a document load the browser sends no request for",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const out = path.join(directory(), "data.har")
            const page = yield* SharedContext.newPage
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("data:text/html,<title>Hello</title>", { waitUntil: "load" })
            yield* har.exportHar(out)
            const log = JSON.parse(fs.readFileSync(out, "utf8")).log
            const entries: ReadonlyArray<HarEntry> = log.entries
            const pages: ReadonlyArray<{ readonly id: string; readonly title: string }> = log.pages
            const seen = entries.map((entry) => entry.request.url).join(", ")
            // One load, one page, whether or not the browser reports a request for the document
            assert.strictEqual(pages.length, 1, `pages for entries [${seen}]`)
            assert.strictEqual(pages[0]!.title, "Hello")
          })),
        timeout
      )

      it.effect(
        "keeps a requestless load when recording stops immediately after goto",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const out = path.join(directory(), "data.har")
            const page = yield* SharedContext.newPage
            const har = yield* Har.record(page, { content: "embed" })
            yield* page.goto("data:text/html,<title>Hello</title>")
            yield* har.remove
            yield* har.exportHar(out)
            const log = JSON.parse(fs.readFileSync(out, "utf8")).log
            const entries: ReadonlyArray<HarEntry> = log.entries
            const pages: ReadonlyArray<{ readonly id: string }> = log.pages
            const seen = entries.map((entry) => entry.request.url).join(", ")
            // One load, one page, whether or not the browser reports a request for the document
            assert.strictEqual(pages.length, 1, `pages for entries [${seen}]`)
          })),
        timeout
      )

      it.effect(
        "writes one HAR page per top-level document load with its title, timings, and iframe requests",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const pageUrl = (html: string) => `${served.origin}/fixture?html=${encodeURIComponent(html)}`
            const out = path.join(directory(), "pages.har")
            const page = yield* SharedContext.newPage
            const har = yield* Har.record(page, { content: "embed" })
            const childUrl = `${served.origin}/fetching`
            const emptyUrl = pageUrl(`<title></title><p>empty</p>`)
            const secondUrl = pageUrl(
              `<title>Second Page</title><a href="${emptyUrl}">Empty</a>`
            )
            const firstUrl = pageUrl(
              `<title>First Page</title><iframe src="${childUrl}"></iframe><a href="${secondUrl}">Second</a>`
            )
            const childJson = yield* NetworkResponse.next(page, { url: `${served.origin}/json` })
            yield* page.goto(firstUrl, { waitUntil: "load" })
            yield* childJson
            const secondLoaded = yield* PageLifecycle.next(page, { events: "Loaded" })
            yield* page.getByRole("link", { name: "Second" }).click()
            yield* secondLoaded
            const emptyLoaded = yield* PageLifecycle.next(page, { events: "Loaded" })
            yield* page.getByRole("link", { name: "Empty" }).click()
            yield* emptyLoaded
            yield* har.exportHar(out)
            const log = JSON.parse(fs.readFileSync(out, "utf8")).log as {
              readonly pages: ReadonlyArray<{
                readonly id: string
                readonly title: string
                readonly pageTimings: {
                  readonly onContentLoad?: number
                  readonly onLoad?: number
                }
              }>
              readonly entries: ReadonlyArray<
                HarEntry & { readonly pageref?: string; readonly _frameref?: string }
              >
            }
            assert.strictEqual(log.pages.length, 3)
            assert.deepStrictEqual(
              log.pages.map((entry) => entry.title),
              ["First Page", "Second Page", ""]
            )
            assert.strictEqual(new Set(log.pages.map((entry) => entry.id)).size, 3)
            for (const each of log.pages) {
              assert.notStrictEqual(each.id, page.id)
              assert.isNumber(each.pageTimings.onContentLoad)
              assert.isAtLeast(each.pageTimings.onContentLoad!, 0)
              assert.isNumber(each.pageTimings.onLoad)
              assert.isAtLeast(each.pageTimings.onLoad!, 0)
            }
            const firstEntry = log.entries.find((entry) => entry.request.url === firstUrl)
            const secondEntry = log.entries.find((entry) => entry.request.url === secondUrl)
            const emptyEntry = log.entries.find((entry) => entry.request.url === emptyUrl)
            const childDoc = log.entries.find((entry) => entry.request.url === childUrl)
            const childFetch = log.entries.find((entry) => entry.request.url === `${served.origin}/json`)
            assert.isDefined(firstEntry)
            assert.isDefined(secondEntry)
            assert.isDefined(emptyEntry)
            assert.isDefined(childFetch)
            assert.strictEqual(firstEntry!.pageref, log.pages[0]!.id)
            assert.strictEqual(firstEntry!._frameref, page.id)
            assert.strictEqual(secondEntry!.pageref, log.pages[1]!.id)
            assert.strictEqual(secondEntry!._frameref, page.id)
            assert.strictEqual(emptyEntry!.pageref, log.pages[2]!.id)
            assert.strictEqual(emptyEntry!._frameref, page.id)
            assert.strictEqual(childFetch!.pageref, log.pages[0]!.id)
            assert.isString(childFetch!._frameref)
            assert.notStrictEqual(childFetch!._frameref, page.id)
            assert.isDefined(childDoc)
            assert.strictEqual(childDoc!.pageref, log.pages[0]!.id)
            assert.strictEqual(childDoc!._frameref, childFetch!._frameref)
          })),
        timeout
      )

      it.effect(
        "writes the bodies beside a minimal HAR in one zip, for the URLs asked for",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const out = path.join(directory(), "json.zip")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const har = yield* Har.record(page, {
                content: "attach",
                url: "**/json",
                detail: "minimal",
                inFlightAtStop: "wait"
              })
              yield* page.goto(`${served.origin}/fetching`, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => (window as unknown as { fetched: Promise<string> }).fetched)
              yield* har.entries.waitFor((count) => count === 1)
              yield* har.exportHar(out)
            }))
            const files = yield* unzip(out)
            const log = JSON.parse(text(files.get("har.har"))).log
            assert.deepStrictEqual(log.pages, [])
            const entries: ReadonlyArray<HarEntry> = log.entries
            assert.strictEqual(entries.length, 1)
            const [entry] = entries
            assert.notProperty(entry!, "pageref")
            assert.deepStrictEqual(entry!.request.headers, [])
            assert.deepStrictEqual(entry!.timings, { send: -1, wait: -1, receive: -1 })
            // Minimal leaves sizes out: body sizes are -1, and the transfer size and compression aren't written
            assert.strictEqual(entry!.request.bodySize, -1)
            assert.strictEqual(entry!.response.bodySize, -1)
            assert.notProperty(entry!.response, "_transferSize")
            assert.notProperty(entry!.response.content, "compression")
            const file = entry!.response.content._file!
            assert.isString(file)
            assert.strictEqual(text(files.get(file)), `{"hello":"world"}`)
          }),
        timeout
      )

      it.effect(
        "writes a HAR's WebSocket messages beside it, one a line, in the file its handshake's entry names",
        () =>
          Effect.gen(function*() {
            const out = path.join(directory(), "socket.zip")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              // Where the browser reports no frames, the page script does
              const native = yield* supports("webSocketFrames")
              const har = yield* Har.record(page, {
                content: "attach",
                webSocketFrames: native ? true : { implementation: "script" }
              })
              const watched = yield* NetworkConnection.next(page, {
                kind: "webSocket",
                observedBy: native ? "browser" : "script"
              })
              yield* page.goto(yield* fixture(socketExchange), { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => (window as unknown as { exchanged: Promise<void> }).exchanged)
              yield* (yield* watched).closed
              yield* har.exportHar(out)
            }))
            const files = yield* unzip(out)
            const entries: ReadonlyArray<HarEntry & { _resourceType?: string }> =
              JSON.parse(text(files.get("har.har"))).log.entries
            const handshakes = entries.filter((entry) => entry._resourceType === "webSocket")
            assert.strictEqual(handshakes.length, 1, entries.map((entry) => entry.request.url).join(", "))
            const [handshake] = handshakes
            assert.strictEqual(handshake!.response.status, 101)
            const file = handshake!.response.content._file!
            assert.isString(file)
            assert.deepStrictEqual(
              lines(files.get(file)).map((message: any) => [message.type, message.data]),
              [["send", "ping"], ["receive", "ping"]]
            )
          }),
        timeout
      )

      it.effect(
        "reads a textual body's bytes exactly, and embeds them in a HAR as base64 when they aren't UTF-8",
        () =>
          Effect.gen(function*() {
            // Where the browser hands over a textual body as decoded text, the bytes are gone before Strider sees them.
            if (!(yield* fullySupports("network.responseBody.textBytes"))) {
              assert.strictEqual(yield* status("network.responseBody.textBytes"), "unsupported")
              return
            }
            const served = yield* site
            const out = path.join(directory(), "binary.har")
            const bytes = [0xff, 0xfe, 0x00, 0x80]
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const har = yield* Har.record(page, { content: "embed", url: "**/binary.js", inFlightAtStop: "wait" })
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<title>binary</title>")}`)
              const fetched = yield* NetworkResponse.next(page, {
                url: "**/binary.js",
                body: (message) => message.arrayBuffer
              })
              yield* page.evaluateInMainWorld(() =>
                fetch("/binary.js").then((response) => response.arrayBuffer()).then((body) => body.byteLength)
              )
              assert.deepStrictEqual([...new Uint8Array((yield* fetched).body)], bytes)
              yield* har.entries.waitFor((count) => count === 1)
              yield* har.exportHar(out)
            }))
            const [entry] = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            assert.strictEqual(entry.response.content.encoding, "base64")
            assert.deepStrictEqual([...Buffer.from(entry.response.content.text, "base64")], bytes)
          }),
        timeout
      )

      it.effect(
        "reports a WebSocket's handshake as a request with its 101 response",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(socketExchange)}`, {
              waitUntil: "load"
            })
            yield* page.evaluateInMainWorld(() => (window as unknown as { exchanged: Promise<void> }).exchanged)
            const requests = (yield* NetworkRequest.history(page)).entries
              .filter((request) => request.resourceType === "webSocket")
            // Firefox names the handshake by its http: URL, Chromium and WebKit by the socket's ws: one
            assert.deepStrictEqual(
              requests.map((request) => ({
                method: request.method,
                url: String(request.url).replace(/^http:/, "ws:")
              })),
              [{ method: "GET", url: `${served.origin.replace("http:", "ws:")}/ws` }]
            )
            const end = yield* yield* NetworkRequest.end(page, requests[0]!)
            assert.strictEqual(end._tag, "Finished")
            const responses = (yield* NetworkResponse.history(page)).entries
              .filter((response) => response.hop === requests[0]!.hop)
            assert.deepStrictEqual(responses.map((response) => response.status), [101])
          })),
        timeout
      )

      it.effect(
        "routes by a RegExp and a case-insensitive URLPattern, and records only the URLs a RegExp matches",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const out = path.join(directory(), "filtered.har")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.route(/\/by-regex$/, () => Route.fulfill(HttpServerResponse.text("regex")))
              yield* page.route(
                new URLPattern(`${served.origin}/BY-PATTERN/:id`, { ignoreCase: true }),
                () => Route.fulfill(HttpServerResponse.text("pattern"))
              )
              const har = yield* Har.record(page, { content: "embed", url: /\/JSON$/i, inFlightAtStop: "wait" })
              // The fixture's own origin, which the URLPattern names
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<title>filters</title>")}`, {
                waitUntil: "load"
              })
              const texts = yield* page.evaluateInMainWorld(() =>
                Promise.all(
                  ["/by-regex", "/by-pattern/1", "/json", "/echo"].map((url) => fetch(url).then((r) => r.text()))
                )
              )
              assert.deepStrictEqual(texts.slice(0, 3), ["regex", "pattern", `{"hello":"world"}`])
              yield* har.entries.waitFor((count) => count === 1)
              yield* har.exportHar(out)
            }))
            const entries: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            assert.deepStrictEqual(entries.map((entry) => entry.request.url), [`${served.origin}/json`])
          }),
        timeout
      )

      it.effect(
        "dates an entry by when the browser started its request, not when the host got to its event",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const out = path.join(directory(), "started.har")
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<title>started</title>"), { waitUntil: "load" })
            const har = yield* Har.record(page, { content: "omit", url: "**/json" })
            // The page starts the fetch shortly after this returns, while the host is busy
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => void fetch("/json"), 20)
            })
            const busyUntil = Date.now() + 300
            while (Date.now() < busyUntil) {
              // Blocks the host's event loop, so the request's event waits
            }
            const unblockedAt = Date.now()
            yield* har.entries.waitFor((count) => count === 1)
            yield* har.exportHar(out)
            const [entry]: ReadonlyArray<HarEntry & { readonly startedDateTime: string }> = JSON.parse(
              fs.readFileSync(out, "utf8")
            ).log.entries
            const startedAt = Date.parse(entry!.startedDateTime)
            assert.isTrue(
              startedAt < unblockedAt - 100,
              `started ${startedAt - unblockedAt} ms from the host's unblocking`
            )
          })),
        timeout
      )

      it.effect(
        "records the bodies requests sent, written only when included, and the headers they were sent with",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const out = path.join(directory(), "bodies.har")
            const redacted = path.join(directory(), "redacted.har")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const har = yield* Har.record(page, { content: "embed", url: "**/*echo", inFlightAtStop: "wait" })
              yield* page.goto(`${served.origin}/cookie`)
              const form = yield* NetworkRequest.next(page, { url: `${served.origin}/echo`, method: "POST" })
              yield* page.evaluateInMainWorld(async () => {
                await fetch("/echo", {
                  method: "POST",
                  body: "q=shoes&size=9",
                  headers: { "content-type": "application/x-www-form-urlencoded" }
                })
                // A 307 sends the body again, to the next hop
                await fetch("/to-echo", {
                  method: "POST",
                  body: JSON.stringify({ q: "hats" }),
                  headers: { "content-type": "application/json" }
                })
                // A file's bytes, which Chromium's event doesn't carry
                const data = new FormData()
                data.append("file", new Blob(["file body"], { type: "text/plain" }), "note.txt")
                await fetch("/echo", { method: "POST", body: data })
                return true
              })
              // The headers as sent have the cookie the page set, which Chromium's event leaves out (Q158), and
              // stock WebKit's network process doesn't report (Q226)
              const sent = yield* NetworkRequest.headersSent(page, yield* form)
              if (yield* fullySupports("network.headersSent")) assert.include(sent.cookie, "flavor=oat")
              yield* har.entries.waitFor((count) => count >= 4)
              yield* har.exportHar(out, { include: ["requestBodies"] })
              yield* har.exportHar(redacted)
            }))
            interface Sent {
              readonly request: {
                readonly url: string
                readonly bodySize: number
                readonly postData?: { readonly mimeType: string; readonly text: string; readonly _encoding?: string }
              }
              readonly response: { readonly status: number }
            }
            const entries: ReadonlyArray<Sent> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            assert.deepStrictEqual(
              entries.map((entry) => `${entry.request.url.replace(served.origin, "")} ${entry.response.status}`),
              ["/echo 200", "/to-echo 307", "/echo 200", "/echo 200"]
            )
            const [form, redirect, redirected, upload] = entries
            assert.deepStrictEqual(form!.request.postData, {
              mimeType: "application/x-www-form-urlencoded",
              text: "q=shoes&size=9",
              params: [{ name: "q", value: "shoes" }, { name: "size", value: "9" }]
            } as never)
            for (const hop of [redirect!, redirected!]) {
              assert.deepStrictEqual(hop.request.postData, { mimeType: "application/json", text: `{"q":"hats"}` })
            }
            assert.strictEqual(upload!.request.postData?._encoding, "base64")
            const uploaded = Buffer.from(upload!.request.postData!.text, "base64").toString("utf8")
            assert.include(uploaded, `filename="note.txt"`)
            // WebKit leaves a file's bytes out of the body it reports (QUIRKS.md, Q184)
            if (name === "WebKit") assert.notInclude(uploaded, "file body")
            else assert.include(uploaded, "file body")
            // Left out unless included, though their sizes are written
            const plain: ReadonlyArray<Sent> = JSON.parse(fs.readFileSync(redacted, "utf8")).log.entries
            assert.deepStrictEqual(plain.map((entry) => entry.request.postData), [
              undefined,
              undefined,
              undefined,
              undefined
            ])
            assert.strictEqual(plain[0]!.request.bodySize, 14)
          }),
        timeout
      )

      it.effect(
        "replays a recorded HAR as a route, matching requests by body and following its redirects",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const file = path.join(directory(), "replay.zip")
            yield* Effect.scoped(Effect.gen(function*() {
              // The whole context, its bodies as files beside the HAR in the zip
              const context = yield* Browser.newContext()
              const page = yield* context.newPage
              const har = yield* Har.record(context, { content: "attach", url: "**/*echo", inFlightAtStop: "wait" })
              yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(async () => {
                await fetch("/echo", { method: "POST", body: "shoes" })
                await fetch("/echo", { method: "POST", body: "hats" })
                await fetch("/to-echo", { method: "POST", body: "boots" })
                return true
              })
              yield* har.entries.waitFor((count) => count >= 4)
              yield* har.exportHar(file, { include: ["requestBodies"] })
            }))
            // The recording's answers, told apart from the site's: each attached response body is rewritten
            const files = yield* unzip(file)
            interface Recorded {
              readonly request: { readonly postData?: { readonly text?: string; readonly _file?: string } }
              readonly response: { readonly status: number; readonly content: { readonly _file?: string } }
            }
            const entries: ReadonlyArray<Recorded> = JSON.parse(text(files.get("har.har"))).log.entries
            const bodyOf = (postData: Recorded["request"]["postData"]) =>
              postData?._file === undefined ? postData?.text : text(files.get(postData._file))
            assert.deepStrictEqual(
              entries.map((entry) => `${bodyOf(entry.request.postData)} ${entry.response.status}`),
              ["shoes 200", "hats 200", "boots 307", "boots 200"]
            )
            for (const entry of entries) {
              if (entry.response.status === 200 && entry.response.content._file !== undefined) {
                files.set(
                  entry.response.content._file,
                  new TextEncoder().encode(`recorded ${bodyOf(entry.request.postData)}`)
                )
              }
            }
            const zipped = yield* Stream.fromIterable(Array.from(files, ([name, bytes]) => Zip.file(name, bytes))).pipe(
              Stream.pipeThroughChannel(Zip.encode()),
              Stream.runCollect
            )
            fs.writeFileSync(file, Buffer.concat(Array.from(zipped)))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/cookie`)
              yield* page.route(
                "**/*echo",
                yield* Route.fromHar(file, { notFound: "abort" }).pipe(Effect.provide(NodeFileSystem.layer))
              )
              const answers = yield* page.evaluateInMainWorld(async () => {
                const post = (url: string, body: string) =>
                  fetch(url, { method: "POST", body }).then((response) => response.text(), () => "failed")
                return [await post("/echo", "hats"), await post("/echo", "shoes"), await post("/echo", "socks")]
              })
              // The latest entry with the request's body answers it; none matches the last, which is aborted
              assert.deepStrictEqual(answers, ["recorded hats", "recorded shoes", "failed"])
              yield* page.route("**/*json", () =>
                Route.fallthroughWith((request) =>
                  request.pipe(
                    HttpClientRequest.setUrl(`${served.origin}/echo`),
                    HttpClientRequest.setMethod("POST"),
                    HttpClientRequest.bodyText("shoes")
                  )
                ))
              const changed = yield* page.evaluateInMainWorld(() =>
                fetch("/json", { method: "PUT", body: "hats" }).then((response) => response.text(), () => "failed")
              )
              assert.strictEqual(changed, "recorded shoes")
              // WebKit doesn't follow a redirect a route fulfills (QUIRKS.md, Q90)
              if (name !== "WebKit") {
                const redirected = yield* page.evaluateInMainWorld(() =>
                  fetch("/to-echo", { method: "POST", body: "boots" }).then((response) => response.text())
                )
                assert.strictEqual(redirected, "recorded boots")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "records only headers actually sent when a route clears a body for GET",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const out = path.join(directory(), "cleared-body.har")
            const page = yield* Browser.newPage()
            yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
            const har = yield* Har.record(page, { content: "embed", url: "**/echo*", inFlightAtStop: "wait" })
            const next = yield* NetworkRequest.next(page, { url: "**/echo*" })
            yield* page.route("**/echo*", () =>
              Route.continueWith((request) =>
                request.pipe(
                  HttpClientRequest.setMethod("GET"),
                  HttpClientRequest.setBody(HttpBody.empty)
                )
              ))
            const echo = (yield* page.evaluateInMainWorld(() =>
              fetch("/echo").then((response) => response.json())
            )) as { readonly method: string; readonly body: string; readonly headers: Readonly<Record<string, string>> }
            assert.deepStrictEqual([echo.method, echo.body], ["GET", ""])
            const sent = yield* NetworkRequest.headersSent(page, yield* next)
            yield* har.entries.waitFor((count) =>
              count === 1
            )
            yield* har.exportHar(out, { include: ["requestBodies"] })
            const entry = JSON.parse(fs.readFileSync(out, "utf8")).log.entries[0]
            const length = entry.request.headers.find(
              (header: { name: string; value: string }) =>
                header.name.toLowerCase() === "content-length"
            )?.value
            assert.deepStrictEqual(
              { accessor: sent["content-length"], har: length },
              { accessor: echo.headers["content-length"], har: echo.headers["content-length"] }
            )
            assert.strictEqual(entry.request.bodySize, 0)
            assert.isUndefined(entry.request.postData)
          })),
        timeout
      )

      it.effect("records sent headers after a route replaces a POST body", () =>
        Effect.scoped(Effect.gen(function*() {
          const served = yield* site
          const out = path.join(directory(), "changed-headers.har")
          const page = yield* Browser.newPage()
          yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
          const har = yield* Har.record(page, { content: "embed", url: "**/echo*", inFlightAtStop: "wait" })
          const next = yield* NetworkRequest.next(page, { url: "**/echo*" })
          yield* page.route("**/echo*", () =>
            Route.continueWith((request) =>
              request.pipe(
                HttpClientRequest.removeHeader("x-removed"),
                HttpClientRequest.setHeader("x-changed", "new"),
                HttpClientRequest.bodyText("a longer replacement", "application/custom")
              )
            ))
          const echo = (yield* page.evaluateInMainWorld(() =>
            fetch("/echo", {
              method: "POST",
              headers: { "x-removed": "old", "x-changed": "old" },
              body: "1"
            }).then((response) => response.json())
          )) as {
            readonly headers: Readonly<Record<string, string>>
            readonly body: string
          }
          assert.strictEqual(echo.body, "a longer replacement")
          assert.isUndefined(echo.headers["x-removed"])
          assert.strictEqual(echo.headers["x-changed"], "new")
          const sent = yield* NetworkRequest.headersSent(page, yield* next)
          yield* har.entries.waitFor((count) => count === 1)
          yield* har.exportHar(out, { include: ["requestBodies", "cookies"] })
          const entry = JSON.parse(fs.readFileSync(out, "utf8")).log.entries[0]
          const recorded = Object.fromEntries(entry.request.headers.map(
            (header: { name: string; value: string }) => [header.name.toLowerCase(), header.value]
          ))
          const names = ["x-removed", "x-changed", "content-type", "content-length"]
          if (yield* fullySupports("network.headersSent")) names.push("cookie")
          assert.deepStrictEqual(
            { accessor: names.map((name) => sent[name]), har: names.map((name) => recorded[name]) },
            { accessor: names.map((name) => echo.headers[name]), har: names.map((name) => echo.headers[name]) }
          )
        })), timeout)

      it.effect(
        "records the cookie the server received when one is set while a route changes the request",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const out = path.join(directory(), "changed-cookie.har")
            const context = yield* Browser.newContext()
            const page = yield* context.newPage
            yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
            const har = yield* Har.record(page, { content: "embed", url: "**/echo*", inFlightAtStop: "wait" })
            const setCookie = (value: string) =>
              context.cookies.set({ name: "flavor", value, scope: { url: served.origin } })
            const changes = {
              header: HttpClientRequest.setHeader("x-changed", "yes"),
              body: HttpClientRequest.bodyText("changed", "text/plain;charset=UTF-8")
            }
            const reported = yield* fullySupports("network.headersSent")
            const received: Array<string | undefined> = []
            for (const [kind, change] of Object.entries(changes)) {
              yield* setCookie("before")
              yield* page.route(`**/echo?${kind}`, () => Effect.andThen(setCookie("after"), Route.continueWith(change)))
              const next = yield* NetworkRequest.next(page, { url: `**/echo?${kind}` })
              const echo = (yield* page.evaluateInMainWorld(
                (url) => fetch(url, { method: "POST", body: "original" }).then((response) => response.json()),
                `/echo?${kind}`
              )) as { readonly headers: Readonly<Record<string, string>> }
              received.push(echo.headers.cookie)
              assert.match(echo.headers.cookie ?? "", /flavor=(before|after)/, kind)
              const request = yield* next
              const sent = yield* NetworkRequest.headersSent(page, request)
              const continued = Option.getOrThrow(yield* NetworkRequest.continued(page, request))
              // A backend that doesn't report the cookie sent leaves it out, and never gives another
              assert.strictEqual(continued.headers.cookie ?? echo.headers.cookie, echo.headers.cookie, kind)
              assert.strictEqual(reported ? sent.cookie : sent.cookie ?? echo.headers.cookie, echo.headers.cookie, kind)
            }
            yield* har.entries.waitFor((count) => count === 2)
            yield* har.exportHar(out, { include: ["cookies"] })
            const entries: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            const recorded = entries.map((entry) =>
              entry.request.headers.find((header) => header.name.toLowerCase() === "cookie")?.value
            )
            assert.deepStrictEqual(reported ? recorded : recorded.map((cookie, i) => cookie ?? received[i]), received)
          })),
        timeout
      )

      it.effect(
        "records an unchanged request when a route URL change is refused",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (yield* fullySupports("interception.continueUrl")) return
            const served = yield* site
            const out = path.join(directory(), "refused-change.har")
            const page = yield* Browser.newPage()
            yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
            const har = yield* Har.record(page, { content: "embed", url: "**/echo*", inFlightAtStop: "wait" })
            yield* page.route("**/echo?from", () =>
              Route.continueWith((request) =>
                request.pipe(
                  HttpClientRequest.setUrl(`${served.origin}/echo?to`),
                  HttpClientRequest.setMethod("PUT"),
                  HttpClientRequest.bodyText("changed")
                )
              ))
            const echo = (yield* page.evaluateInMainWorld(() =>
              fetch("/echo?from", { method: "POST", body: "original" }).then((response) => response.json())
            )) as {
              readonly method: string
              readonly url: string
              readonly body: string
            }
            assert.deepStrictEqual([echo.method, echo.url, echo.body], ["POST", "/echo?from", "original"])
            yield* har.entries.waitFor((count) =>
              count === 1
            )
            yield* har.exportHar(out, { include: ["requestBodies"] })
            const entry = JSON.parse(fs.readFileSync(out, "utf8")).log.entries[0]
            assert.deepStrictEqual(
              [entry.request.method, entry.request.url, entry.request.postData.text],
              ["POST", `${served.origin}/echo?from`, "original"]
            )
          })),
        timeout
      )

      it.effect("records the request a route changed, as it was sent", () =>
        Effect.gen(function*() {
          const served = yield* site
          const out = path.join(directory(), "changed.har")
          // A backend that can't send a fetch to a new URL refuses the whole change, so there only the rest changes
          const target = (yield* fullySupports("interception.continueUrl")) ? "/echo?to" : "/echo?from"
          const sent = yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            const har = yield* Har.record(page, { content: "embed", url: "**/echo*", inFlightAtStop: "wait" })
            yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
            yield* page.route("**/echo?from", () =>
              Route.continueWith((request) =>
                request.pipe(
                  HttpClientRequest.setUrl(`${served.origin}${target}`),
                  HttpClientRequest.setMethod("POST"),
                  HttpClientRequest.setHeader("x-changed", "yes"),
                  HttpClientRequest.bodyText("changed=1")
                )
              ))
            const sent = yield* page.evaluateInMainWorld(() => fetch("/echo?from").then((response) => response.json()))
            yield* har.entries.waitFor((count) => count === 1)
            yield* har.exportHar(out, { include: ["requestBodies"] })
            return sent as { readonly method: string; readonly url: string; readonly body: string }
          }))
          // The site got the changed request
          assert.deepStrictEqual([sent.method, sent.url, sent.body], ["POST", target, "changed=1"])
          const [entry]: ReadonlyArray<
            HarEntry & {
              readonly request: { readonly method: string; readonly postData?: { readonly text: string } }
            }
          > = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
          assert.deepStrictEqual(
            [
              entry!.request.url,
              entry!.request.method,
              entry!.request.headers.find((header) => header.name.toLowerCase() === "x-changed")?.value,
              entry!.request.postData?.text
            ],
            [`${served.origin}${target}`, "POST", "yes", "changed=1"]
          )
        }), timeout)

      it.effect(
        "replays a HAR recorded through a route that changed the request, without the route",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const file = path.join(directory(), "routed.har")
            const target = (yield* fullySupports("interception.continueUrl")) ? "/echo?to" : "/echo?from"
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const har = yield* Har.record(page, { content: "embed", url: "**/echo*", inFlightAtStop: "wait" })
              yield* page.goto(`${served.origin}/cookie`, { waitUntil: "load" })
              yield* page.route("**/echo?from", () =>
                Route.continueWith((request) =>
                  request.pipe(
                    HttpClientRequest.setUrl(`${served.origin}${target}`),
                    HttpClientRequest.bodyText("11")
                  )
                ))
              yield* page.evaluateInMainWorld(() => fetch("/echo?from", { method: "POST", body: "1" }).then(() => true))
              yield* har.entries.waitFor((count) => count === 1)
              yield* har.exportHar(file, { include: ["requestBodies"] })
            }))
            // The recording's answer, told apart from the site's
            const log = JSON.parse(fs.readFileSync(file, "utf8"))
            for (const entry of log.log.entries) entry.response.content.text = "recorded"
            fs.writeFileSync(file, JSON.stringify(log))
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              yield* page.goto(`${served.origin}/cookie`)
              yield* page.route("**/echo*", yield* Route.fromHar(file).pipe(Effect.provide(NodeFileSystem.layer)))
              // The request as the route sent it is the one the recording answers
              const answer = yield* page.evaluateInMainWorld(
                (url: string) =>
                  fetch(url, { method: "POST", body: "11" }).then((response) => response.text(), () => "failed"),
                target
              )
              assert.strictEqual(answer, "recorded")
            }))
          }),
        timeout
      )

      it.effect(
        "writes an attached HAR's bodies into resourcesDir and replays them from there",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const root = directory()
            const out = path.join(root, "json.har")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const har = yield* Har.record(page, {
                content: "attach",
                resourcesDir: path.join(root, "bodies"),
                url: "**/json",
                inFlightAtStop: "wait"
              })
              yield* page.goto(`${served.origin}/fetching`, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => (window as unknown as { fetched: Promise<string> }).fetched)
              yield* har.entries.waitFor((count) => count === 1)
              yield* har.exportHar(out)
            }))
            // A plain HAR, its body a file in resourcesDir named relative to the HAR's directory
            const [entry]: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(out, "utf8")).log.entries
            const file = entry!.response.content._file!
            assert.match(file, /^bodies\/[^/]+\.json$/)
            assert.strictEqual(fs.readFileSync(path.join(root, file), "utf8"), `{"hello":"world"}`)
            // The recording's answer, told apart from the site's
            fs.writeFileSync(path.join(root, file), `{"hello":"recorded"}`)
            const page = yield* SharedContext.newPage
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<title>blank</title>")}`)
            yield* page.route("**/json", yield* Route.fromHar(out).pipe(Effect.provide(NodeFileSystem.layer)))
            const answer = yield* page.evaluateInMainWorld(() => fetch("/json").then((response) => response.text()))
            assert.strictEqual(answer, `{"hello":"recorded"}`)
          }),
        timeout
      )

      it.effect("replays the entry whose request headers match the request's most", () =>
        Effect.gen(function*() {
          const served = yield* site
          const url = `${served.origin}/json`
          const entry = (text: string, value: string) => ({
            startedDateTime: "2026-11-30T00:00:00.000Z",
            time: 0,
            request: {
              method: "GET",
              url,
              httpVersion: "HTTP/1.1",
              cookies: [],
              headers: [{ name: "X-Baz", value }],
              queryString: [],
              headersSize: -1,
              bodySize: 0
            },
            response: {
              status: 200,
              statusText: "OK",
              httpVersion: "HTTP/1.1",
              cookies: [],
              headers: [{ name: "content-type", value: "text/plain" }],
              content: { size: text.length, mimeType: "text/plain", text },
              redirectURL: "",
              headersSize: -1,
              bodySize: text.length
            },
            cache: {},
            timings: { send: 0, wait: 0, receive: 0 }
          })
          const file = path.join(directory(), "headers.har")
          fs.writeFileSync(
            file,
            JSON.stringify({
              log: {
                version: "1.2",
                creator: { name: "test", version: "0" },
                entries: [entry("baz1", "1"), entry("baz2", "2"), entry("baz3", "3")]
              }
            })
          )
          const page = yield* SharedContext.newPage
          yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<title>blank</title>")}`)
          yield* page.route("**/json", yield* Route.fromHar(file).pipe(Effect.provide(NodeFileSystem.layer)))
          const answers = yield* page.evaluateInMainWorld(() =>
            Promise.all(
              ["1", "2", "3", "4"].map((baz) =>
                fetch("/json", { headers: { "x-baz": baz } }).then((response) => response.text())
              )
            )
          )
          // No entry has x-baz: 4, so the latest of the three answers it
          assert.deepStrictEqual(answers, ["baz1", "baz2", "baz3", "baz3"])
        }), timeout)
      it.effect("replays a form navigation through a 303 HAR redirect", () =>
        Effect.gen(function*() {
          if (!(yield* fullySupports("interception.redirects"))) return
          const origin = "https://login.example.test"
          const body = "username=tomsmith&password=SuperSecretPassword%21"
          const entry = (
            method: string,
            pathname: string,
            status: number,
            text: string,
            headers: Array<{ name: string; value: string }> = []
          ) => ({
            startedDateTime: "2026-11-08T00:00:00.000Z",
            time: 0,
            request: {
              method,
              url: origin + pathname,
              httpVersion: "HTTP/1.1",
              cookies: [],
              headers: [],
              queryString: [],
              headersSize: -1,
              bodySize: method === "POST" ? body.length : 0,
              ...(method === "POST" ? { postData: { mimeType: "application/x-www-form-urlencoded", text: body } } : {})
            },
            response: {
              status,
              statusText: "",
              httpVersion: "HTTP/1.1",
              cookies: [],
              headers: [{ name: "content-type", value: "text/html;charset=utf-8" }, ...headers],
              content: { size: text.length, mimeType: "text/html", text },
              redirectURL: status === 303 ? origin + "/secure" : "",
              headersSize: -1,
              bodySize: text.length
            },
            cache: {},
            timings: { send: 0, wait: 0, receive: 0 }
          })
          const file = path.join(directory(), "form-redirect.har")
          fs.writeFileSync(
            file,
            JSON.stringify({
              log: {
                version: "1.2",
                creator: { name: "local regression", version: "1" },
                entries: [
                  entry(
                    "GET",
                    "/login",
                    200,
                    "<form action=\"/authenticate\" method=\"post\"><label>Username<input name=\"username\"></label><label>Password<input name=\"password\" type=\"password\"></label><button>Login</button></form>"
                  ),
                  entry("POST", "/authenticate", 303, "", [{ name: "location", value: origin + "/secure" }]),
                  entry("GET", "/secure", 200, "<p>You logged into a secure area!</p>")
                ]
              }
            })
          )
          const page = yield* SharedContext.newPage
          yield* page.route("**/*", yield* Route.fromHar(file).pipe(Effect.provide(NodeFileSystem.layer)))
          yield* page.goto(origin + "/login")
          yield* page.getByLabel("Username").fill("tomsmith")
          yield* page.getByLabel("Password").fill("SuperSecretPassword!")
          yield* page.getByRole("button", { name: "Login" }).click()
          yield* page.getByText("You logged into a secure area!").pipe(Expect.toBeVisible)
        }), timeout)

      it.effect("shows page code nothing of the library's in a stack it reads or logs", () =>
        Effect.gen(function*() {
          const page = yield* SharedContext.newPage
          const trace = yield* Trace.record(page)
          const logged = yield* ConsoleMessage.next(page)
          const stack = yield* page.evaluateInMainWorld(() => {
            const stack = new Error("diagnostic").stack ?? ""
            console.log(stack)
            return stack
          })
          const message = yield* logged
          const out = path.join(directory(), "trace.zip")
          yield* trace.exportTrace(out)
          const archived = lines((yield* unzip(out)).get("trace.trace")).find((event) => event.type === "console")
          assert.notMatch(JSON.stringify(message.stackTrace), /strider/i)
          assert.strictEqual(message.text, stack)
          assert.strictEqual(archived?.text, stack)
          assert.notMatch(stack, /strider|settle/i)
        }).pipe(Effect.scoped), timeout)

      it.effect(
        "records a trace that nests in the program's spans, with screenshots, console, errors and network",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(
              `<button onclick="console.log('bought'); setTimeout(() => { throw new Error('boom') })">Buy</button>`
            )
            const out = path.join(directory(), "trace.zip")
            const buy = Effect.fn("buy")(function*(page: Page.Page) {
              yield* page.goto(url)
              yield* page.getByRole("button", { name: "Buy" }).click()
              yield* page.title
            })
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const trace = yield* Trace.record(page, { screenshots: "perAction", network: true })
              yield* buy(page)
              yield* Effect.sleep("300 millis")
              yield* trace.exportTrace(out)
            }))
            const files = yield* unzip(out)
            const events = lines(files.get("trace.trace"))
            assert.deepInclude(events[0], { version: 9, type: "context-options", origin: "library" })
            const group = events.find((event) => event.type === "before" && event.title === "buy")
            const click = events.find((event) => event.type === "before" && event.title === "Locator.click")
            assert.isDefined(group)
            assert.deepInclude(click, { class: "Locator", method: "click", parentId: group.callId })
            const source = new URL(import.meta.url).pathname
            const sourceLines = fs.readFileSync(source, "utf8").split("\n")
            for (
              const [step, expression] of [[click, "page.getByRole(\"button\", { name: \"Buy\" }).click()"], [
                events.find((event) => event.type === "before" && event.title === "Page.title"),
                "page.title"
              ]] as const
            ) {
              const line = sourceLines.findIndex((line) => line.trim() === `yield* ${expression}`)
              const column = expression === "page.title"
                ? sourceLines[line]!.indexOf("title") + 1
                : sourceLines[line]!.indexOf(".click()") + 2
              assert.deepInclude(step.stack[0], { file: source, line: line + 1, column })
            }
            assert.strictEqual(group.stack[0].file, source)
            const archivedSource = `src/${createHash("sha1").update(source).digest("hex")}.ts`
            assert.strictEqual(text(files.get(archivedSource)), fs.readFileSync(source, "utf8"))
            const shot = events.find((event) => event.type === "screenshot" && event.callId === click.callId)
            assert.isDefined(shot)
            assert.deepStrictEqual(Array.from(files.get(shot.file)!.slice(1, 4)), [0x50, 0x4e, 0x47])
            assert.isDefined(events.find((event) => event.type === "console" && event.text === "bought"))
            const thrown = events.find((event) => event.type === "event" && event.method === "pageError")
            assert.include(thrown.params.error.error.message, "boom")
            const network = lines(files.get("trace.network"))
            // Firefox writes the URL with its quotes escaped
            assert.isDefined(network.find((line) =>
              line.type === "resource-snapshot" && new URL(line.snapshot.request.url).pathname === "/fixture" &&
              line.snapshot.response.status === 200
            ))
          }),
        timeout
      )

      it.effect(
        "omits oversized bodies in a solo HAR and enforces each overlapping HAR and trace limit",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            const { origin } = yield* site
            const urlFor = (html: string) => `${origin}/fixture?html=${encodeURIComponent(html)}`
            yield* page.goto(urlFor("<title>Body limits</title>"))
            const soloBody = "solo".repeat(8)
            const sharedBody = "shared".repeat(8)
            const soloUrl = urlFor(soloBody)
            const sharedUrl = urlFor(sharedBody)
            const fetchBody = Effect.fnUntraced(function*(url: string) {
              const ended = yield* NetworkRequestEnd.next(page, { url, end: "finished" })
              const body = yield* page.evaluateInMainWorld((url) => fetch(url).then((response) => response.text()), url)
              yield* ended
              return body
            })

            const harOptions: Har.Options = { content: "embed", url: /\/fixture\?/ }
            const smaller = yield* Har.record(page, harOptions).pipe(NetworkResponse.withBodyLimit(16))
            assert.strictEqual(yield* fetchBody(soloUrl), soloBody)

            const trace = yield* Trace.record(page, { network: true }).pipe(NetworkResponse.withBodyLimit(16))
            const larger = yield* Har.record(page, harOptions).pipe(NetworkResponse.withBodyLimit(64))
            assert.strictEqual(yield* fetchBody(sharedUrl), sharedBody)

            const out = yield* Effect.acquireRelease(
              Effect.sync(directory),
              (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true }))
            )
            const smallerFile = path.join(out, "smaller.har")
            const largerFile = path.join(out, "larger.har")
            const traceFile = path.join(out, "smaller.zip")
            yield* smaller.exportHar(smallerFile)
            yield* larger.exportHar(largerFile)
            yield* trace.exportTrace(traceFile)

            const assertBody = (entries: ReadonlyArray<HarEntry>, url: string, body?: string) => {
              const entry = entries.find((entry) => entry.request.url === url)
              assert.isDefined(entry, url)
              assert.strictEqual(entry.response.status, 200)
              assert.strictEqual(entry.response.content.text, body)
              assert.isUndefined(entry.response.content._file)
            }
            const readHar = (file: string): ReadonlyArray<HarEntry> =>
              JSON.parse(fs.readFileSync(file, "utf8")).log.entries
            const smallerEntries = readHar(smallerFile)
            assertBody(smallerEntries, soloUrl)
            assertBody(smallerEntries, sharedUrl)
            assertBody(readHar(largerFile), sharedUrl, sharedBody)

            const files = yield* unzip(traceFile)
            const traceEntries: ReadonlyArray<HarEntry> = lines(files.get("trace.network"))
              .filter((line) => line.type === "resource-snapshot")
              .map((line) => line.snapshot)
            const traceEntry = traceEntries.find((entry) => entry.request.url === sharedUrl)
            assert.isDefined(traceEntry, sharedUrl)
            assert.strictEqual(traceEntry.response.status, 200)
            assert.isUndefined(traceEntry.response.content._file)
            assert.isUndefined(traceEntry.response.content.text)
          })),
        timeout
      )
      it.effect(
        "records what the page reads from a route's concatenated or incomplete gzip body",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(`${origin}/fixture?html=ready`)
            const out = yield* Effect.acquireRelease(
              Effect.sync(directory),
              (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true }))
            )
            const file = path.join(out, "gzip.har")
            const har = yield* Har.record(page, { content: "embed" })
            const first = gzipSync("first")
            const expected: Record<string, string | undefined> = {}
            const actual: Record<string, string | undefined> = {}
            for (
              const [key, bytes] of [
                ["concatenated", Buffer.concat([first, gzipSync("second")])],
                ["truncated", first.subarray(0, -4)],
                ["invalid", Buffer.from("oops")]
              ] as const
            ) {
              const url = `${origin}/${key}.txt`
              yield* page.route(url, () =>
                Route.fulfill(HttpServerResponse.uint8Array(bytes, {
                  contentType: "text/plain",
                  headers: { "content-encoding": "gzip" }
                })))
              const ended = yield* NetworkRequestEnd.next(page, { url })
              const responded = yield* NetworkResponse.next(page, { url, body: (message) => message.text })
              const body = yield* page.evaluateInMainWorld(
                (url) => fetch(url).then((r) => r.text()).catch(() => null),
                url
              )
              yield* ended
              // Firefox reads just the first gzip member and accepts a missing length trailer.
              if (key === "concatenated") assert.include(["first", "firstsecond"], body)
              if (body !== null) {
                expected[key] = body
                actual[key] = (yield* responded).body
              }
              expected[url] = body ?? undefined
            }
            yield* har.exportHar(file)
            const entries: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(file, "utf8")).log.entries
            for (const entry of entries) {
              if (entry.request.url in expected) actual[entry.request.url] = entry.response.content.text
            }
            assert.deepStrictEqual(actual, expected)
          }),
        timeout
      )

      it.effect(
        "records the bodies routes fulfilled hops with, in a HAR and a network trace",
        () =>
          Effect.gen(function*() {
            const { origin } = yield* site
            const jsonUrl = `${origin}/fulfilled.json`
            const gzipUrl = `${origin}/fulfilled.txt`
            const cssUrl = `${origin}/fulfilled.css`
            const json = `{"ok":true}`
            const gzipped = "compressed text ".repeat(8)
            const css = "body { color: red }"
            const out = yield* Effect.acquireRelease(
              Effect.sync(directory),
              (dir) => Effect.sync(() => fs.rmSync(dir, { recursive: true, force: true }))
            )
            const harFile = path.join(out, "fulfilled.har")
            const traceFile = path.join(out, "fulfilled.zip")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(`${origin}/fixture?html=${encodeURIComponent("<title>Fulfilled</title>")}`)
              yield* page.route(jsonUrl, () =>
                Route.fulfill(HttpServerResponse.text(json, { contentType: "application/json" })))
              yield* page.route(gzipUrl, () =>
                Route.fulfill(HttpServerResponse.uint8Array(gzipSync(gzipped), {
                  contentType: "text/plain",
                  headers: { "content-encoding": "gzip" }
                })))
              yield* page.route(cssUrl, () =>
                Route.fulfill(HttpServerResponse.text(css, { status: 404, contentType: "text/css" })))
              const har = yield* Har.record(page, { content: "embed" })
              const trace = yield* Trace.record(page, { network: true })
              for (const url of [jsonUrl, gzipUrl]) {
                const ended = yield* NetworkRequestEnd.next(page, { url })
                yield* page.evaluateInMainWorld((url) =>
                  fetch(url).then((response) =>
                    response.text()
                  ), url)
                yield* ended
              }
              const ended = yield* NetworkRequestEnd.next(page, { url: cssUrl })
              yield* page.evaluateInMainWorld((url) => {
                const link = document.createElement("link")
                link.rel = "stylesheet"
                link.href = url
                document.head.append(link)
              }, cssUrl)
              yield* ended
              yield* har.exportHar(harFile)
              yield* trace.exportTrace(traceFile)
            }))

            const files = yield* unzip(traceFile)
            const harEntries: ReadonlyArray<HarEntry> = JSON.parse(fs.readFileSync(harFile, "utf8")).log.entries
            const traceEntries: ReadonlyArray<HarEntry> = lines(files.get("trace.network"))
              .filter((line) => line.type === "resource-snapshot")
              .map((line) => line.snapshot)
            const recorded = (entries: ReadonlyArray<HarEntry>) => {
              const of = (url: string) => {
                const entry = entries.find((entry) => entry.request.url === url)
                if (entry === undefined) return "no entry"
                const { _file, text: body } = entry.response.content
                return {
                  status: entry.response.status,
                  body: _file === undefined ? body : text(files.get(_file))
                }
              }
              return { json: of(jsonUrl), gzip: of(gzipUrl), css: of(cssUrl) }
            }
            const expected = {
              json: { status: 200, body: json },
              gzip: { status: 200, body: gzipped },
              css: { status: 404, body: css }
            }
            assert.deepStrictEqual(
              { har: recorded(harEntries), trace: recorded(traceEntries) },
              { har: expected, trace: expected }
            )
          }),
        timeout
      )

      it.effect(
        "leaves a script's body out of a trace unless asked, keeping a fetched script's, and a HAR's",
        () =>
          Effect.gen(function*() {
            const tag = crypto.randomUUID()
            const script = (js: string) => `/script?js=${encodeURIComponent(js)}`
            const url = yield* fixture(
              `<script src="${script(`window.loaded = "${tag}"`)}"></script>
<script>window.fetched = fetch(${JSON.stringify(script(`"fetched ${tag}"`))}).then((r) => r.text())</script>`
            )
            const loaded = new URL(script(`window.loaded = "${tag}"`), url).href
            const fetched = new URL(script(`"fetched ${tag}"`), url).href
            const out = directory()
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const omitting = yield* Trace.record(page, { network: true })
              const including = yield* Trace.record(page, { network: true, includeScriptBodies: true })
              const har = yield* Har.record(page, { content: "embed", url: /\/script\?/ })
              // The responses' bodies, read once their hops have finished: the exports then have them
              const loadedResponse = yield* NetworkResponse.next(page, { url: loaded, body: (message) => message.text })
              const fetchedResponse = yield* NetworkResponse.next(page, {
                url: fetched,
                body: (message) => message.text
              })
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => (window as unknown as { fetched: Promise<string> }).fetched)
              yield* loadedResponse
              yield* fetchedResponse
              yield* har.entries.waitFor((count) => count === 2)
              yield* omitting.exportTrace(path.join(out, "omitting.zip"))
              yield* including.exportTrace(path.join(out, "including.zip"))
              yield* har.exportHar(path.join(out, "scripts.har"))
            }))
            const bodies = Effect.fnUntraced(function*(file: string) {
              const files = yield* unzip(path.join(out, file))
              const entries = lines(files.get("trace.network"))
                .filter((line) => line.type === "resource-snapshot")
                .map((line) => line.snapshot)
              const body = (url: string) => {
                const entry = entries.find((entry) => entry.request.url === url)
                assert.isDefined(entry, `${url} in ${file}: ${entries.map((entry) => entry.request.url).join(", ")}`)
                return entry.response.content._file === undefined
                  ? undefined
                  : text(files.get(entry.response.content._file))
              }
              return { loaded: body(loaded), fetched: body(fetched) }
            })
            assert.deepStrictEqual(yield* bodies("omitting.zip"), {
              loaded: undefined,
              fetched: `"fetched ${tag}"`
            })
            assert.deepStrictEqual(yield* bodies("including.zip"), {
              loaded: `window.loaded = "${tag}"`,
              fetched: `"fetched ${tag}"`
            })
            const entries: ReadonlyArray<HarEntry> = JSON.parse(
              fs.readFileSync(path.join(out, "scripts.har"), "utf8")
            ).log.entries
            assert.strictEqual(
              entries.find((entry) => entry.request.url === loaded)?.response.content.text,
              `window.loaded = "${tag}"`
            )
          }),
        timeout
      )

      it.effect(
        "records the emulation its context was created with in a trace's header, and no secret",
        () =>
          Effect.gen(function*() {
            // Stock WebKit sizes the window at a device scale of 1 and can't set the user agent
            const deviceScaleFactor = (yield* fullySupports("emulation.viewport")) ? 2 : 1
            const userAgent = (yield* supports("emulation.userAgent")) ? { userAgent: "custom-ua" } : {}
            const out = path.join(directory(), "trace.zip")
            yield* Effect.scoped(Effect.gen(function*() {
              const context = yield* Browser.newContext({
                emulation: {
                  viewport: { width: 500, height: 600, deviceScaleFactor, mobile: false },
                  ...userAgent,
                  extraHTTPHeaders: { "x-secret": "secret-header" }
                }
              })
              const page = yield* context.newPage
              const trace = yield* Trace.record(page)
              yield* trace.exportTrace(out)
            }))
            const files = yield* unzip(out)
            assert.deepStrictEqual(lines(files.get("trace.trace"))[0].options, {
              viewport: { width: 500, height: 600 },
              deviceScaleFactor,
              isMobile: false,
              ...userAgent
            })
            for (const [name, content] of files) assert.notInclude(text(content), "secret-header", name)
          }),
        timeout
      )

      it.effect(
        "records a dialog handler's decision as a top-level step after the action that opened the dialog",
        () =>
          Effect.scoped(Effect.gen(function*() {
            if (!(yield* supports("prompts"))) return
            const kind = (yield* supports("prompts.kind")) ? "alert" : "unknown"
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<p>dialogs</p>"))
            const trace = yield* Trace.record(page)
            // Registered inside a span of the caller's, which the decision's step isn't nested in
            yield* Dialog.handle(page, Dialog.acceptAll).pipe(Effect.withSpan("register"))
            yield* page.evaluateInMainWorld(() => alert("accepted"))
            yield* Effect.scoped(Effect.gen(function*() {
              yield* Dialog.handle(page, () => Effect.fail("no answer"))
              yield* page.evaluateInMainWorld(() => alert("left to the policy"))
            }))
            const out = path.join(directory(), "dialogs.zip")
            yield* trace.exportTrace(out)
            const events = lines((yield* unzip(out)).get("trace.trace"))
            const steps = events.filter((event) => event.type === "before" && event.parentId === undefined)
            assert.deepStrictEqual(steps.map((step) => step.title), [
              "Page.evaluateInMainWorld",
              "Dialog.handle",
              "Page.evaluateInMainWorld",
              "Dialog.handle"
            ])
            const decisions = steps.filter((step) => step.title === "Dialog.handle")
            for (const decision of decisions) {
              assert.strictEqual(decision.params["browser.page.id"], page.id)
              assert.strictEqual(decision.params["browser.dialog.kind"], kind)
            }
            const ends = decisions.map((decision) =>
              events.find((event) => event.type === "after" && event.callId === decision.callId)
            )
            assert.isUndefined(ends[0].error)
            assert.strictEqual(ends[1].error?.message, "no answer")
          })),
        timeout
      )

      it.effect(
        "exports an action that has started as a step in flight, in every recording of its page",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<button>Click</button>"))
            // Two recordings with snapshots cover the page, as a test runner's own trace and a test's do
            yield* Trace.record(page, { domSnapshots: true, network: true })
            const trace = yield* Trace.record(page, { domSnapshots: true, network: true })
            // Its element never appears, so the click is still waiting when the trace is exported
            const click = yield* page.getByText("Missing", { exact: true }).click().pipe(
              Effect.ignore,
              Effect.forkChild({ startImmediately: true })
            )
            const out = path.join(directory(), "in-flight.zip")
            yield* trace.exportTrace(out)
            yield* Fiber.interrupt(click)
            const titles = lines((yield* unzip(out)).get("trace.trace"))
              .filter((event) => event.type === "before").map((event) => event.title)
            assert.include(titles, "Locator.click")
          })),
        timeout
      )

      it.effect(
        "captures completed locator expectations, including their final state after failure",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<p>initial</p>"))
            const trace = yield* Trace.record(page, { screenshots: "perAction", domSnapshots: true, network: true })
            yield* page.locator("p").pipe(Expect.toHaveText("initial"))
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => {
                document.querySelector("p")!.textContent = "final"
              }, 50)
            })
            const failure = yield* page.locator("p").pipe(
              Expect.toHaveText("missing"),
              Operation.named("check final state"),
              Deadline.within("300 millis"),
              Effect.flip
            )
            assert.isTrue(Expect.isExpectationFailed(failure))
            // As the trace captures it: a capture that hides the caret restyles the page first, and Chromium's
            // repaint can move a glyph's antialiasing by a pixel
            const final = yield* page.screenshot({ caret: "initial" })
            const out = path.join(directory(), "expectations.zip")
            yield* trace.exportTrace(out)
            const files = yield* unzip(out)
            const events = lines(files.get("trace.trace"))
            const checks = events.filter((event) => event.type === "before" && event.title === "Expect.toHaveText")
            assert.lengthOf(checks, 2)
            const shots = checks.map((check) => {
              const matching = events.filter((event) => event.type === "screenshot" && event.callId === check.callId)
              assert.lengthOf(matching, 1)
              assert.isFalse(
                events.some((event) => event.type === "frame-snapshot" && event.snapshot.callId === check.callId)
              )
              return files.get(matching[0].file)!
            })
            assert.deepStrictEqual(shots[1], final)
            assert.notDeepEqual(shots[0], final)
            const failed = events.find((event) => event.type === "after" && event.callId === checks[1].callId)
            assert.include(JSON.stringify(failed.error), "ExpectationFailed")
          })),
        timeout
      )

      it.effect(
        "returns an expired expectation when its completion screenshot cannot finish",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(yield* fixture("<p>busy</p>"))
            const trace = yield* Trace.record(page, { screenshots: "perAction" })
            // The page's main thread never yields again, so neither the check nor a screenshot can finish
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => {
                while (true) {
                  // busy
                }
              }, 0)
            })
            const settled = yield* page.locator("p").pipe(
              Expect.toHaveText("missing"),
              Deadline.within("300 millis"),
              Effect.flip,
              Effect.asSome,
              Effect.raceFirst(
                Effect.promise(() =>
                  new Promise<Option.Option<unknown>>((resolve) => setTimeout(() => resolve(Option.none()), 10_000))
                )
              )
            )
            assert.isTrue(Option.isSome(settled), "the expectation did not return within 10 s of its 300 ms deadline")
            if (Option.isSome(settled)) assert.isTrue(Expect.isExpectationFailed(settled.value))
            const out = path.join(directory(), "hung-expectation.zip")
            yield* trace.exportTrace(out)
            const events = lines((yield* unzip(out)).get("trace.trace"))
            assert.isFalse(events.some((event) => event.type === "screenshot"))
            const check = events.find((event) => event.type === "before" && event.title === "Expect.toHaveText")
            assert.include(
              JSON.stringify(events.find((event) => event.type === "after" && event.callId === check.callId).error),
              "ExpectationFailed"
            )
          })),
        timeout
      )

      it.effect(
        "returns an expired action when its completion screenshot cannot finish",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* Browser.newPage()
            yield* page.goto(yield* fixture("<button>busy</button>"))
            const trace = yield* Trace.record(page, { screenshots: "perAction" })
            // The page's main thread never yields again, so neither the action nor a screenshot can finish
            yield* page.evaluateInMainWorld(() => {
              setTimeout(() => {
                while (true) {
                  // busy
                }
              }, 0)
            })
            const settled = yield* page.locator("button").click().pipe(
              Deadline.within("300 millis"),
              Effect.flip,
              Effect.asSome,
              Effect.raceFirst(
                Effect.promise(() =>
                  new Promise<Option.Option<unknown>>((resolve) => setTimeout(() => resolve(Option.none()), 10_000))
                )
              )
            )
            assert.isTrue(Option.isSome(settled), "the action did not return within 10 s of its 300 ms deadline")
            if (Option.isSome(settled)) {
              assert.isTrue(Deadline.isTimeout(settled.value))
              if (Deadline.isTimeout(settled.value)) assert.strictEqual(settled.value.operation, "Locator.click")
            }
            const out = path.join(directory(), "hung-action.zip")
            yield* trace.exportTrace(out)
            const events = lines((yield* unzip(out)).get("trace.trace"))
            assert.isFalse(events.some((event) => event.type === "screenshot"))
            const check = events.find((event) => event.type === "before" && event.title === "Locator.click")
            assert.include(
              JSON.stringify(events.find((event) => event.type === "after" && event.callId === check.callId).error),
              "Timeout"
            )
          })),
        timeout
      )

      it.effect(
        "keeps expectation screenshots off by default and when explicitly disabled",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(yield* fixture("<p>ready</p>"))
            for (const options of [undefined, { screenshots: "off" as const }]) {
              const trace = yield* Trace.record(page, options)
              yield* page.locator("p").pipe(Expect.toHaveText("ready"))
              const failure = yield* page.locator("p").pipe(
                Expect.toHaveText("missing"),
                Deadline.within("100 millis"),
                Effect.flip
              )
              assert.isTrue(Expect.isExpectationFailed(failure))
              const out = path.join(directory(), "off.zip")
              yield* trace.exportTrace(out)
              const events = lines((yield* unzip(out)).get("trace.trace"))
              assert.isFalse(events.some((event) => event.type === "screenshot"))
            }
          })),
        timeout
      )

      it.effect(
        "captures the action phase when the page engine applies a select option",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(
              yield* fixture("<select><option value=\"a\">A</option><option value=\"b\">B</option></select>")
            )
            const trace = yield* Trace.record(page, { domSnapshots: true, network: true, screenshots: "perAction" })
            yield* page.locator("select").selectOption({ value: "b" })
            const out = path.join(directory(), "select-action.zip")
            yield* trace.exportTrace(out)
            const events = lines((yield* unzip(out)).get("trace.trace"))
            const step = events.find((event) => event.type === "before" && event.title === "Locator.selectOption")!
            const snapshots = events.filter((event) => event.type === "frame-snapshot").map((event) => event.snapshot)
            const phases = snapshots.filter((snapshot) => snapshot.callId === step.callId && snapshot.isMainFrame)
            assert.deepStrictEqual(phases.map((snapshot) => snapshot.phase), ["before", "action", "after"])
            const action = phases.find((snapshot) => snapshot.phase === "action")!
            const select = find(expand(snapshots, action), (node) => node[0] === "SELECT")!
            assert.strictEqual(select[1].__playwright_target__, "")
            assert.deepStrictEqual(
              events.filter((event) => event.type === "screenshot" && event.callId === step.callId)
                .map((event) => event.phase),
              ["before", "action", "after"]
            )
          })),
        timeout
      )

      it.effect(
        "records DOM snapshots of every frame before, at the input of, and after each action, its target marked and its secrets redacted, and screenshots in each phase",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const inner = `${served.origin}/fixture?html=${encodeURIComponent(`<p id="inner">inner</p>`)}`
            const url = yield* fixture(
              `<style>p { color: red }</style><p __proto__="kept">hello</p><input id="name"><input id="secret" type="password"><iframe src="${inner}"></iframe><div id="host"></div><button onclick="this.textContent = 'Done'">Go</button><script>
                const sheet = new CSSStyleSheet()
                sheet.replaceSync("button { font-weight: bold }")
                document.adoptedStyleSheets = [sheet]
                document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<span>shadow</span>"
              </script>`
            )
            const strict = path.join(directory(), "strict.zip")
            const local = path.join(directory(), "local.zip")
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const trace = yield* Trace.record(page, { domSnapshots: true, network: true, screenshots: "perAction" })
              yield* page.goto(url, { waitUntil: "load" })
              yield* page.locator("#name").fill("Ada")
              yield* page.locator("#secret").fill(Redacted.make("hunter2"))
              yield* page.getByRole("button", { name: "Go" }).click()
              yield* page.screenshot()
              yield* page.setContent("<h1>Replacement fixture</h1>")
              yield* trace.exportTrace(strict)
              yield* trace.exportTrace(local).pipe(Diagnostics.withPreset("local"))
            }))
            const events = lines((yield* unzip(strict)).get("trace.trace"))
            const snapshots = events.filter((event) => event.type === "frame-snapshot").map((event) => event.snapshot)
            const replacement = events.find((event) => event.type === "before" && event.title === "Page.setContent")!
            assert.isDefined(replacement)
            const replaced = snapshots.filter((each) => each.callId === replacement.callId && each.isMainFrame)
            assert.isDefined(replaced.find((each) => each.phase === "before"))
            const replacedAfter = replaced.find((each) => each.phase === "after")
            assert.isDefined(replacedAfter)
            assert.isDefined(
              find(
                expand(snapshots, replacedAfter),
                (node) => node[0] === "H1" && textOf(node) === "Replacement fixture"
              )
            )
            const click = events.find((event) => event.type === "before" && event.title === "Locator.click")!
            const main = (phase: string) =>
              snapshots.find((each) => each.callId === click.callId && each.phase === phase && each.isMainFrame)
            const before = main("before")
            const after = main("after")
            const seen = JSON.stringify(
              snapshots.map((each) => [each.callId, each.phase, each.isMainFrame, each.frameUrl])
            )
            assert.isDefined(before, seen)
            assert.isDefined(after, seen)
            const tree = (snapshot: Record<string, any>) => expand(snapshots, snapshot)
            const button = (snapshot: Record<string, any>) => find(tree(snapshot), (node) => node[0] === "BUTTON")!
            const action = main("action")
            assert.isDefined(action, seen)
            assert.strictEqual(textOf(button(before)), "Go")
            assert.strictEqual(textOf(button(action)), "Go")
            assert.strictEqual(textOf(button(after)), "Done")
            assert.strictEqual(button(action)[1]["__playwright_target__"], "")
            assert.strictEqual(button(after)[1]["__playwright_target__"], "")
            assert.isUndefined(button(before)[1]["__playwright_target__"])
            // An action's screenshots are taken in each of its phases; a navigation writes no input, so has no action
            // phase, and a read such as Page.screenshot takes snapshots around it but no screenshot of its own
            const files = yield* unzip(strict)
            const phasesOf = (type: "screenshot" | "frame-snapshot", step: Record<string, any>) =>
              events.filter((event) =>
                event.type === type &&
                (type === "screenshot" ? event.callId : event.snapshot.callId) === step.callId &&
                (type === "screenshot" || event.snapshot.isMainFrame)
              ).map((event) => type === "screenshot" ? event.phase : event.snapshot.phase)
            assert.deepStrictEqual(phasesOf("screenshot", click), ["before", "action", "after"])
            for (const shot of events.filter((event) => event.type === "screenshot" && event.callId === click.callId)) {
              assert.strictEqual(shot.file, `screenshots/${click.callId}-${shot.phase}.png`)
              assert.deepStrictEqual(Array.from(files.get(shot.file)!.slice(1, 4)), [0x50, 0x4e, 0x47])
            }
            assert.deepStrictEqual(phasesOf("frame-snapshot", click), ["before", "action", "after"])
            const navigation = events.find((event) => event.type === "before" && event.title === "Page.goto")!
            assert.deepStrictEqual(phasesOf("screenshot", navigation), ["before", "after"])
            assert.deepStrictEqual(phasesOf("frame-snapshot", navigation), ["before", "after"])
            const screenshot = events.find((event) => event.type === "before" && event.title === "Page.screenshot")!
            assert.isDefined(screenshot)
            assert.deepStrictEqual(phasesOf("frame-snapshot", screenshot), ["before", "after"])
            assert.deepStrictEqual(phasesOf("screenshot", screenshot), [])
            // Live state, in the viewer's attributes
            const input = (id: string) => find(tree(after), (node) => node[0] === "INPUT" && node[1].id === id)!
            // An attribute that shares its name with an object's prototype accessor is recorded like any other
            const paragraph = find(tree(after), (node) => node[0] === "P" && textOf(node) === "hello")!
            assert.deepStrictEqual(Object.entries(paragraph[1]), [["__proto__", "kept"]])
            assert.strictEqual(input("name")[1]["__playwright_value_"], "Ada")
            assert.strictEqual(input("secret")[1]["__playwright_value_"], "REDACTED")
            assert.notInclude(JSON.stringify(snapshots), "__strider_secret__")
            assert.notInclude(JSON.stringify(snapshots), "hunter2")
            assert.isDefined(
              find(tree(after), (node) =>
                node[0] === "template" && node[1]["__playwright_shadow_root_"] === "open" && textOf(node) === "shadow")
            )
            assert.isDefined(
              find(tree(after), (node) =>
                node[0] === "template" && String(node[1]["__playwright_style_sheet_"]).includes("font-weight"))
            )
            assert.include(
              textOf(
                find(tree(after), (node) =>
                  node[0] === "STYLE")!
              ),
              "color"
            )
            // The iframe points at its frame's own snapshot, for the same call and phase
            const iframe = find(tree(after), (node) =>
              node[0] === "IFRAME")!
            const frameId = String(iframe[1].src).replace("/snapshot/", "")
            const framed = snapshots.find((each) =>
              each.callId === click.callId && each.phase === "after" && each.frameId === frameId
            )
            assert.isDefined(framed, String(iframe[1].src))
            assert.isDefined(find(expand(snapshots, framed), (node) =>
              node[0] === "P" && node[1].id === "inner"))
            // What didn't change since the frame's last capture is a reference to it
            assert.include(JSON.stringify(after.html), "[[")
            // A local export keeps the secret
            const kept = lines((yield* unzip(local)).get("trace.trace"))
              .filter((event) =>
                event.type === "frame-snapshot"
              ).map((event) => event.snapshot)
            assert.include(JSON.stringify(kept), "hunter2")
          }),
        timeout
      )

      it.effect(
        "records screencast frames, the browser's own where it has them, or polled",
        () =>
          Effect.gen(function*() {
            const url = yield* fixture(
              `<p id="t"></p><script>setInterval(() => t.textContent = Date.now(), 50)</script>`
            )
            let writesJpeg = false
            for (const screencast of ["native", { polled: "100 millis" }] as const) {
              const out = path.join(directory(), "frames.zip")
              const recorded = yield* Effect.scoped(Effect.gen(function*() {
                const page = yield* SharedContext.newPage
                const body = page.locator("body")
                assert(body instanceof LocatorImpl)
                writesJpeg = body.owner.runtime.model.adapter.writesJpeg
                const trace = yield* Trace.record(page, { screencast })
                yield* page.goto(url)
                yield* Effect.sleep("1 second")
                return yield* trace.exportTrace(out)
              })).pipe(Effect.exit)
              if (
                screencast === "native" && !(yield* supports("capability.screencast")) &&
                !(yield* supports("capability.video"))
              ) {
                // A browser with neither its own frames nor a video says so; polling is every backend's
                assert(recorded._tag === "Failure", String(recorded))
                continue
              }
              assert(recorded._tag === "Success", String(recorded))
              const files = yield* unzip(out)
              if (screencast === "native" && (yield* supports("capability.video"))) {
                // Firefox's own video of the page, WebM, with its size read from the file
                const videos = lines(files.get("trace.trace")).filter((event) => event.type === "video")
                assert.strictEqual(videos.length, 1)
                assert.deepStrictEqual(Array.from(files.get(videos[0].file)!.slice(0, 4)), [0x1a, 0x45, 0xdf, 0xa3])
                assert.isAbove(videos[0].width, 0)
                assert.isAbove(videos[0].height, 0)
                continue
              }
              const frames = lines(files.get("trace.trace")).filter((event) => event.type === "screencast-frame")
              assert.isAtLeast(frames.length, 2, JSON.stringify(screencast))
              // JPEG where the browser writes it itself, or PNG where its JPEG would be encoded in the page
              const jpeg = screencast === "native" || writesJpeg
              assert.deepStrictEqual(
                Array.from(files.get(frames[0].file)!.slice(0, 2)),
                jpeg ? [0xff, 0xd8] : [0x89, 0x50]
              )
              assert.isAbove(frames[0].width, 0)
            }
            assert.isDefined(Capability.Screencast)
          }),
        timeout
      )
    })
  })
