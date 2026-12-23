/**
 * What the adapter conformance suite needs: a local site, a sink that records facts and waits for them, and a
 * backend to run against.
 */

import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Scope from "effect/Scope"
import type * as Socket from "effect/socket/Socket"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import type * as net from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { gzipSync } from "node:zlib"
import type * as Browser from "../../../src/Browser.ts"
import type * as Deadline from "../../../src/Deadline.ts"
import type * as Adapter from "../../../src/internal/adapter.ts"
import { openssl } from "../browsers.ts"

// ── The site ──

/** One request the site served. */
export interface Served {
  readonly method: string
  readonly path: string
  readonly headers: http.IncomingHttpHeaders
}

export interface Site {
  /** `http://127.0.0.1:port`. */
  readonly origin: string
  /** The same server under another site, for out-of-process frames: `http://localhost:port`. */
  readonly crossSite: string
  readonly served: ReadonlyArray<Served>
  /** Completes once the site has been asked for `path`, its query included, now or earlier. */
  readonly requested: (path: string) => Effect.Effect<void>
  /**
   * Sends the HTML of `/held-page?key=…` that has been held back since its headers were sent, and ends the
   * response. The page must have been requested.
   */
  readonly release: (key: string) => Effect.Effect<void>
  /**
   * Holds the site's answers to `path`, its query included, until the effect it returns releases them, or the
   * scope closes.
   */
  readonly hold: (path: string) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>
}

type Route = (request: http.IncomingMessage, response: http.ServerResponse, site: Site) => void

const html = (response: http.ServerResponse, body: string, status = 200) => {
  response.writeHead(status, { "content-type": "text/html; charset=utf-8" })
  response.end(body)
}

/** The responses `/unended` has sent its whole body for, and `/stalled` nothing of, without ending, by their query. */
const unended = new Map<string, http.ServerResponse>()

const routes: Record<string, Route> = {
  // Any page: its HTML is the `html` parameter
  "/fixture": (request, response) =>
    html(response, new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? ""),
  // Any page, as `/fixture`, under a referrer policy that sends no referrer
  "/no-referrer": (request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer" })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? "")
  },
  // Any page, as `/fixture`, under Cross-Origin-Opener-Policy: same-origin
  "/coop": (request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cross-origin-opener-policy": "same-origin"
    })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? "<title>coop</title>")
  },
  // Any page, as `/fixture`, under a policy that forbids eval
  "/csp": (request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "script-src 'self'"
    })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? "")
  },
  // Any page, as `/fixture`, under a policy that allows nothing: no script, image, font, worker or connection
  "/strict-csp": (request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'"
    })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? "")
  },
  // Any page, as `/fixture`, under a policy that allows only the site's own stylesheets
  "/style-csp": (request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "style-src 'self'"
    })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? "")
  },
  // Reports disallowed inline styles without blocking them.
  "/style-report-only": (_request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy-report-only": "style-src 'self'"
    })
    response.end("<body>x</body>")
  },
  // Any stylesheet: its source is the `css` parameter
  "/style": (request, response) => {
    response.writeHead(200, { "content-type": "text/css; charset=utf-8" })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("css") ?? "")
  },
  // Any page, as `/fixture`, under a policy that only reports scripts that aren't the site's own
  "/csp-report-only": (request, response) => {
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy-report-only": "script-src 'self'"
    })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("html") ?? "")
  },
  // Any script: its source is the `js` parameter
  "/script": (request, response) => {
    response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" })
    response.end(new URL(request.url ?? "/", "http://site").searchParams.get("js") ?? "")
  },
  // An error page: a commit with a status of 404
  "/missing": (_request, response) => html(response, `<title>missing</title><p>No such page</p>`, 404),
  // An error status with an empty body, the `status` parameter's
  "/empty-status": (request, response) => {
    response.writeHead(Number(new URL(request.url ?? "/", "http://site").searchParams.get("status")))
    response.end()
  },
  "/204": (_request, response) => {
    response.writeHead(204)
    response.end()
  },
  "/download": (_request, response) => {
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename=hello.txt"
    })
    response.end("hello, download")
  },
  // Three hops at the same URL; cookies advance the server-side redirect sequence.
  "/redirect-repeat": (request, response) => {
    const step = Number(/striderRedirectStep=(\d+)/.exec(request.headers.cookie ?? "")?.[1] ?? 0)
    if (step < 2) {
      response.writeHead(302, { location: "/redirect-repeat", "set-cookie": `striderRedirectStep=${step + 1}; Path=/` })
      response.end()
    } else {
      response.setHeader("set-cookie", "striderRedirectStep=; Max-Age=0; Path=/")
      html(response, "<title>redirected</title>")
    }
  },
  // A redirect status with no location, which the browser doesn't follow: the response is the request's last
  "/redirect-unfollowed": (_request, response) => {
    response.writeHead(302, { "content-type": "text/html" })
    response.end("<title>unfollowed</title>")
  },
  // A 3xx that isn't a redirect status, with no location: Firefox reads Location only for 301, 302, 303, 307, 308
  "/multiple-choices": (_request, response) => {
    response.writeHead(300, { "content-type": "text/html" })
    response.end("<title>choices</title>")
  },
  "/redirect": (_request, response) => {
    response.writeHead(302, { location: "/landed" })
    response.end()
  },
  "/frames": (_request, response, site) =>
    html(
      response,
      `<title>frames</title><iframe src="/child"></iframe><iframe src="${site.crossSite}/child"></iframe>`
    ),
  "/child": (request, response) => html(response, `<title>child</title><p>child of ${request.headers.host}</p>`),
  // A script `/csp` allows, which reports whether its page's policy lets it `eval`, and in a frame, posts what
  // the page's `#inline` and `#eval` say to its parent
  "/eval.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.end(
      `{ const result = (() => { try { return eval("'ran'") } catch { return "refused" } })(); document.getElementById("eval").textContent = result; if (parent !== window) parent.postMessage(document.getElementById("inline").textContent + "," + result, "*") }`
    )
  },
  "/worker.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.end(`console.log("from the worker"); postMessage("ready")`)
  },
  "/worker-choices.js": (_request, response) => {
    response.writeHead(300, { "content-type": "text/javascript", location: "/worker-choices.js" })
    response.end("postMessage(\"ready\")")
  },
  "/redirect-worker-repeat.js": (request, response) => {
    if (!(request.headers.cookie ?? "").includes("workerRedirected=1")) {
      response.writeHead(302, {
        location: "/redirect-worker-repeat.js",
        "set-cookie": "workerRedirected=1; Path=/"
      })
      response.end()
    } else {
      response.writeHead(200, {
        "content-type": "text/javascript",
        "set-cookie": "workerRedirected=; Max-Age=0; Path=/"
      })
      response.end("postMessage(\"ready\")")
    }
  },
  // A dedicated worker that starts `/worker.js` as a dedicated worker of its own
  "/nesting-worker.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.end(`self.nested = new Worker("/worker.js")`)
  },
  // A dedicated worker that fetches `/json?from=worker` as it starts
  "/fetching-worker.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.end(`fetch("/json?from=worker").then(() => postMessage("fetched"))`)
  },
  // A dedicated worker's script whose body the server holds back for a second after its headers. Chromium
  // attaches the worker, and reports its context, once the headers arrive, so the worker is handed out before
  // its script has loaded.
  "/slow-worker.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.write(`// slow\n`)
    setTimeout(() => response.end(`postMessage("ready")`), 1000).unref()
  },
  // A dedicated worker's script whose body stalls after its headers, for ten seconds.
  "/stalled-worker.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.write(`// stalled\n`)
    setTimeout(() => response.end(`postMessage("ready")`), 10_000).unref()
  },
  "/worker": (_request, response) =>
    html(response, `<title>worker</title><script>const w = new Worker("/worker.js"); w.onmessage = () => {}</script>`),
  "/init": (_request, response) =>
    html(response, `<title>init</title><script>window.seenByAuthor = typeof window.fromInit</script>`),
  "/console": (_request, response) =>
    html(
      response,
      `<title>console</title><script>console.log("hello", 42); console.error("bad"); setTimeout(() => { throw new TypeError("thrown here") })</script>`
    ),
  "/console-previews": (_request, response) =>
    html(
      response,
      `<title>console previews</title><div id="d">x</div><script>console.log([1, 2, 3], {a: 1}, window); console.log({toString() { return "x" }, valueOf() { return 1 }}); { const s = []; s[1] = 1; s[4] = 2; console.log(s) } console.log([[1, [2]], {b: {c: "d"}}], new Map([["k", 1]]), new Set([1]), null, undefined, -0, 1n, "str"); console.log(document.getElementById("d"), document); console.log("an error", new Error("boom\\nsecond line")); console.log("%o and %d", {a: 1}, 5, [2]); console.log("%cstyled", "color: red", {a: 1}); new Worker(URL.createObjectURL(new Blob(['console.log("worker", {a: 1})'])))</script>`
    ),
  "/form": (_request, response) =>
    html(
      response,
      `<title>form</title><button id="b" onclick="window.clicked = (window.clicked ?? 0) + 1">Go</button><input id="t"><input id="f" type="file" multiple>`
    ),
  "/headers": (request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify(request.headers))
  },
  // Bytes that aren't UTF-8, typed as a script: a body a browser could decode as text
  "/binary.js": (_request, response) => {
    response.writeHead(200, { "content-type": "application/javascript" })
    response.end(Buffer.from([0xff, 0xfe, 0x00, 0x80]))
  },
  "/json": (_request, response) => {
    response.writeHead(200, { "content-type": "application/json", "x-test": "yes" })
    response.end(`{"hello":"world"}`)
  },
  // The request as the site saw it: method, URL, headers and body
  "/echo": (request, response) => {
    const compressed = new URL(request.url ?? "/", "http://site").searchParams.get("encoding") === "gzip"
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const json = JSON.stringify({
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8")
      })
      const body = compressed ? gzipSync(json) : json
      response.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        ...(compressed ? { "content-encoding": "gzip", "content-length": Buffer.byteLength(body) } : {})
      })
      response.end(body)
    })
  },
  // The request as the site saw it, as a page: `#echo` holds its method, path, host and `body=` its body
  "/echo-page": (request, response) => {
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const seen = [request.method, request.url, request.headers.host, `body=${Buffer.concat(chunks).toString("utf8")}`]
      html(response, `<pre id="echo">${seen.join(" ").replace(/[<&]/g, (c) => c === "<" ? "&lt;" : "&amp;")}</pre>`)
    })
  },
  // A redirect that keeps the method and body, to the echo
  "/to-echo": (request, response) => {
    request.resume()
    request.on("end", () => {
      response.writeHead(307, { location: "/echo", "access-control-allow-origin": "*" })
      response.end()
    })
  },
  // A redirect to the `to` parameter, with the `status` parameter's redirect status (302 by default), setting the
  // `cookie` parameter's cookie if it has one
  "/redirect-to": (request, response) => {
    const params = new URL(request.url ?? "/", "http://site").searchParams
    const cookie = params.get("cookie")
    request.resume()
    request.on("end", () => {
      response.writeHead(Number(params.get("status") ?? 302), {
        location: params.get("to") ?? "/echo",
        "access-control-allow-origin": "*",
        ...(cookie === null ? {} : { "set-cookie": `${cookie}; Path=/` })
      })
      response.end()
    })
  },
  // Basic authentication: "strider" and "secret"
  "/auth": (request, response) => {
    const expected = `Basic ${Buffer.from("strider:secret").toString("base64")}`
    if (request.headers.authorization === expected) return html(response, `<title>auth</title><p>signed in</p>`)
    response.writeHead(401, { "www-authenticate": `Basic realm="strider"`, "content-type": "text/html" })
    response.end(`<title>auth</title><p>who are you?</p>`)
  },
  "/auth-clear-storage": (request, response, site) => {
    if (request.headers.authorization === undefined) response.setHeader("Clear-Site-Data", "\"*\"")
    routes["/auth"]!(request, response, site)
  },
  "/auth-with-proxy-header": (request, response, site) => {
    response.setHeader("proxy-authenticate", "Basic realm=\"not-the-proxy\"")
    routes["/auth"]!(request, response, site)
  },
  "/fetching": (_request, response) =>
    html(
      response,
      `<title>fetching</title><script>window.fetched = fetch("/json").then((r) => r.text()).catch((e) => "failed: " + e.message)</script>`
    ),
  "/cookie": (_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "set-cookie": "flavor=oat; Path=/" })
    response.end("<title>cookie</title>")
  },
  // A document whose server sends its whole body at once but holds back the response's end, the chunked
  // terminator, until the site is asked for `/end` with the same query. The body is long enough that every
  // browser commits the document on it rather than buffering it for sniffing.
  "/unended": (request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.write(`<title>unended</title><!--${" ".repeat(4096)}-->`)
    unended.set(new URL(request.url ?? "/", "http://site").search, response)
  },
  // A document whose server answers nothing until the site is asked for `/end` with the same query
  "/stalled": (request, response) => {
    unended.set(new URL(request.url ?? "/", "http://site").search, response)
  },
  "/end": (request, response) => {
    const search = new URL(request.url ?? "/", "http://site").search
    unended.get(search)?.end()
    unended.delete(search)
    response.writeHead(204)
    response.end()
  },
  "/socket": (_request, response) =>
    html(
      response,
      `<title>socket</title><script>const s = new WebSocket("ws://" + location.host + "/ws"); s.onopen = () => s.send("ping"); s.onmessage = (e) => { window.echo = e.data; s.close() }</script>`
    ),
  "/cached.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript", "cache-control": "max-age=3600" })
    response.end(`window.cachedLoaded = (window.cachedLoaded ?? 0) + 1`)
  },
  "/cache": (_request, response) => html(response, `<title>cache</title><script src="/cached.js"></script>`),
  "/sw.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.end(
      `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (new URL(event.request.url).pathname === "/from-sw") event.respondWith(new Response("made by the worker"))
})`
    )
  },
  "/sw": (_request, response) =>
    html(
      response,
      `<title>sw</title><script>window.controlled = navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => navigator.serviceWorker.controller ? true : new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", () => resolve(true))))</script>`
    ),
  // A download that takes a second, reported in four parts
  "/slow-download": (_request, response) => {
    const part = Buffer.alloc(64 * 1024, 97)
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename=slow.bin",
      "content-length": String(part.length * 4)
    })
    let sent = 0
    const write = () => {
      if (response.destroyed) return
      response.write(part)
      if (++sent === 4) return response.end()
      setTimeout(write, 300)
    }
    write()
  },
  // A cart's contents, for a POST
  "/cart": (request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ items: request.method === "POST" ? [{ id: "tea" }] : [] }))
  },
  // An image that takes half a second, so a page's load waits for it
  "/slow-image": (_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "image/svg+xml" })
      response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
    }, 500)
  },
  // A deferred parser script: interactive readiness alone is too early to observe its effect.
  "/set-content-deferred.js": (_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "text/javascript" })
      response.end("document.title = \"Deferred\"")
    }, 200)
  },
  // A page the server answers after a second, so a popup opened to it is handed over before its document commits
  "/slow-page": (_request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "text/html" })
      response.end("<title>Slow</title>")
    }, 1000)
  },
  // A resource that never completes, until the page closes or replaces it. No sleep-based readiness assertion.
  "/pending-image": (_request, response) => {
    response.writeHead(200, { "content-type": "image/svg+xml" })
    response.write("<svg xmlns=\"http://www.w3.org/2000/svg\">")
  },
  // A page that never finishes loading, until the page closes or replaces it
  "/pending-page": (_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    response.write("<!doctype html><title>pending</title>")
  },
  // A script that never completes: a deferred one holds DOMContentLoaded back while the page is interactive
  "/pending-script": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.write("// pending\n")
  },
  // An event stream that never ends
  "/events": (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
    response.write("data: one\n\n")
    setTimeout(() => response.destroyed || response.write("data: two\n\n"), 200)
  },
  "/shared.js": (_request, response) => {
    response.writeHead(200, { "content-type": "text/javascript" })
    response.end(`onconnect = (event) => event.ports[0].postMessage("ready")`)
  },
  "/beforeunload": (_request, response) =>
    html(
      response,
      `<title>beforeunload</title><script>window.stay = (e) => { e.preventDefault(); e.returnValue = "" }; window.addEventListener("beforeunload", window.stay)</script>`
    )
}

// A WebSocket that echoes text frames, enough for one test. A peer that ends its side without a close frame, as when
// a proxy's tunnel is cut, ends the socket too: http.Server's sockets are half-open, so it would stay open otherwise.
const upgrade = (request: http.IncomingMessage, socket: net.Socket) => {
  socket.on("end", () => socket.end())
  if (request.url?.startsWith("/ws-refused")) {
    socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    return
  }
  const key = request.headers["sec-websocket-key"]
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
  )
  if (request.url?.startsWith("/ws-final")) {
    const message = Buffer.from([0x81, 3, 98, 121, 101]) // text: bye
    const close = Buffer.concat([Buffer.from([0x88, 6, 0x03, 0xe8]), Buffer.from("done")])
    let sent = false
    socket.on("data", () => {
      if (sent) return socket.end()
      sent = true
      // The client starts delivery after open; a clean fixture waits for its close reply before TCP FIN.
      if (request.url!.includes("error")) socket.end(message)
      else socket.write(Buffer.concat([message, close]))
    })
    return
  }
  // Takes what the page sends without answering, for messages larger than the echo reads
  if (request.url?.startsWith("/ws-sink")) return void socket.on("data", () => {})
  socket.on("data", (data: Buffer) => {
    const opcode = data[0]! & 0x0f
    if (opcode === 8) return socket.end()
    const length = data[1]! & 0x7f
    const mask = data.subarray(2, 6)
    const payload = Buffer.from(data.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!))
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]))
  })
}

/** Serves the site for the scope. */
export const site: Effect.Effect<Site, never, Scope.Scope> = Effect.acquireRelease(
  Effect.callback<{ server: http.Server; upgraded: Set<net.Socket>; site: Site }>((resume) => {
    const served: Array<Served> = []
    const waiting = new Set<{ readonly path: string; readonly resume: () => void }>()
    const requested = (path: string) =>
      Effect.callback<void>((resume) => {
        if (served.some((request) => request.path === path)) return resume(Effect.void)
        const waiter = { path, resume: () => resume(Effect.void) }
        waiting.add(waiter)
        return Effect.sync(() => waiting.delete(waiter))
      })
    // `/held-page?key=…&html=…`: its headers, a doctype, and a comment at once, which leave the document without a
    // root element, and its HTML only when the test releases the key. Chromium commits the navigation on the headers;
    // WebKit only once enough of the body has arrived, which the comment's 4 KiB is; Firefox only once the body ends.
    const heldPages = new Map<string, () => void>()
    const release = (key: string) =>
      Effect.sync(() => {
        const send = heldPages.get(key)
        if (send === undefined) throw new Error(`no held page for ${key}`)
        heldPages.delete(key)
        send()
      })
    const held = new Map<string, Array<() => void>>()
    const hold = (path: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          held.set(path, [])
          return Effect.sync(() => {
            const answers = held.get(path)
            held.delete(path)
            for (const answer of answers ?? []) answer()
          })
        }),
        (release) => release
      )
    let siteRef: Site
    const server = http.createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://site")
      const path = url.pathname + url.search
      served.push({ method: request.method ?? "GET", path, headers: request.headers })
      for (const waiter of waiting) {
        if (waiter.path === path) {
          waiting.delete(waiter)
          waiter.resume()
        }
      }
      if (url.pathname === "/held-page") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        response.write(`<!doctype html><!--${" ".repeat(4096)}-->`)
        heldPages.set(url.searchParams.get("key") ?? "", () => response.end(url.searchParams.get("html") ?? ""))
        return
      }
      const answer = () => {
        const route = routes[url.pathname]
        if (route !== undefined) return route(request, response, siteRef)
        html(response, `<title>${url.pathname}</title><p>${url.pathname}</p>`)
      }
      const answers = held.get(path)
      if (answers !== undefined) return void answers.push(answer)
      answer()
    })
    // closeAllConnections() doesn't reach upgraded sockets, so the release destroys them itself.
    // http.Server drops its built-in socket error listener on "upgrade", so guard the socket here.
    const upgraded = new Set<net.Socket>()
    server.on("upgrade", (request: http.IncomingMessage, socket: net.Socket) => {
      upgraded.add(socket)
      socket.on("close", () => upgraded.delete(socket))
      socket.on("error", () => socket.destroy())
      upgrade(request, socket)
    })
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      siteRef = {
        origin: `http://127.0.0.1:${port}`,
        crossSite: `http://localhost:${port}`,
        served,
        requested,
        release,
        hold
      }
      resume(Effect.succeed({ server, upgraded, site: siteRef }))
    })
  }),
  ({ server, upgraded }) =>
    Effect.callback<void>((resume) => {
      for (const socket of upgraded) socket.destroy()
      server.closeAllConnections()
      server.close(() => resume(Effect.void))
    })
).pipe(Effect.map(({ site }) => site))

/**
 * A site over TLS whose certificate nothing trusts, for the scope: self-signed, for `127.0.0.1`, made with the Nix
 * environment's OpenSSL as the scope starts and deleted as it ends.
 */
export const tlsSite: Effect.Effect<{ readonly origin: string }, never, Scope.Scope> = Effect.acquireRelease(
  Effect.callback<{ server: https.Server; directory: string; origin: string }>((resume) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-tls-"))
    const key = path.join(directory, "key.pem")
    const cert = path.join(directory, "cert.pem")
    execFileSync(openssl, [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1"
    ], { stdio: "ignore" })
    const server = https.createServer(
      { key: fs.readFileSync(key), cert: fs.readFileSync(cert) },
      (request, response) => {
        const url = new URL(request.url ?? "/", "https://site")
        if (url.pathname === "/coop-coep") {
          response.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cross-origin-opener-policy": "same-origin",
            "cross-origin-embedder-policy": "require-corp"
          })
          response.end(url.searchParams.get("html") ?? "<title>coop-coep</title><p>isolated</p>")
          return
        }
        html(response, "<title>secure</title><p>secure</p>")
      }
    )
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo
      resume(Effect.succeed({ server, directory, origin: `https://127.0.0.1:${port}` }))
    })
  }),
  ({ directory, server }) =>
    Effect.callback<void>((resume) => {
      server.closeAllConnections()
      server.close(() => {
        fs.rmSync(directory, { recursive: true, force: true })
        resume(Effect.void)
      })
    })
).pipe(Effect.map(({ origin }) => ({ origin })))

// ── Facts ──

export interface Recorder {
  readonly sink: Adapter.Sink
  readonly facts: ReadonlyArray<Adapter.Fact>
  /** Waits for a fact that matches, from the first fact recorded on. */
  readonly next: <F extends Adapter.Fact>(
    predicate: (fact: Adapter.Fact) => fact is F,
    timeout?: number
  ) => Effect.Effect<F>
  /** Waits for a fact of a tag, matching `where`. */
  readonly when: <T extends Adapter.Fact["_tag"]>(
    tag: T,
    where?: (fact: Extract<Adapter.Fact, { _tag: T }>) => boolean
  ) => Effect.Effect<Extract<Adapter.Fact, { _tag: T }>>
  /** Every fact of a tag so far. */
  readonly all: <T extends Adapter.Fact["_tag"]>(tag: T) => ReadonlyArray<Extract<Adapter.Fact, { _tag: T }>>
}

export const makeRecorder = (): Recorder => {
  const facts: Array<Adapter.Fact> = []
  const waiters = new Set<() => void>()
  const next = <F extends Adapter.Fact>(predicate: (fact: Adapter.Fact) => fact is F, timeout = 10_000) =>
    Effect.callback<F>((resume) => {
      const check = () => {
        const found = facts.find(predicate)
        if (found === undefined) return false
        waiters.delete(waiter)
        resume(Effect.succeed(found))
        return true
      }
      const waiter = () => void check()
      if (check()) return
      waiters.add(waiter)
      return Effect.sync(() => waiters.delete(waiter))
    }).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.die(
            new Error(`No matching fact within ${timeout} ms. Facts: ${facts.map((fact) => fact._tag).join(", ")}`)
          )
      })
    )
  return {
    facts,
    sink: (fact) =>
      Effect.sync(() => {
        facts.push(fact)
        for (const waiter of Array.from(waiters)) waiter()
      }),
    next,
    when: (tag, where) => next((fact): fact is any => fact._tag === tag && (where === undefined || where(fact as any))),
    all: (tag) => facts.filter((fact) => fact._tag === tag) as any
  }
}

// ── Backends ──

export interface Backend {
  readonly name: string
  /** This fixture gives the adapter the process whose transport it drives. */
  readonly observesProcessExit?: boolean | undefined
  /** Launches the browser and connects the adapter, for the scope; `kill` kills the browser outright. */
  readonly connect: (
    sink: Adapter.Sink
  ) => Effect.Effect<
    { readonly adapter: Adapter.AdapterConnection; readonly kill: Effect.Effect<void> },
    Browser.BrowserError | Deadline.Timeout,
    Scope.Scope | FileSystem.FileSystem | ChildProcessSpawner.ChildProcessSpawner | Socket.WebSocketConstructor
  >
}

export const json = (value: Adapter.RemoteValue): unknown => {
  switch (value.type) {
    case "undefined":
      return undefined
    case "null":
      return null
    case "string":
    case "boolean":
    case "bigint":
    case "date":
      return value.value
    case "number":
      return typeof value.value === "number" ? value.value : Number(value.value)
    case "array":
    case "set":
      return (value.value ?? []).map(json)
    case "object":
    case "map":
      return Object.fromEntries(
        (value.value ?? []).map(([key, item]) => [typeof key === "string" ? key : String(json(key)), json(item)])
      )
    default:
      return value.type
  }
}

/** A self-signed key pair for `127.0.0.1`, which no browser trusts. */
export const selfSigned = Effect.acquireRelease(
  Effect.sync(() => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-proxy-tls-"))
    const key = path.join(directory, "key.pem")
    const cert = path.join(directory, "cert.pem")
    execFileSync(openssl, [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1"
    ], { stdio: "ignore" })
    return { directory, key: fs.readFileSync(key), cert: fs.readFileSync(cert) }
  }),
  ({ directory }) => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true }))
)
