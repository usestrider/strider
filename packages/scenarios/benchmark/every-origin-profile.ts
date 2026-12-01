// What a permission granted for every origin costs a Firefox page's load: Strider only, three variants, rotated.
//   none:  no context has a permission for every origin
//   own:   the page's own context granted `notifications` for every origin
//   other: another context did, and the page's context didn't
// Each sample opens its contexts and page outside the timed region, then times `goto` to `load` of a page with 100
// subresources (40 images, 30 scripts, 30 stylesheets) and a same-origin iframe, none of them cacheable.
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { Browser } from "@usestrider/browser"
import { Firefox } from "@usestrider/browser/firefox"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as assert from "node:assert/strict"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as path from "node:path"

assert.equal(process.env["STRIDER_ENVIRONMENT"], "nix-integration")
const executablePath = process.env["STRIDER_FIREFOX"]
assert.ok(executablePath)
const output = path.resolve(process.argv[2]!)
const runs = Number(process.argv[3])
assert.ok(Number.isInteger(runs) && runs >= 3)
const warmup = 3

const variants = ["none", "own", "other"] as const
type Variant = typeof variants[number]
// A Latin square: each variant takes each position once in three rounds
const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1]]

const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64"
)
const page = (key: string) =>
  `<!doctype html><title>Many</title>${
    Array.from({ length: 30 }, (_, i) => `<link rel="stylesheet" href="/css/${i}.css?k=${key}">`).join("")
  }<iframe src="/frame?k=${key}"></iframe>${
    Array.from({ length: 40 }, (_, i) => `<img src="/img/${i}.png?k=${key}" width="1" height="1">`).join("")
  }${Array.from({ length: 30 }, (_, i) => `<script src="/js/${i}.js?k=${key}"></script>`).join("")}`
const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost")
  const key = url.searchParams.get("k") ?? ""
  const [type, body] = url.pathname.startsWith("/img/")
    ? ["image/png", pixel]
    : url.pathname.startsWith("/css/")
    ? ["text/css", "p { margin: 0 }"]
    : url.pathname.startsWith("/js/")
    ? ["text/javascript", "window.loaded = (window.loaded ?? 0) + 1"]
    : url.pathname === "/frame"
    ? ["text/html; charset=utf-8", "<!doctype html><title>Frame</title><p>frame</p>"]
    : url.pathname === "/page"
    ? ["text/html; charset=utf-8", page(key)]
    : ["text/plain", "not found"]
  response.writeHead(type === "text/plain" ? 404 : 200, { "content-type": type, "cache-control": "no-store" })
  response.end(body)
})
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const layer = Firefox.layer({ executablePath }).pipe(
  Layer.provide(NodeSocket.layerWebSocketConstructor),
  Layer.provideMerge(NodeServices.layer)
)
const runtime = ManagedRuntime.make(layer)

const sample = (variant: Variant, key: string) =>
  runtime.runPromise(Effect.scoped(Effect.gen(function*() {
    const context = yield* Browser.newContext()
    if (variant === "own") yield* context.grant(["notifications"])
    if (variant === "other") yield* (yield* Browser.newContext()).grant(["notifications"])
    const tab = yield* context.newPage
    const started = performance.now()
    yield* tab.goto(`${origin}/page?k=${key}`, { waitUntil: "load" })
    const ms = performance.now() - started
    const loaded = yield* tab.evaluateInMainWorld(() =>
      [
        Array.from(document.images).filter((img) => img.naturalWidth > 0).length,
        document.styleSheets.length,
        (window as unknown as { loaded?: number }).loaded ?? 0,
        document.querySelector("iframe")?.contentDocument?.title ?? ""
      ] as const
    )
    assert.deepEqual(loaded, [40, 30, 30, "Frame"])
    return ms
  })))

const samples: Array<{ variant: Variant; round: number; warmup: boolean; ms: number }> = []
const report = { status: "running", error: null as string | null, runs, warmup, origin, samples }
const save = () => fs.writeFileSync(output, JSON.stringify(report, null, 2))
try {
  for (let round = -warmup; round < runs; round++) {
    for (const index of orders[(round + warmup) % 3]!) {
      const variant = variants[index]!
      const ms = await sample(variant, `${variant}-${round}`)
      samples.push({ variant, round, warmup: round < 0, ms })
    }
    save()
  }
  report.status = "completed"
} catch (error) {
  report.status = "failed"
  report.error = String(error)
  process.exitCode = 1
} finally {
  save()
  await runtime.dispose()
  server.close()
}
