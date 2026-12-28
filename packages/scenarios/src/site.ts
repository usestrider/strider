/**
 * The local site both libraries' scenarios run against: one server, a page per scenario, and the pages the
 * measurements load. Nothing is sent anywhere else.
 */
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { gzipSync } from "node:zlib"

export interface Site {
  readonly origin: string
  readonly close: () => Promise<void>
}

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`

// A 1×1 PNG
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
)

/** What a page reads about the browser that runs it. */
const tells = `<script>
window.tells = (async () => {
  // A console argument whose stack is read when a CDP client has Runtime.enable on, which serializes it
  let runtimeEnabled = false
  const probe = new Error("probe")
  Object.defineProperty(probe, "stack", { get() { runtimeEnabled = true; return "" } })
  console.debug(probe)
  await new Promise((resolve) => setTimeout(resolve, 100))
  // Globals the page didn't make: the window's own names that a fresh frame's window hasn't
  const frame = document.createElement("iframe")
  document.body.append(frame)
  const fresh = new Set(Object.getOwnPropertyNames(frame.contentWindow))
  const added = Object.getOwnPropertyNames(window).filter((name) => !fresh.has(name) && name !== "tells")
  frame.remove()
  const gl = document.createElement("canvas").getContext("webgl")
  const debug = gl && gl.getExtension("WEBGL_debug_renderer_info")
  let notifications = "unknown"
  try { notifications = (await navigator.permissions.query({ name: "notifications" })).state } catch {}
  return {
    "navigator.webdriver": navigator.webdriver,
    "userAgent says HeadlessChrome": /HeadlessChrome/.test(navigator.userAgent),
    "Runtime.enable observed": runtimeEnabled,
    "window.chrome": typeof window.chrome,
    "window.chrome.runtime": typeof window.chrome?.runtime,
    "navigator.plugins.length": navigator.plugins.length,
    "navigator.languages": navigator.languages.join(","),
    "outer size": window.outerWidth + "×" + window.outerHeight,
    "inner size": window.innerWidth + "×" + window.innerHeight,
    "screen size": screen.width + "×" + screen.height,
    "Notification.permission / query": (typeof Notification === "undefined" ? "none" : Notification.permission) + " / " + notifications,
    "WebGL renderer": debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : "none",
    "globals added": added.join(", ") || "none"
  }
})()
</script>`

export const responseBody = (size: number, seed = 0): Buffer => {
  const buffer = Buffer.allocUnsafe(size)
  const offset = seed * 97
  for (let i = 0; i < size; i++) buffer[i] = (i * 31 + (i >>> 8) + offset) & 255
  return buffer
}

const largeBodySize = 4 * 1024 * 1024
const bodies = new Map<string, Buffer>([
  ["4096:0", responseBody(4096, 0)],
  ...[0, 1, 2, 3].map((seed): [string, Buffer] => [`${largeBodySize}:${seed}`, responseBody(largeBodySize, seed)])
])
const gzipBodies = new Map<number, Buffer>([
  [largeBodySize, gzipSync(bodies.get(`${largeBodySize}:0`)!)]
])

const routes: Record<
  string,
  (
    url: URL,
    request: http.IncomingMessage
  ) => { status?: number; type?: string; headers?: Record<string, string>; body: string | Buffer; delay?: number }
> = {
  "/benchmark/body": (url) => {
    const size = Number(url.searchParams.get("size"))
    const seed = Number(url.searchParams.get("seed") ?? "0")
    return {
      type: "application/octet-stream",
      headers: { "cache-control": "no-store" },
      body: bodies.get(`${size}:${seed}`) ?? Buffer.alloc(0)
    }
  },
  "/benchmark/body-gzip": (url) => {
    const size = Number(url.searchParams.get("size"))
    const body = gzipBodies.get(size)
    return body === undefined
      ? { status: 404, type: "text/plain", headers: { "cache-control": "no-store" }, body: "not found" }
      : {
        type: "application/octet-stream",
        headers: { "content-encoding": "gzip", "cache-control": "no-store" },
        body
      }
  },
  "/benchmark/body-redirect": (url) => {
    const size = url.searchParams.get("size") ?? "0"
    const seed = url.searchParams.get("seed")
    const location = seed === null
      ? `/benchmark/body?size=${encodeURIComponent(size)}`
      : `/benchmark/body?size=${encodeURIComponent(size)}&seed=${encodeURIComponent(seed)}`
    return {
      status: 302,
      type: "text/plain",
      headers: { location, "cache-control": "no-store" },
      body: ""
    }
  },
  "/benchmark": () => ({
    body: page(
      "Benchmark",
      `<h1>Benchmark</h1><label>Name <input></label><button onclick="document.querySelector('#count').textContent = String(Number(document.querySelector('#count').textContent) + 1)">Increment</button><p id="count">0</p>`
    )
  }),
  "/benchmark-scroll-layout": () => ({
    body: page(
      "Scrolling layout",
      `<div style="height:200px;overflow:auto"><button onclick="document.querySelector('#count').textContent = String(Number(document.querySelector('#count').textContent) + 1)">Increment</button><div style="height:1200px"></div></div><p id="count">0</p>`
    )
  }),
  // A button at a fixed point, with a cross-site frame beside it when `frame` is set, holding the same page without
  // a frame: the frame's origin is localhost, the page's 127.0.0.1. With `frame=drawn`, the frame tells the page
  // once it has run two animation frames, and the page shows it in #drawn
  "/benchmark-mouse": (url) => ({
    body: page(
      "Mouse benchmark",
      `<button style="position:fixed;left:10px;top:10px;width:100px;height:30px" onclick="document.querySelector('#count').textContent = String(Number(document.querySelector('#count').textContent) + 1)">Increment</button><p id="count" style="position:fixed;left:10px;top:60px">0</p>${
        url.searchParams.has("drawn")
          ? `<script>requestAnimationFrame(() => requestAnimationFrame(() => parent.postMessage('drawn', '*')));addEventListener('mousemove', (e) => { if (e.isTrusted) parent.postMessage('routed', '*') })</script>`
          : ""
      }${
        url.searchParams.has("frame")
          ? `<iframe id="frame" style="position:fixed;left:200px;top:10px;width:400px;height:200px;border:0"></iframe><script>document.querySelector('#frame').src = 'http://localhost:' + location.port + '/benchmark-mouse${
            url.searchParams.get("frame") === "drawn" ? "?drawn" : ""
          }'</script>`
          : ""
      }${
        url.searchParams.get("frame") === "drawn"
          ? `<p id="drawn" style="position:fixed;left:10px;top:90px"></p><p id="routed" style="position:fixed;left:10px;top:120px"></p><script>addEventListener('message', (e) => { if (e.data === 'drawn' || e.data === 'routed') document.querySelector('#' + e.data).textContent = e.data })</script>`
          : ""
      }`
    )
  }),
  // A still iframe holding the mouse benchmark's button: of the page's origin, or with `cross` of localhost's
  "/benchmark-frame-click": (url) => ({
    body: page(
      "Frame click benchmark",
      `<iframe id="frame" style="width:400px;height:200px;border:0"></iframe><script>document.querySelector('#frame').src = '${
        url.searchParams.has("cross") ? "http://localhost:' + location.port + '" : ""
      }/benchmark-mouse'</script>`
    )
  }),
  "/benchmark-viewport": () => ({
    body: page(
      "Viewport benchmark",
      "<h1>Benchmark</h1><div id=\"viewport-target\" style=\"position:fixed;top:2000px;left:0;width:100px;height:100px\">Target</div>"
    )
  }),
  "/benchmark-reads": (url) => ({
    body: page(
      "Read benchmark",
      Array.from(
        { length: Number(url.searchParams.get("n") ?? 100) },
        (_, i) =>
          `<input id="field-${i}" value="Value ${i} café"${i % 2 === 0 ? " disabled" : ""}${
            i % 3 === 0 ? "" : ` aria-label="Field ${i}"`
          }>`
      ).join("")
    )
  }),
  // The README's program: a heading, and a button that shows a message
  "/": () => ({
    body: page(
      "Shop",
      `<h1>Shop</h1><button onclick="document.querySelector('#out').textContent = 'Added to cart'">Add to cart</button><p id="out"></p>`
    )
  }),
  // A login whose session the next context reuses
  "/login": () => ({
    body: page(
      "Sign in",
      `<form method="post" action="/session"><label>Email <input name="email" type="email"></label><label>Password <input name="password" type="password"></label><button>Sign in</button></form>`
    )
  }),
  "/session": () => ({
    status: 303,
    headers: { location: "/welcome", "set-cookie": "session=s3cr3t; Path=/; HttpOnly; SameSite=Lax" },
    body: ""
  }),
  "/welcome": (_, request) => ({
    body: page(
      "Welcome",
      request.headers.cookie?.includes("session=s3cr3t")
        ? `<h1>Welcome</h1><script>localStorage.setItem("theme", "dark")</script>`
        : `<h1>Signed out</h1>`
    )
  }),
  "/account": (_, request) => ({
    body: page(
      "Account",
      `<h1>${
        request.headers.cookie?.includes("session=s3cr3t") ? "Signed in" : "Signed out"
      }</h1><p id="theme"></p><script>document.querySelector("#theme").textContent = "theme: " + localStorage.getItem("theme")</script>`
    )
  }),
  // A popup with a dialog inside it
  "/connect": () => ({
    body: page("Connect", `<button onclick="window.open('/consent')">Connect account</button>`)
  }),
  "/consent": () => ({
    body: page(
      "Consent",
      `<button onclick="if (confirm('Allow access?')) document.querySelector('#out').textContent = 'Allowed'">Allow</button><p id="out"></p>`
    )
  }),
  // A page whose analytics a route blocks
  "/tracked": () => ({
    body: page(
      "Tracked",
      `<p id="out">waiting</p><script src="/analytics/track.js" onload="out.textContent = 'analytics loaded'" onerror="out.textContent = 'analytics blocked'"></script>`
    )
  }),
  "/analytics/track.js": () => ({ type: "text/javascript", body: "window.tracked = true" }),
  // A file upload
  "/upload": () => ({
    body: page(
      "Upload",
      `<label>Receipt <input type="file"></label><p id="out"></p><script>document.querySelector("input").onchange = (e) => { const f = e.target.files[0]; out.textContent = f.name + ":" + f.size }</script>`
    )
  }),
  // A response's body, from a click
  "/cart": () => ({
    body: page(
      "Cart",
      `<button onclick="fetch('/api/cart', { method: 'POST', body: '{&quot;sku&quot;:&quot;tea&quot;}' }).then((r) => r.json()).then((cart) => out.textContent = cart.items.length + ' items')">Add to cart</button><p id="out"></p>`
    )
  }),
  "/api/cart": () => ({ type: "application/json", body: JSON.stringify({ items: [{ sku: "tea", quantity: 1 }] }) }),
  // A navigation a click causes
  "/home": () => ({ body: page("Home", `<a href="/orders">Orders</a>`) }),
  "/orders": () => ({ body: page("Orders", `<h1>Orders</h1>`), delay: 50 }),
  // A page whose traffic a HAR records and replays
  "/report": () => ({
    body: page(
      "Report",
      `<p id="out">loading</p><script>fetch("/api/report").then((r) => r.json()).then((report) => out.textContent = report.total + " sold")</script>`
    )
  }),
  "/api/report": () => ({ type: "application/json", body: JSON.stringify({ total: 42 }) }),
  // Q82: a heavy page, animating, whose #ready appears after `after` milliseconds
  "/heavy": (url) => ({
    body: page(
      "Heavy",
      `<div id="grid"></div><script>
const grid = document.querySelector("#grid")
for (let i = 0; i < 3000; i++) { const cell = document.createElement("span"); cell.textContent = i; cell.id = "cell-" + i; grid.append(cell) }
const cells = grid.children
const frame = (t) => { for (let i = 0; i < 200; i++) cells[(Math.floor(t) + i * 13) % cells.length].style.opacity = String((i % 10) / 10); requestAnimationFrame(frame) }
if (new URLSearchParams(location.search).get("animation") !== "static") requestAnimationFrame(frame)
if (!new URLSearchParams(location.search).has("armed")) setTimeout(() => { const ready = document.createElement("p"); ready.id = "ready"; ready.textContent = "Ready"; document.body.append(ready) }, ${
        Number(url.searchParams.get("after") ?? "3000")
      })
</script>`
    )
  }),
  // Q103: a page with `n` images
  "/many": (url) => ({
    body: page(
      "Many",
      Array.from(
        { length: Number(url.searchParams.get("n") ?? "200") },
        (_, i) => `<img src="/img/${i}.png" width="1" height="1">`
      )
        .join("")
    )
  }),
  // A page with `n` scripts, each counting itself in `window.loaded`
  "/scripts": (url) => ({
    body: page(
      "Scripts",
      Array.from(
        { length: Number(url.searchParams.get("n") ?? "100") },
        (_, i) => `<script src="/js/${i}.js"></script>`
      )
        .join("")
    )
  }),
  // A page that starts `n` dedicated workers, whose scripts Chromium's Fetch domain types `Other`; `window.started`
  // settles once each has answered
  "/workers": (url) => ({
    body: page(
      "Workers",
      `<script>window.started = Promise.all(Array.from({ length: ${
        Number(url.searchParams.get("n") ?? "20")
      } }, (_, i) => new Promise((resolve) => { new Worker("/js/worker/" + i + ".js").onmessage = resolve }))).then((all) => all.length)</script>`
    )
  }),
  // What a page sees of the library driving it
  "/tells": () => ({ body: page("Tells", tells) })
}

const respond = (request: http.IncomingMessage, response: http.ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://localhost")
  if (url.pathname.startsWith("/js/")) {
    response.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" })
    response.end(
      url.pathname.startsWith("/js/worker/") ? "postMessage(1)" : "window.loaded = (window.loaded ?? 0) + 1"
    )
    return
  }
  if (url.pathname.startsWith("/img/")) {
    response.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
    response.end(pixel)
    return
  }
  const route = routes[url.pathname]
  if (route === undefined) {
    response.writeHead(404, { "content-type": "text/plain" })
    response.end("not found")
    return
  }
  // Read the request's body before answering, as a server does
  request.resume()
  request.on("end", () => {
    const answer = route(url, request)
    setTimeout(() => {
      response.writeHead(answer.status ?? 200, {
        "content-type": answer.type ?? "text/html; charset=utf-8",
        "cache-control": "no-store",
        ...answer.headers
      })
      response.end(answer.body)
    }, answer.delay ?? 0)
  })
}

export const start = (): Promise<Site> =>
  new Promise((resolve) => {
    const server = http.createServer(respond)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections()
            server.close(() => done())
          })
      })
    })
  })
