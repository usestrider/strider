/**
 * The network pieces, without a browser: the intercept a `URLPattern` route declares, requests' bodies as
 * a HAR writes them, replay's reading and matching, and how a request shows in a log.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Diagnostics, Route } from "@usestrider/browser"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Cookies from "effect/http/Cookies"
import * as Headers from "effect/http/Headers"
import * as Inspectable from "effect/Inspectable"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as BaseUrl from "../src/internal/baseUrl.ts"
import * as Declarations from "../src/internal/declarations.ts"
import * as Har from "../src/internal/har.ts"
import * as HarLog from "../src/internal/harLog.ts"
import * as HeaderFields from "../src/internal/headerFields.ts"
import type * as Model from "../src/internal/model.ts"
import * as RouteDecision from "../src/internal/routeDecision.ts"
import * as Routes from "../src/internal/routes.ts"
import * as UrlPattern from "../src/internal/urlPattern.ts"
import * as Version from "../src/internal/version.ts"
import * as NetworkConnection from "../src/NetworkConnection.ts"
import * as NetworkRequest from "../src/NetworkRequest.ts"
import * as NetworkResponse from "../src/NetworkResponse.ts"
import type * as PageNavigation from "../src/PageNavigation.ts"
import type * as Target from "../src/Target.ts"

describe("A URLPattern route's intercept", () => {
  it("covers a matching URL whose scheme is followed by a path without an authority", () => {
    const resolved = BaseUrl.resolve("resource:/assets/:id", undefined)
    const url = "resource:/assets/logo.svg"
    assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url))
    const intercept = Routes.covering(resolved)
    assert.isTrue(Declarations.glob(intercept).test(url), intercept)
  })

  it("covers a matching URL without an authority when the pattern writes an empty one", () => {
    const resolved = BaseUrl.resolve("resource:///assets/:id", undefined)
    const url = "resource:/assets/x"
    assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url))
    const intercept = Routes.covering(resolved)
    assert.isTrue(Declarations.glob(intercept).test(url), intercept)
  })

  it("pauses a request when an escaped query delimiter follows the host", () => {
    const resolved = BaseUrl.resolve("https://h.example\\?items/by/:id", undefined)
    const url = "https://h.example/?items/by/7"
    assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url))
    assert.isTrue(Declarations.glob(Routes.covering(resolved)).test(url))
  })

  it("pauses the canonical pathname when the pattern contains an escaped dot segment", () => {
    const resolved = BaseUrl.resolve("https://h.example/\\./items/:id", undefined)
    const url = "https://h.example/items/7"
    assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url))
    assert.isTrue(Declarations.glob(Routes.covering(resolved)).test(url))
  })

  it("pauses a request when an optional group with a Unicode name is absent", () => {
    const resolved = BaseUrl.resolve("https://h.example/api/:café?", undefined)
    const url = "https://h.example/api"
    assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url))
    assert.isTrue(Declarations.glob(Routes.covering(resolved)).test(url))
  })

  it("pauses a request when the optional final segment and its slash are absent", () => {
    const resolved = BaseUrl.resolve("items/:id?", "https://shop.example/app/")
    const url = "https://shop.example/app/items"
    assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url))
    assert.isTrue(Declarations.glob(Routes.covering(resolved)).test(url))
  })

  it("reads a Unicode group name and a base URL's escaped characters as URLPattern does", () => {
    for (
      const [pattern, base, glob, url] of [
        ["https://h.example/api/:été/:id", undefined, "https://h.example/api/*", "https://h.example/api/x/1"],
        ["items/:id", "https://h.example/", "https://h.example/items/*", "https://h.example/items/1"],
        [
          "items/:id",
          "http://[2001:db8::1]:8080/",
          "http://[2001:db8::1]:8080/items/*",
          "http://[2001:db8::1]:8080/items/1"
        ],
        [
          "items/:id?",
          "https://shop.example/app/",
          "https://shop.example/app/items*",
          "https://shop.example/app/items"
        ],
        // A base's escaped slash is never a group's prefix
        [":id?", "https://shop.example/app/", "https://shop.example/app/*", "https://shop.example/app/"],
        // A base's `*`, which the intercept can't write as itself, ends the prefix
        ["x/:id", "https://h.example/a*b/", "https://h.example/a*", "https://h.example/a*b/x/1"]
      ] as const
    ) {
      const resolved = BaseUrl.resolve(pattern, base)
      assert.strictEqual(Routes.covering(resolved), glob, `${pattern} against ${base}`)
      assert.isTrue(UrlPattern.compileMatcher(resolved.matcher)(url), url)
      assert.isTrue(Declarations.glob(glob).test(url), url)
    }
  })

  it("covers the pattern's fixed prefix, written as a URL has it", () => {
    for (
      const [pattern, glob] of [
        ["https://shop.example.com/api/:id", "https://shop.example.com/api/*"],
        ["https://Shop.Example.com:443/items/:id(\\d+)", "https://shop.example.com/items/*"],
        ["http://localhost:8080/a/:b", "http://localhost:8080/a/*"],
        ["https://h.example/:id", "https://h.example/*"],
        ["https://shop.example.com/api/:id+", "https://shop.example.com/api/*"],
        // The slash before an optional group is its prefix, which it leaves out; the path's first slash always stays
        ["https://shop.example.com/api/:id?", "https://shop.example.com/api*"],
        ["https://shop.example.com/api/:id(\\d+)?", "https://shop.example.com/api*"],
        ["https://h.example/:id?", "https://h.example/*"],
        ["https://example.com/a{/b}?/:c", "https://example.com/a*"],
        // A prefix that ends inside the origin keeps only the scheme
        ["https://:tenant.example.com/x/:y", "https://*"],
        // Without a scheme it is an exact string, which no request's URL is
        [":scheme://example.com/:x", "*"],
        // A special scheme's URLs always have `//`, even with an empty host
        ["file:///tmp/:id", "file:///tmp/*"],
        // Another scheme has `//` only with a host, so without a fixed one it keeps only the scheme and its colon
        ["chrome-extension://abc/:id", "chrome-extension://abc/*"],
        ["resource:///assets/:id", "resource:*"],
        // One with a character a URL would encode is cut before it
        ["https://example.com/café/:id", "https://example.com/caf*"],
        // Globs and URLs are passed as they are
        ["https://example.com/**", "https://example.com/**"],
        ["https://example.com/exact", "https://example.com/exact"]
      ] as const
    ) assert.strictEqual(Routes.covering(BaseUrl.resolve(pattern, undefined)), glob, pattern)
  })
})

describe("An exact route's intercept", () => {
  it("covers the URL as the browser writes it", () => {
    for (
      const [pattern, url] of [
        ["http://h", "http://h/"],
        ["HTTP://H:80/a", "http://h/a"]
      ] as const
    ) assert.strictEqual(Routes.covering(BaseUrl.resolve(pattern, undefined)), url, pattern)
  })
})

const request = (method: NetworkRequest.NetworkRequest["method"], url: string, headers: Record<string, string> = {}) =>
  new NetworkRequest.NetworkRequest({
    hop: "Q1.0" as NetworkRequest.HopId,
    method,
    url: url as NetworkRequest.NetworkRequest["url"],
    headerFields: HeaderFields.fieldsOf(headers),
    headers: Headers.fromInput(headers),
    resourceType: "fetch",
    cause: Option.none(),
    initiator: { _tag: "Unattributed" },
    wallTime: 0,
    at: 0 as NetworkRequest.NetworkRequest["at"]
  })

describe("A request in a log", () => {
  for (const kind of ["Parser", "Script"] as const) {
    it.effect(`redacts the ${kind} cause's URL under the strict preset`, () =>
      Effect.gen(function*() {
        const url =
          request("GET", "https://user:secret-password@shop.example.com/source?token=secret-token#secret-fragment").url
        const cause: NetworkRequest.Cause = kind === "Parser"
          ? { _tag: "Parser", url: Option.some(url), line: Option.some(1), column: Option.some(1) }
          : {
            _tag: "Script",
            stackTrace: [{ functionName: "fetch", url: Option.some(url), line: 1, column: 1, scriptId: Option.none() }]
          }
        const sent = new NetworkRequest.NetworkRequest({
          ...request("GET", "https://shop.example.com/data"),
          cause: Option.some(cause)
        })
        const strict = JSON.stringify(Inspectable.toJson(sent))
        for (const secret of ["secret-password", "secret-token", "secret-fragment"]) assert.notInclude(strict, secret)
        const local = yield* Effect.sync(() => JSON.stringify(Inspectable.toJson(sent))).pipe(
          Diagnostics.withPreset("local")
        )
        assert.include(local, "secret-token")
        assert.include(JSON.stringify(sent), "secret-token", "serialized data preserves the original URL")
      }))
  }

  it.effect("shows its URL as the preset in context does, and keeps it whole as data", () =>
    Effect.gen(function*() {
      const sent = request("GET", "https://user:pw@shop.example.com/search?q=shoes#top")
      const urlOf = (json: unknown) => (json as { readonly url: string }).url
      assert.strictEqual(urlOf(Inspectable.toJson(sent)), "https://shop.example.com/search?q=REDACTED")
      const local = yield* Effect.sync(() => Inspectable.toJson(sent)).pipe(Diagnostics.withPreset("local"))
      assert.strictEqual(urlOf(local), "https://user:pw@shop.example.com/search?q=shoes#top")
      assert.strictEqual(urlOf(JSON.parse(JSON.stringify(sent))), sent.url)
    }))
})

describe("NetworkResponse encoding", () => {
  const response = (
    serverAddress: Option.Option<NetworkResponse.ServerAddress>,
    securityDetails: Option.Option<NetworkResponse.SecurityDetails>
  ) =>
    new NetworkResponse.NetworkResponse({
      hop: "Q1.0" as NetworkRequest.HopId,
      url: "https://example.com/" as NetworkResponse.NetworkResponse["url"],
      status: 200 as NetworkResponse.StatusCode,
      statusText: "OK",
      httpVersion: Option.some("h2"),
      serverAddress,
      securityDetails,
      headerFields: [],
      headers: Headers.empty,
      servedBy: "network",
      at: 0 as NetworkResponse.NetworkResponse["at"]
    })
  const codec = Schema.toCodecJson(NetworkResponse.NetworkResponse)

  it("round-trips the server address and TLS details, present or not", () => {
    const present = response(
      Option.some(new NetworkResponse.ServerAddress({ ip: "127.0.0.1", port: 8443 })),
      Option.some(
        new NetworkResponse.SecurityDetails({
          protocol: Option.some("TLS 1.3"),
          subjectName: Option.some("example.com"),
          issuer: Option.none(),
          validFrom: Option.some(1794897046),
          validTo: Option.some(4948497046)
        })
      )
    )
    for (const sent of [present, response(Option.none(), Option.none())]) {
      const decoded = Schema.decodeUnknownSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(sent))))
      assert.deepStrictEqual(decoded.serverAddress, sent.serverAddress)
      assert.deepStrictEqual(decoded.securityDetails, sent.securityDetails)
    }
  })
})

const recorded = (sent: NetworkRequest.NetworkRequest, body: Uint8Array | undefined): Har.Recorded => ({
  request: sent,
  hop: Option.none(),
  end: Option.none(),
  body: Option.none(),
  requestBody: Option.some(Option.fromUndefinedOr(body)),
  frames: [],
  observedBy: Option.none(),
  done: Deferred.makeUnsafe<void>()
})

const writing = (
  include: ReadonlyArray<"requestBodies">,
  bodies: Har.Writing["bodies"] = { _tag: "Embed" }
): Har.Writing => ({ detail: "full", include: new Set(include), bodies })

const requestOf = (entry: Record<string, unknown>) => entry.request as Record<string, unknown>

describe("A WebSocket's frames in a HAR", () => {
  const clock = { wall: 0, monotonic: 0 as NetworkRequest.NetworkRequest["at"] }
  const handshake = (): Har.Recorded => ({
    ...recorded(request("GET", "wss://chat.example.com/socket"), undefined),
    frames: [
      new NetworkConnection.Frame({
        direction: "sent",
        payload: { _tag: "Text", text: "ping" },
        at: 1e6 as NetworkConnection.Frame["at"]
      }),
      new NetworkConnection.Frame({
        direction: "received",
        payload: { _tag: "Binary", bytes: new Uint8Array([1, 2]) },
        at: 2e6 as NetworkConnection.Frame["at"]
      })
    ]
  })

  it("are inline where bodies are embedded, and a .jsonl file, one message a line, where they are attached", () => {
    const embedded = Har.entryOf(handshake(), clock, writing([])).entry
    assert.strictEqual(embedded._webSocketMessages?.length, 2)
    const { entry, files } = Har.entryOf(handshake(), clock, writing([], { _tag: "File", prefix: "bodies/" }))
    assert.isUndefined(entry._webSocketMessages)
    assert.strictEqual(entry.response.content._file, "bodies/Q1.0.jsonl")
    assert.strictEqual(files.length, 1)
    assert.strictEqual(files[0]!.path, "bodies/Q1.0.jsonl")
    const lines = new TextDecoder().decode(files[0]!.content).trimEnd().split("\n").map((line) => JSON.parse(line))
    assert.deepStrictEqual(lines, [...(embedded._webSocketMessages ?? [])])
  })
})

describe("A request's body in a HAR", () => {
  const form = request("POST", "https://shop.example.com/login", {
    "content-type": "application/x-www-form-urlencoded"
  })
  const clock = { wall: 0, monotonic: 0 as NetworkRequest.NetworkRequest["at"] }

  it("is left out unless the export includes requestBodies, though its size is written", () => {
    const { entry } = Har.entryOf(recorded(form, new TextEncoder().encode("user=ada&password=x")), clock, writing([]))
    assert.isUndefined(requestOf(entry).postData)
    assert.strictEqual(requestOf(entry).bodySize, 19)
  })

  it("is text, with a form's params", () => {
    const { entry } = Har.entryOf(
      recorded(form, new TextEncoder().encode("user=ada&password=x")),
      clock,
      writing(["requestBodies"])
    )
    assert.deepStrictEqual(requestOf(entry).postData, {
      mimeType: "application/x-www-form-urlencoded",
      text: "user=ada&password=x",
      params: [{ name: "user", value: "ada" }, { name: "password", value: "x" }]
    })
  })

  it("is base64 where it isn't text and bodies are embedded, and a file where they are attached", () => {
    const upload = request("PUT", "https://shop.example.com/avatar", { "content-type": "image/png" })
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    const embedded = Har.entryOf(recorded(upload, bytes), clock, writing(["requestBodies"]))
    assert.deepStrictEqual(requestOf(embedded.entry).postData, {
      mimeType: "image/png",
      text: "iVBORw==",
      _encoding: "base64"
    })
    const attached = Har.entryOf(
      recorded(upload, bytes),
      clock,
      writing(["requestBodies"], { _tag: "File", prefix: "" })
    )
    assert.deepStrictEqual(requestOf(attached.entry).postData, {
      mimeType: "image/png",
      text: "",
      _file: "Q1.0-request.png"
    })
    assert.deepStrictEqual(attached.files, [{ path: "Q1.0-request.png", content: bytes }])
  })
})

const entry = (
  method: string,
  url: string,
  response: { readonly status: number; readonly text?: string; readonly headers?: ReadonlyArray<[string, string]> },
  postData?: string
) => ({
  startedDateTime: "2026-10-30T00:00:00.000Z",
  time: -1,
  request: {
    method,
    url,
    httpVersion: "",
    cookies: [],
    headers: [],
    queryString: [],
    ...(postData === undefined ? {} : { postData: { mimeType: "application/json", text: postData } }),
    headersSize: -1,
    bodySize: -1
  },
  response: {
    status: response.status,
    statusText: "",
    httpVersion: "",
    cookies: [],
    headers: (response.headers ?? []).map(([name, value]) => ({ name, value })),
    content: { size: -1, mimeType: "text/plain", ...(response.text === undefined ? {} : { text: response.text }) },
    redirectURL: "",
    headersSize: -1,
    bodySize: -1
  },
  cache: {},
  timings: { send: 0, wait: 0, receive: 0 }
})

const harOf = (entries: ReadonlyArray<unknown>) =>
  JSON.stringify({ log: { version: "1.2", creator: { name: "test", version: "0" }, entries } })

const paused = (method: NetworkRequest.NetworkRequest["method"], url: string, body?: string): Route.RequestPhase => ({
  phase: "request",
  request: request(method, url),
  requestBody: Effect.succeed(Option.fromUndefinedOr(body).pipe(Option.map((text) => new TextEncoder().encode(text))))
})

const decided = (decision: Route.Decision<"request">) => RouteDecision.data(decision)!

const fulfilled = (decision: Route.Decision<"request">) => {
  const data = decided(decision)
  assert.strictEqual(data._tag, "Fulfill")
  return (data as Extract<RouteDecision.Data, { _tag: "Fulfill" }>).response
}

const bodyText = (response: ReturnType<typeof fulfilled>) =>
  response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : ""

describe("Route.fromHar", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-replay-"))
  const write = (name: string, content: string | Uint8Array) => {
    const file = path.join(directory, name)
    fs.writeFileSync(file, content)
    return file
  }

  it.effect("answers with the latest entry matching method, URL and body", () =>
    Effect.gen(function*() {
      const file = write(
        "api.har",
        harOf([
          entry("GET", "https://shop.example.com/api/cart", { status: 200, text: "old" }),
          entry("GET", "https://shop.example.com/api/cart", {
            status: 200,
            text: "new",
            headers: [
              ["content-type", "application/json"],
              ["content-length", "99"],
              ["set-cookie", "session=REDACTED; Path=/"],
              ["x-kept", "1"]
            ]
          }),
          entry("POST", "https://shop.example.com/api/search", { status: 200, text: "shoes" }, "{\"q\":\"shoes\"}"),
          entry("POST", "https://shop.example.com/api/search", { status: 200, text: "hats" }, "{\"q\":\"hats\"}")
        ])
      )
      const handler = yield* Route.fromHar(file)
      const cart = fulfilled(yield* handler(paused("GET", "https://shop.example.com/api/cart")))
      assert.strictEqual(bodyText(cart), "new")
      assert.strictEqual(cart.status, 200)
      assert.strictEqual(cart.headers["x-kept"], "1")
      // A decoded body's length is its own, and a redacted cookie isn't replayed
      assert.notStrictEqual(cart.headers["content-length"], "99")
      assert.isTrue(Cookies.isEmpty(cart.cookies))
      const shoes = fulfilled(
        yield* handler(paused("POST", "https://shop.example.com/api/search", "{\"q\":\"shoes\"}"))
      )
      assert.strictEqual(bodyText(shoes), "shoes")
      // No entry matches: aborted by default
      const missing = decided(yield* handler(paused("GET", "https://shop.example.com/api/user")))
      assert.deepStrictEqual(missing, { _tag: "Abort", reason: "failed" })
      const through = yield* Route.fromHar(file, { notFound: "fallthrough" })
      assert.deepStrictEqual(decided(yield* through(paused("GET", "https://shop.example.com/api/user"))), {
        _tag: "Fallthrough"
      })
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads the zip content: \"attach\" writes, with the files its entries name", () =>
    Effect.gen(function*() {
      const recordedEntry = entry("GET", "https://shop.example.com/logo.png", { status: 200 })
      const har = harOf([{
        ...recordedEntry,
        response: { ...recordedEntry.response, content: { size: 3, mimeType: "image/png", _file: "Q9.0.png" } }
      }])
      const zipped = yield* Stream.make(Zip.file("har.har", har), Zip.file("Q9.0.png", new Uint8Array([1, 2, 3])))
        .pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.runCollect)
      const bytes = new Uint8Array(Array.from(zipped).flatMap((chunk) => Array.from(chunk)))
      // Its name doesn't say it is a zip: its signature does
      const handler = yield* Route.fromHar(write("recording.har", bytes))
      const logo = fulfilled(yield* handler(paused("GET", "https://shop.example.com/logo.png")))
      assert.deepStrictEqual(logo.body._tag === "Uint8Array" ? Array.from(logo.body.body) : [], [1, 2, 3])
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads a zip's HAR under any name ending in .har, in any case", () =>
    Effect.gen(function*() {
      const zipped = yield* Stream.make(
        Zip.file("Recording.HAR", harOf([entry("GET", "https://shop.example.com/", { status: 200, text: "home" })]))
      ).pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.runCollect)
      const bytes = new Uint8Array(Array.from(zipped).flatMap((chunk) => Array.from(chunk)))
      const handler = yield* Route.fromHar(write("uppercase.har.zip", bytes))
      assert.strictEqual(bodyText(fulfilled(yield* handler(paused("GET", "https://shop.example.com/")))), "home")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("fails as it is made, naming what the zip holds, for a zip with no HAR or with two", () =>
    Effect.gen(function*() {
      const har = harOf([entry("GET", "https://shop.example.com/", { status: 200, text: "home" })])
      for (
        const [name, files] of [
          ["none.zip", [Zip.file("notes.txt", "notes")]],
          ["two.zip", [Zip.file("first.har", har), Zip.file("second.HAR", har)]]
        ] as const
      ) {
        const zipped = yield* Stream.make(...files).pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.runCollect)
        const bytes = new Uint8Array(Array.from(zipped).flatMap((chunk) => Array.from(chunk)))
        const error = yield* Effect.flip(Route.fromHar(write(name, bytes)))
        assert.strictEqual(error.reason._tag, "InvalidInput")
        for (const file of files) assert.include(error.message, file.header.path)
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads a nested HAR and ignores directory entries ending in .har/", () =>
    Effect.gen(function*() {
      const zipped = yield* Stream.make(
        Zip.directory("other.har"),
        Zip.directory("dir"),
        Zip.file("dir/x.har", harOf([entry("GET", "https://shop.example.com/", { status: 200, text: "nested" })]))
      ).pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.runCollect)
      const bytes = new Uint8Array(Array.from(zipped).flatMap((chunk) => Array.from(chunk)))
      const handler = yield* Route.fromHar(write("nested.zip", bytes))
      assert.strictEqual(bodyText(fulfilled(yield* handler(paused("GET", "https://shop.example.com/")))), "nested")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("refuses two HAR entries even when they have the same name", () =>
    Effect.gen(function*() {
      const zipped = yield* Stream.make(
        Zip.file("har.har", harOf([entry("GET", "https://shop.example.com/", { status: 200, text: "first" })])),
        Zip.file("har.har", harOf([entry("GET", "https://shop.example.com/", { status: 200, text: "second" })]))
      ).pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.runCollect)
      const bytes = new Uint8Array(Array.from(zipped).flatMap((chunk) => Array.from(chunk)))
      const error = yield* Effect.flip(Route.fromHar(write("duplicate.zip", bytes)))
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.include(error.message, "har.har")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reports an empty zip as holding no HAR entries", () =>
    Effect.gen(function*() {
      const zipped = yield* Stream.empty.pipe(Stream.pipeThroughChannel(Zip.encode()), Stream.runCollect)
      const bytes = new Uint8Array(Array.from(zipped).flatMap((chunk) => Array.from(chunk)))
      const file = write("empty.zip", bytes)
      const error = yield* Effect.flip(Route.fromHar(file))
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.include(error.message, "zip holding one entry named *.har")
      assert.include(error.message, `${file} holds nothing`)
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads the files a plain HAR's entries name, relative to its directory", () =>
    Effect.gen(function*() {
      fs.mkdirSync(path.join(directory, "plain", "bodies"), { recursive: true })
      write("plain/bodies/logo.png", new Uint8Array([4, 5, 6]))
      write("plain/bodies/upload.bin", new Uint8Array([7, 8]))
      const logo = entry("GET", "https://shop.example.com/logo.png", { status: 200 })
      const upload = entry("PUT", "https://shop.example.com/upload", { status: 200, text: "stored" })
      const file = write(
        "plain/plain.har",
        harOf([
          {
            ...logo,
            response: { ...logo.response, content: { size: 3, mimeType: "image/png", _file: "bodies/logo.png" } }
          },
          entry("PUT", "https://shop.example.com/upload", { status: 200, text: "other" }, "{}"),
          {
            ...upload,
            request: {
              ...upload.request,
              postData: { mimeType: "application/octet-stream", text: "", _file: "bodies/upload.bin" }
            }
          }
        ])
      )
      const handler = yield* Route.fromHar(file)
      const answered = fulfilled(yield* handler(paused("GET", "https://shop.example.com/logo.png")))
      assert.deepStrictEqual(answered.body._tag === "Uint8Array" ? Array.from(answered.body.body) : [], [4, 5, 6])
      // A request's body in a file is matched as one in the entry is
      const stored = fulfilled(
        yield* handler({
          phase: "request",
          request: request("PUT", "https://shop.example.com/upload"),
          requestBody: Effect.succeed(Option.some(new Uint8Array([7, 8])))
        })
      )
      assert.strictEqual(bodyText(stored), "stored")
    }).pipe(Effect.provide(NodeServices.layer)))

  // On POSIX a backslash is an ordinary filename character, so the HAR's directory is the one before its last slash
  it.effect.skipIf(process.platform === "win32")(
    "reads a plain HAR's files beside it when its POSIX filename holds a literal backslash",
    () =>
      Effect.gen(function*() {
        fs.mkdirSync(path.join(directory, "backslash"))
        write("backslash/logo.png", new Uint8Array([4, 5, 6]))
        const logo = entry("GET", "https://shop.example.com/logo.png", { status: 200 })
        const file = write(
          "backslash/x\\y.har",
          harOf([{
            ...logo,
            response: { ...logo.response, content: { size: 3, mimeType: "image/png", _file: "logo.png" } }
          }])
        )
        const handler = yield* Route.fromHar(file)
        const answered = fulfilled(yield* handler(paused("GET", "https://shop.example.com/logo.png")))
        assert.deepStrictEqual(answered.body._tag === "Uint8Array" ? Array.from(answered.body.body) : [], [4, 5, 6])
      }).pipe(Effect.provide(NodeServices.layer))
  )

  it.effect("fails as it is made, naming the file, for a _file outside the HAR's directory or missing", () =>
    Effect.gen(function*() {
      fs.mkdirSync(path.join(directory, "escapes"), { recursive: true })
      write("secret.txt", "secret")
      const named = (file: string) => {
        const each = entry("GET", "https://shop.example.com/", { status: 200 })
        return harOf([{
          ...each,
          response: { ...each.response, content: { size: 1, mimeType: "text/plain", _file: file } }
        }])
      }
      for (const escaping of ["../secret.txt", path.join(directory, "secret.txt")]) {
        const error = yield* Effect.flip(Route.fromHar(write("escapes/escapes.har", named(escaping))))
        assert.strictEqual(error.reason._tag, "InvalidInput")
        assert.include(error.message, escaping)
      }
      const missing = yield* Effect.flip(Route.fromHar(write("escapes/missing.har", named("gone.bin"))))
      assert.strictEqual(missing.reason._tag, "ReadFailed")
      assert.include(missing.message, "gone.bin")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("refuses a plain HAR body reached through a symlink outside its directory", () =>
    Effect.gen(function*() {
      fs.mkdirSync(path.join(directory, "linked"), { recursive: true })
      write("private.txt", "private")
      fs.symlinkSync(path.join(directory, "private.txt"), path.join(directory, "linked", "body.txt"))
      const each = entry("GET", "https://shop.example.com/", { status: 200 })
      const file = write(
        "linked/log.har",
        harOf([{
          ...each,
          response: { ...each.response, content: { size: 7, mimeType: "text/plain", _file: "body.txt" } }
        }])
      )
      const error = yield* Effect.flip(Route.fromHar(file))
      assert.strictEqual(error.reason._tag, "InvalidInput")
      assert.include(error.message, "body.txt")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("reads attached bodies when the HAR path starts with parent directory segments", () =>
    Effect.gen(function*() {
      write("relative-body.txt", "body")
      const each = entry("GET", "https://shop.example.com/", { status: 200 })
      const file = write(
        "relative.har",
        harOf([{
          ...each,
          response: { ...each.response, content: { size: 4, mimeType: "text/plain", _file: "relative-body.txt" } }
        }])
      )
      const handler = yield* Route.fromHar(path.relative(process.cwd(), file))
      assert.strictEqual(bodyText(fulfilled(yield* handler(paused("GET", "https://shop.example.com/")))), "body")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("does not score an absent request header as a matching empty value", () =>
    Effect.gen(function*() {
      const url = "https://shop.example.com/empty-header"
      const each = entry("GET", url, { status: 200, text: "empty header" })
      const handler = yield* Route.fromHar(write(
        "empty-header.har",
        harOf([
          { ...each, request: { ...each.request, headers: [{ name: "x-empty", value: "" }] } },
          entry("GET", url, { status: 200, text: "latest" })
        ])
      ))
      assert.strictEqual(bodyText(fulfilled(yield* handler(paused("GET", url)))), "latest")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("tells entries apart by request headers: the most matching pairs win, a tie the latest", () =>
    Effect.gen(function*() {
      const url = "https://shop.example.com/api/item"
      const withHeaders = (text: string, headers: ReadonlyArray<[string, string]>) => {
        const each = entry("GET", url, { status: 200, text })
        return { ...each, request: { ...each.request, headers: headers.map(([name, value]) => ({ name, value })) } }
      }
      const file = write(
        "headers.har",
        harOf([
          withHeaders("baz1", [["X-Baz", "1"], ["accept", "*/*"]]),
          withHeaders("baz2", [["x-baz", "2"], ["accept", "*/*"]]),
          withHeaders("baz3", [["x-baz", "3"], ["accept", "*/*"]])
        ])
      )
      const handler = yield* Route.fromHar(file)
      const sent = (headers: Record<string, string>) =>
        handler({ phase: "request", request: request("GET", url, headers), requestBody: Effect.succeed(Option.none()) })
          .pipe(Effect.map((decision) => bodyText(fulfilled(decision))))
      // Names match whatever their case; values exactly
      assert.strictEqual(yield* sent({ "x-baz": "1", accept: "*/*" }), "baz1")
      assert.strictEqual(yield* sent({ "x-baz": "2" }), "baz2")
      assert.strictEqual(yield* sent({ "x-baz": "4", accept: "*/*" }), "baz3")
      assert.strictEqual(yield* sent({}), "baz3")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("matches a multipart form's body whatever boundary each submission chose", () =>
    Effect.gen(function*() {
      const url = "https://shop.example.com/api/upload"
      const form = (boundary: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nshoes\r\n--${boundary}--\r\n`
      const contentType = (boundary: string) => `multipart/form-data; boundary=${boundary}`
      const recorded = "----WebKitFormBoundaryRecorded0001"
      const each = entry("POST", url, { status: 200, text: "done" })
      const handler = yield* Route.fromHar(write(
        "multipart.har",
        harOf([{
          ...each,
          request: {
            ...each.request,
            headers: [{ name: "content-type", value: contentType(recorded) }],
            postData: { mimeType: contentType(recorded), text: form(recorded) }
          }
        }])
      ))
      // The browser picks a fresh boundary for each submission of the same fields
      const sent = "----WebKitFormBoundaryReplayed0002"
      const decision = yield* handler({
        phase: "request",
        request: request("POST", url, { "content-type": contentType(sent) }),
        requestBody: Effect.succeed(Option.some(new TextEncoder().encode(form(sent))))
      })
      assert.strictEqual(bodyText(fulfilled(decision)), "done")
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("doesn't match a multipart form whose fields differ, whatever its boundary", () =>
    Effect.gen(function*() {
      const url = "https://shop.example.com/api/upload"
      const form = (boundary: string, value: string) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${value}\r\n--${boundary}--\r\n`
      const contentType = (boundary: string) => `multipart/form-data; boundary=${boundary}`
      const recorded = "----WebKitFormBoundaryRecorded0001"
      const each = entry("POST", url, { status: 200, text: "done" })
      const handler = yield* Route.fromHar(write(
        "multipart-differs.har",
        harOf([{
          ...each,
          request: { ...each.request, postData: { mimeType: contentType(recorded), text: form(recorded, "shoes") } }
        }])
      ))
      const sent = "----WebKitFormBoundaryReplayed0002"
      const decision = yield* handler({
        phase: "request",
        request: request("POST", url, { "content-type": contentType(sent) }),
        requestBody: Effect.succeed(Option.some(new TextEncoder().encode(form(sent, "boots"))))
      })
      assert.deepStrictEqual(decided(decision), { _tag: "Abort", reason: "failed" })
    }).pipe(Effect.provide(NodeServices.layer)))

  for (
    const [label, recordedValue, sentValue, expected] of [
      [
        "matches an unchanged field containing the recorded boundary",
        "prefix-Recorded-suffix",
        "prefix-Recorded-suffix",
        "Fulfill"
      ],
      [
        "rejects changed fields containing their respective boundaries",
        "prefix-Recorded-suffix",
        "prefix-Replayed-suffix",
        "Abort"
      ]
    ] as const
  ) {
    it.effect(label, () =>
      Effect.gen(function*() {
        const url = "https://shop.example.com/api/upload"
        const form = (boundary: string, value: string) =>
          `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${value}\r\n--${boundary}--\r\n`
        const each = entry("POST", url, { status: 200, text: "done" })
        const handler = yield* Route.fromHar(write(
          `multipart-value-${expected}.har`,
          harOf([{
            ...each,
            request: {
              ...each.request,
              postData: { mimeType: "multipart/form-data; boundary=Recorded", text: form("Recorded", recordedValue) }
            }
          }])
        ))
        const decision = yield* handler({
          phase: "request",
          request: request("POST", url, { "content-type": "multipart/form-data; boundary=Replayed" }),
          requestBody: Effect.succeed(Option.some(new TextEncoder().encode(form("Replayed", sentValue))))
        })
        assert.strictEqual(decided(decision)._tag, expected)
      }).pipe(Effect.provide(NodeServices.layer)))
  }

  it.effect("matches binary multipart files with quoted boundaries and case-varied content types", () =>
    Effect.gen(function*() {
      const url = "https://shop.example.com/api/upload"
      const form = (boundary: string) =>
        new Uint8Array([
          ...new TextEncoder().encode(
            `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.bin"\r\n\r\n`
          ),
          0,
          255,
          254,
          ...new TextEncoder().encode(`\r\n--${boundary}--\r\n`)
        ])
      write("multipart-request.bin", form("Recorded"))
      const each = entry("POST", url, { status: 200, text: "done" })
      const handler = yield* Route.fromHar(write(
        "multipart-file.har",
        harOf([{
          ...each,
          request: {
            ...each.request,
            headers: [{ name: "Content-Type", value: "Multipart/Form-Data; BOUNDARY=\"Recorded\"" }],
            postData: { mimeType: "application/octet-stream", _file: "multipart-request.bin" }
          }
        }])
      ))
      for (
        const [type, expected] of [
          ["MULTIPART/FORM-DATA; Boundary=\"Replayed\"", "Fulfill"],
          ["application/octet-stream; boundary=\"Replayed\"", "Abort"],
          ["multipart/form-data", "Abort"]
        ] as const
      ) {
        const decision = yield* handler({
          phase: "request",
          request: request("POST", url, { "content-type": type }),
          requestBody: Effect.succeed(Option.some(form("Replayed")))
        })
        assert.strictEqual(decided(decision)._tag, expected)
      }
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("matches a body that isn't multipart only byte for byte", () =>
    Effect.gen(function*() {
      const url = "https://shop.example.com/api/upload"
      const body = (boundary: string) => `{"separator":"${boundary}"}`
      // A boundary parameter on another type is no boundary
      const contentType = (boundary: string) => `application/json; boundary=${boundary}`
      const recorded = "----WebKitFormBoundaryRecorded0001"
      const each = entry("POST", url, { status: 200, text: "done" })
      const handler = yield* Route.fromHar(write(
        "json-boundary.har",
        harOf([{
          ...each,
          request: {
            ...each.request,
            headers: [{ name: "content-type", value: contentType(recorded) }],
            postData: { mimeType: contentType(recorded), text: body(recorded) }
          }
        }])
      ))
      const sent = "----WebKitFormBoundaryReplayed0002"
      const decision = yield* handler({
        phase: "request",
        request: request("POST", url, { "content-type": contentType(sent) }),
        requestBody: Effect.succeed(Option.some(new TextEncoder().encode(body(sent))))
      })
      assert.deepStrictEqual(decided(decision), { _tag: "Abort", reason: "failed" })
    }).pipe(Effect.provide(NodeServices.layer)))

  it.effect("fails as it is made for a file that isn't a HAR", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(Route.fromHar(write("not.har", "{\"entries\": []}")))
      assert.strictEqual(error.reason._tag, "InvalidInput")
      const missing = yield* Effect.flip(Route.fromHar(path.join(directory, "missing.har")))
      assert.strictEqual(missing.reason._tag, "ReadFailed")
    }).pipe(Effect.provide(NodeServices.layer)))
})

describe("A HAR an export writes", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-har-"))
  const clock = { wall: Date.UTC(2026, 9, 30), monotonic: 0 as NetworkRequest.NetworkRequest["at"] }
  const at = (millis: number) => (millis * 1e6) as NetworkRequest.NetworkRequest["at"]
  const sent = (method: NetworkRequest.NetworkRequest["method"], url: string, type: string, hop: string) =>
    new NetworkRequest.NetworkRequest({
      ...request(method, url, { "content-type": type }),
      hop: hop as NetworkRequest.HopId,
      wallTime: clock.wall + 1,
      at: at(1)
    })

  /** A hop that finished with a response, as the model holds it. */
  const answered = (
    request: NetworkRequest.NetworkRequest,
    response: { readonly status: number; readonly headers: Record<string, string> },
    bodies: { readonly request: Uint8Array; readonly response: Uint8Array }
  ): Har.Recorded => {
    const state: Model.HopState = {
      response: Option.some(
        new NetworkResponse.NetworkResponse({
          hop: request.hop,
          url: request.url,
          status: response.status as NetworkResponse.StatusCode,
          statusText: "OK",
          httpVersion: Option.some("http/1.1"),
          serverAddress: Option.none(),
          securityDetails: Option.none(),
          headerFields: HeaderFields.fieldsOf(response.headers),
          headers: Headers.fromInput(response.headers),
          servedBy: "network",
          at: at(2)
        })
      ),
      sent: Option.none(),
      received: Option.none(),
      continued: Option.none()
    }
    const hop: Model.HopEntry = {
      request,
      state: { get: Effect.succeed(state), changes: Stream.make(state), getUnsafe: () => state },
      sentKnown: Deferred.makeUnsafe<void>(),
      end: Deferred.makeUnsafe<Model.HopEnd>(),
      fulfilled: Option.none(),
      page: Option.none(),
      context: Option.none()
    }
    return {
      request,
      hop: Option.some(hop),
      end: Option.some({
        _tag: "Finished",
        transferBytes: Option.none(),
        bodyBytes: Option.none(),
        requestHeadersBytes: Option.none(),
        responseHeadersBytes: Option.none(),
        at: at(3),
        httpVersion: Option.none(),
        serverAddress: Option.none(),
        securityProtocol: Option.none()
      }),
      body: Option.some(bodies.response),
      requestBody: Option.some(Option.some(bodies.request)),
      frames: [],
      observedBy: Option.none(),
      done: Deferred.makeUnsafe<void>()
    }
  }

  it.effect("is read back by replay, which answers with the bodies the recording had", () =>
    Effect.gen(function*() {
      const json = (text: string) => new TextEncoder().encode(text)
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
      const search = "https://shop.example.com/api/search"
      const { log } = Har.logOf(
        [
          answered(
            sent("POST", search, "application/json", "Q1.0"),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "set-cookie": [
                  "seen=1; Path=/; Domain=.example.com; Expires=Fri, 30 Oct 2026 12:00:00 GMT; HttpOnly",
                  "flavor=oat; Path=/a=b; SameSite=Lax; Expires=someday"
                ].join("\n")
              }
            },
            { request: json(`{"q":"shoes"}`), response: json(`["boots"]`) }
          ),
          answered(
            sent("POST", search, "application/json", "Q2.0"),
            { status: 200, headers: { "content-type": "application/json" } },
            { request: json(`{"q":"hats"}`), response: json(`["caps"]`) }
          ),
          answered(
            sent("PUT", "https://shop.example.com/logo", "image/png", "Q3.0"),
            { status: 201, headers: { "content-type": "image/png" } },
            { request: png, response: png }
          )
        ],
        [],
        clock,
        {
          detail: "full",
          include: new Set(["requestBodies", "cookies"]),
          bodies: { _tag: "Embed" }
        },
        { name: "Chromium", version: "155" }
      )
      const text = yield* Schema.encodeEffect(HarLog.LogJson)(log)
      // The schema writes every field the entries hold, in the order they hold them
      assert.strictEqual(text, JSON.stringify(log, null, 2))
      const [shoesEntry, , logoEntry] = log.log.entries
      // A cookie as the response set it, its domain's dot kept, but its expiry in ISO 8601 as HAR has it, and
      // left out where it isn't a date
      assert.deepStrictEqual(shoesEntry!.response.cookies, [
        {
          name: "seen",
          value: "1",
          path: "/",
          domain: ".example.com",
          expires: "2026-10-30T12:00:00.000Z",
          httpOnly: true
        },
        { name: "flavor", value: "oat", path: "/a=b", sameSite: "Lax" }
      ])
      // A body that isn't text is base64: a response's says so in HAR's `encoding`, a request's in `_encoding`
      assert.strictEqual(logoEntry!.response.content.encoding, "base64")
      assert.strictEqual(logoEntry!.request.postData?._encoding, "base64")

      const file = path.join(directory, "written.har")
      fs.writeFileSync(file, text)
      const handler = yield* Route.fromHar(file)
      const hats = fulfilled(yield* handler(paused("POST", search, `{"q":"hats"}`)))
      assert.strictEqual(bodyText(hats), `["caps"]`)
      const shoes = fulfilled(yield* handler(paused("POST", search, `{"q":"shoes"}`)))
      assert.strictEqual(bodyText(shoes), `["boots"]`)
      assert.deepStrictEqual(Cookies.getValue(shoes.cookies, "seen"), Option.some("1"))
      const logo = fulfilled(
        yield* handler({
          phase: "request",
          request: request("PUT", "https://shop.example.com/logo"),
          requestBody: Effect.succeed(Option.some(png))
        })
      )
      assert.strictEqual(logo.status, 201)
      assert.deepStrictEqual(logo.body._tag === "Uint8Array" ? Array.from(logo.body.body) : [], Array.from(png))
    }).pipe(Effect.provide(NodeServices.layer)))

  const bytes = (text: string) => new TextEncoder().encode(text)
  const full = (include: ReadonlyArray<"requestBodies" | "cookies" | "credentials">): Har.Writing => ({
    detail: "full",
    include: new Set(include),
    bodies: { _tag: "Embed" }
  })
  const entryOf = (recorded: Har.Recorded, include: ReadonlyArray<"requestBodies" | "cookies"> = []) =>
    Har.entryOf(recorded, clock, full(include)).entry

  it("names the package's version as its creator, generated from its package.json", () => {
    const { version } = JSON.parse(
      fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8")
    ) as { readonly version: string }
    assert.strictEqual(Version.version, version, "src/internal/version.ts is stale; run pnpm codegen")
    const { log } = Har.logOf([], [], clock, full([]), { name: "Chromium", version: "155" })
    assert.deepStrictEqual(log.log.creator, { name: "Strider", version })
  })

  it("names a dedicated worker's request's frame as its page and frame, where the browser says", () => {
    const frame = "N3" as Target.NavigableId
    const realm = "R9" as Target.RealmId
    const worker = (navigable: Option.Option<Target.NavigableId>) =>
      answered(
        new NetworkRequest.NetworkRequest({
          ...sent("GET", "https://shop.example.com/api", "text/plain", "Q1.0"),
          initiator: { _tag: "Worker", realm, navigable }
        }),
        { status: 200, headers: {} },
        { request: bytes(""), response: bytes("") }
      )
    const { log } = Har.logOf([worker(Option.some(frame))], [], clock, full([]), { name: "Chromium", version: "155" })
    assert.deepInclude(log.log.entries[0], { pageref: frame, _frameref: frame })
    assert.deepStrictEqual(log.log.pages?.map((page) => page.id), [frame])
    const unnamed = entryOf(worker(Option.none()))
    assert.isFalse("pageref" in unnamed || "_frameref" in unnamed, "no frame the browser didn't name")
  })

  it("writes a HAR page per top-level document load, with or without a request, and omits pages/pageref in minimal", () => {
    const main = "N1" as Target.NavigableId
    const other = "N2" as Target.NavigableId
    const d1 = "D1" as Target.DocumentId
    const d2 = "D2" as Target.DocumentId
    const d3 = "D3" as Target.DocumentId
    const loads: ReadonlyArray<Har.Load> = [
      { navigable: main, document: d1, url: "https://shop.example.com/a", at: at(5), title: Option.some("Page A") },
      { navigable: other, document: d2, url: "https://shop.example.com/b", at: at(7), title: Option.some("Page B") },
      { navigable: other, document: d3, url: "https://shop.example.com/c", at: at(9), title: Option.some("Page C") }
    ]
    // Request at at(1) precedes main's first load at at(5) and has no recorded document, so it gets a navigable fallback
    const request = answered(
      new NetworkRequest.NetworkRequest({
        ...sent("GET", "https://shop.example.com/", "text/html", "Q1.0"),
        initiator: { _tag: "Worker", realm: "R1" as Target.RealmId, navigable: Option.some(main) }
      }),
      { status: 200, headers: {} },
      { request: bytes(""), response: bytes("") }
    )
    const browser = { name: "Chromium", version: "155" }
    const { log } = Har.logOf([request], loads, clock, full([]), browser)
    assert.deepStrictEqual(log.log.pages, [
      { startedDateTime: "2026-10-30T00:00:00.001Z", id: main, title: main, pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.005Z", id: d1, title: "Page A", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.007Z", id: d2, title: "Page B", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.009Z", id: d3, title: "Page C", pageTimings: {} }
    ])
    const loadOnly = Har.logOf([], loads.slice(0, 1), clock, full([]), browser).log
    assert.deepStrictEqual(loadOnly.log.pages?.map((page) => page.id), [d1], "a load with no request")
    assert.deepStrictEqual(loadOnly.log.entries, [])
    const minimal = Har.logOf([request], loads, clock, { ...full([]), detail: "minimal" }, browser).log
    assert.deepStrictEqual(minimal.log.pages, [])
    assert.isFalse("pageref" in minimal.log.entries[0]!, "minimal entries omit pageref")
  })

  it("groups iframe and dedicated-worker requests under the top-level document and preserves _frameref", () => {
    const pageId = "N1" as Target.NavigableId
    const iframeId = "N2" as Target.NavigableId
    const d1 = "D1" as Target.DocumentId
    const d2 = "D2" as Target.DocumentId
    const v1 = "V1" as PageNavigation.Id
    const v2 = "V2" as PageNavigation.Id
    const vFrame = "V3" as PageNavigation.Id
    const loads: ReadonlyArray<Har.Load> = [
      {
        navigable: pageId,
        document: d1,
        url: "https://shop.example.com/one",
        navigation: v1,
        response: Option.some("Q1.0" as NetworkRequest.HopId),
        at: at(10),
        domContentLoadedAt: at(15),
        loadedAt: at(25),
        title: Option.some("First")
      },
      {
        navigable: pageId,
        document: d2,
        url: "https://shop.example.com/two",
        navigation: v2,
        response: Option.some("Q5.0" as NetworkRequest.HopId),
        at: at(40),
        title: Option.some("Second")
      }
    ]
    const withPage = (
      recorded: Har.Recorded,
      document: Option.Option<Har.RecordedDocument>
    ): Har.Recorded => ({
      ...recorded,
      document,
      hop: Option.map(recorded.hop, (entry) => ({
        ...entry,
        page: Option.some({ id: pageId } as Model.PageEntry)
      }))
    })
    const doc1 = Option.some<Har.RecordedDocument>({ id: d1, url: "https://shop.example.com/one" })
    const entries: ReadonlyArray<Har.Recorded> = [
      // Top-level document request for d1
      withPage(
        answered(
          new NetworkRequest.NetworkRequest({
            ...sent("GET", "https://shop.example.com/one", "text/html", "Q1.0"),
            resourceType: "document",
            initiator: { _tag: "Document", navigable: pageId, navigation: Option.some(v1) },
            wallTime: clock.wall + 5,
            at: at(5)
          }),
          { status: 200, headers: {} },
          { request: bytes(""), response: bytes("") }
        ),
        Option.none()
      ),
      // Iframe document navigation while d1 is active
      withPage(
        answered(
          new NetworkRequest.NetworkRequest({
            ...sent("GET", "https://shop.example.com/child", "text/html", "Q2.0"),
            resourceType: "document",
            initiator: { _tag: "Document", navigable: iframeId, navigation: Option.some(vFrame) },
            wallTime: clock.wall + 12,
            at: at(12)
          }),
          { status: 200, headers: {} },
          { request: bytes(""), response: bytes("") }
        ),
        doc1
      ),
      // Dedicated worker started by the iframe
      withPage(
        answered(
          new NetworkRequest.NetworkRequest({
            ...sent("GET", "https://shop.example.com/worker-api", "application/json", "Q3.0"),
            resourceType: "fetch",
            initiator: { _tag: "Worker", realm: "R9" as Target.RealmId, navigable: Option.some(iframeId) },
            wallTime: clock.wall + 14,
            at: at(14)
          }),
          { status: 200, headers: {} },
          { request: bytes(""), response: bytes("") }
        ),
        doc1
      ),
      // Shared/service worker request (no page, no frame)
      answered(
        new NetworkRequest.NetworkRequest({
          ...sent("GET", "https://shop.example.com/sw-api", "application/json", "Q4.0"),
          resourceType: "fetch",
          initiator: { _tag: "Worker", realm: "R10" as Target.RealmId, navigable: Option.none() },
          wallTime: clock.wall + 16,
          at: at(16)
        }),
        { status: 200, headers: {} },
        { request: bytes(""), response: bytes("") }
      ),
      // Next top-level document navigation while d1 is still active: must attribute to d2 via navigation id
      withPage(
        answered(
          new NetworkRequest.NetworkRequest({
            ...sent("GET", "https://shop.example.com/two", "text/html", "Q5.0"),
            resourceType: "document",
            initiator: { _tag: "Document", navigable: pageId, navigation: Option.some(v2) },
            wallTime: clock.wall + 35,
            at: at(35)
          }),
          { status: 200, headers: {} },
          { request: bytes(""), response: bytes("") }
        ),
        doc1
      )
    ]
    const browser = { name: "Chromium", version: "155" }
    const { log } = Har.logOf(entries, loads, clock, full([]), browser)
    assert.deepStrictEqual(log.log.pages, [
      {
        startedDateTime: "2026-10-30T00:00:00.005Z",
        id: d1,
        title: "First",
        pageTimings: { onContentLoad: 10, onLoad: 20 }
      },
      {
        startedDateTime: "2026-10-30T00:00:00.035Z",
        id: d2,
        title: "Second",
        pageTimings: {}
      }
    ])
    assert.deepStrictEqual(
      log.log.entries.map((each) => ({ pageref: each.pageref, frameref: each._frameref })),
      [
        { pageref: d1, frameref: pageId },
        { pageref: d1, frameref: iframeId },
        { pageref: d1, frameref: iframeId },
        { pageref: undefined, frameref: undefined },
        { pageref: d2, frameref: pageId }
      ]
    )
    // Trace mode (pageRef: "page") keeps top-level NavigableId as pageref, including for iframe requests
    const traceLog = Har.logOf(entries, loads, clock, { ...full([]), pageRef: "page" }, browser).log
    assert.deepStrictEqual(
      traceLog.log.entries.map((each) => ({ pageref: each.pageref, frameref: each._frameref })),
      [
        { pageref: pageId, frameref: pageId },
        { pageref: pageId, frameref: iframeId },
        { pageref: pageId, frameref: iframeId },
        { pageref: undefined, frameref: undefined },
        { pageref: pageId, frameref: pageId }
      ]
    )
  })

  it("matches redirect chains and early document requests without navigation id via response hop prefix", () => {
    const pageId = "N1" as Target.NavigableId
    const d1 = "D1" as Target.DocumentId
    const d2 = "D2" as Target.DocumentId
    const loads: ReadonlyArray<Har.Load> = [
      {
        navigable: pageId,
        document: d2,
        url: "https://shop.example.com/landed",
        response: Option.some("Q8.1" as NetworkRequest.HopId),
        at: at(20),
        title: Option.some("Landed")
      }
    ]
    const prevDoc = Option.some<Har.RecordedDocument>({ id: d1, url: "https://shop.example.com/start" })
    const hop = (id: string, url: string, status: number, instant: number): Har.Recorded => ({
      ...answered(
        new NetworkRequest.NetworkRequest({
          ...sent("GET", url, "text/html", id),
          resourceType: "document",
          initiator: { _tag: "Document", navigable: pageId, navigation: Option.none() },
          wallTime: clock.wall + instant,
          at: at(instant)
        }),
        { status, headers: {} },
        { request: bytes(""), response: bytes("") }
      ),
      document: prevDoc
    })
    const { log } = Har.logOf(
      [
        hop("Q8.0", "https://shop.example.com/redirect", 302, 5),
        hop("Q8.1", "https://shop.example.com/landed", 200, 12)
      ],
      loads,
      clock,
      full([]),
      { name: "Firefox", version: "158" }
    )
    assert.deepStrictEqual(
      log.log.pages?.map((page) => ({ id: page.id, title: page.title, startedDateTime: page.startedDateTime })),
      [
        { id: d2, title: "Landed", startedDateTime: "2026-10-30T00:00:00.005Z" }
      ]
    )
    assert.deepStrictEqual(log.log.entries.map((entry) => entry.pageref), [d2, d2])
  })

  it("preserves empty titles, redacts credentials on URL fallback, and creates fallback pages for pre-existing documents", () => {
    const pageId = "N1" as Target.NavigableId
    const preExisting = "D0" as Target.DocumentId
    const emptyTitle = "D1" as Target.DocumentId
    const fallbackTitle = "D2" as Target.DocumentId
    const loads: ReadonlyArray<Har.Load> = [
      {
        navigable: pageId,
        document: emptyTitle,
        url: "https://user:pass@shop.example.com/empty",
        at: at(10),
        title: Option.some("")
      },
      {
        navigable: pageId,
        document: fallbackTitle,
        url: "https://user:pass@shop.example.com/fallback",
        at: at(20),
        title: Option.none()
      }
    ]
    const preExistingRequest: Har.Recorded = {
      ...answered(
        new NetworkRequest.NetworkRequest({
          ...sent("GET", "https://shop.example.com/api", "application/json", "Q1.0"),
          initiator: { _tag: "Document", navigable: pageId, navigation: Option.none() },
          wallTime: clock.wall + 3,
          at: at(3)
        }),
        { status: 200, headers: {} },
        { request: bytes(""), response: bytes("") }
      ),
      document: Option.some({ id: preExisting, url: "https://alice:secret@shop.example.com/before" })
    }
    const browser = { name: "Chromium", version: "155" }
    const redacted = Har.logOf([preExistingRequest], loads, clock, full([]), browser).log
    assert.deepStrictEqual(
      redacted.log.pages?.map((page) => ({ id: page.id, title: page.title })),
      [
        { id: preExisting, title: "https://REDACTED@shop.example.com/before" },
        { id: emptyTitle, title: "" },
        { id: fallbackTitle, title: "https://REDACTED@shop.example.com/fallback" }
      ]
    )
    assert.strictEqual(redacted.log.entries[0]!.pageref, preExisting)
    const unredacted = Har.logOf([preExistingRequest], loads, clock, full(["credentials"]), browser).log
    assert.deepStrictEqual(
      unredacted.log.pages?.map((page) => ({ id: page.id, title: page.title })),
      [
        { id: preExisting, title: "https://alice:secret@shop.example.com/before" },
        { id: emptyTitle, title: "" },
        { id: fallbackTitle, title: "https://user:pass@shop.example.com/fallback" }
      ]
    )
  })

  it("attributes unattributed WebSocket handshakes to their latest load or navigable fallback", () => {
    const handshakeFirst = "N1" as Target.NavigableId
    const loadFirst = "N2" as Target.NavigableId
    const handshakeOnly = "N3" as Target.NavigableId
    const d1 = "D1" as Target.DocumentId
    const d2 = "D2" as Target.DocumentId
    const handshake = (hop: string, page: Target.NavigableId, instant: number): Har.Recorded => {
      const recorded = answered(
        new NetworkRequest.NetworkRequest({
          ...sent("GET", "ws://shop.example.com/socket", "text/plain", hop),
          resourceType: "webSocket",
          initiator: { _tag: "Unattributed" },
          wallTime: clock.wall + instant,
          at: at(instant)
        }),
        { status: 101, headers: {} },
        { request: bytes(""), response: bytes("") }
      )
      return {
        ...recorded,
        hop: Option.map(recorded.hop, (entry) => ({
          ...entry,
          page: Option.some({ id: page } as Model.PageEntry)
        }))
      }
    }
    const loads: ReadonlyArray<Har.Load> = [
      {
        navigable: handshakeFirst,
        document: d1,
        url: "https://shop.example.com/one",
        at: at(6),
        title: Option.some("One")
      },
      { navigable: loadFirst, document: d2, url: "https://shop.example.com/two", at: at(2), title: Option.some("Two") }
    ]
    const entries = [
      handshake("WS1", handshakeFirst, 4),
      handshake("WS2", loadFirst, 8),
      handshake("WS3", handshakeOnly, 10)
    ]
    const { log } = Har.logOf(entries, loads, clock, full([]), { name: "Chromium", version: "155" })
    assert.deepStrictEqual(log.log.pages, [
      { startedDateTime: "2026-10-30T00:00:00.002Z", id: d2, title: "Two", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.004Z", id: handshakeFirst, title: handshakeFirst, pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.006Z", id: d1, title: "One", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.010Z", id: handshakeOnly, title: handshakeOnly, pageTimings: {} }
    ])
    assert.deepStrictEqual(
      log.log.entries.map((entry) => ({ pageref: entry.pageref, hasFrameref: "_frameref" in entry })),
      [
        { pageref: handshakeFirst, hasFrameref: false },
        { pageref: d2, hasFrameref: false },
        { pageref: handshakeOnly, hasFrameref: false }
      ]
    )
  })

  it("uses request wallTime for request-started and tied pages, and anchored wallTime for load-started pages", () => {
    const loadFirst = "N1" as Target.NavigableId
    const tied = "N2" as Target.NavigableId
    const loadOnly = "N3" as Target.NavigableId
    const delayedRequest = "N4" as Target.NavigableId
    const d1 = "D1" as Target.DocumentId
    const d2 = "D2" as Target.DocumentId
    const d3 = "D3" as Target.DocumentId
    const entry = (hop: string, navigable: Target.NavigableId, instant: number, wallOffset: number) =>
      answered(
        new NetworkRequest.NetworkRequest({
          ...sent("GET", `https://shop.example.com/${hop}`, "text/html", hop),
          initiator: { _tag: "Document", navigable, navigation: Option.none() },
          wallTime: clock.wall + wallOffset,
          at: at(instant)
        }),
        { status: 200, headers: {} },
        { request: bytes(""), response: bytes("") }
      )
    const loads: ReadonlyArray<Har.Load> = [
      { navigable: loadFirst, document: d1, url: "https://shop.example.com/1", at: at(10), title: Option.some("One") },
      { navigable: tied, document: d2, url: "https://shop.example.com/2", at: at(20), title: Option.some("Two") },
      { navigable: loadOnly, document: d3, url: "https://shop.example.com/3", at: at(30), title: Option.some("Three") }
    ]
    const entries = [
      // Load precedes this request: page keeps the load's anchored wallTime (10 ms), entry keeps request.wallTime (2 ms)
      entry("Q1", loadFirst, 40, 2),
      // Same monotonic instant as the load: request's browser wallTime (7 ms) wins over the load's anchored time (20 ms)
      entry("Q2", tied, 20, 7),
      // Host receipt delayed to 50 ms after clock anchor, while the browser started the request at 5 ms
      entry("Q3", delayedRequest, 50, 5)
    ]
    const { log } = Har.logOf(entries, loads, clock, full([]), { name: "Chromium", version: "155" })
    assert.deepStrictEqual(log.log.pages, [
      { startedDateTime: "2026-10-30T00:00:00.010Z", id: d1, title: "One", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.007Z", id: d2, title: "Two", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.030Z", id: d3, title: "Three", pageTimings: {} },
      { startedDateTime: "2026-10-30T00:00:00.005Z", id: delayedRequest, title: delayedRequest, pageTimings: {} }
    ])
    assert.deepStrictEqual(
      log.log.entries.map((each) => each.startedDateTime),
      [
        "2026-10-30T00:00:00.002Z",
        "2026-10-30T00:00:00.007Z",
        "2026-10-30T00:00:00.005Z"
      ]
    )
  })

  it("writes 0 as the size of a request that sent no body, and -1 where its body wasn't read", () => {
    const get = sent("GET", "https://shop.example.com/", "text/plain", "Q1.0")
    const hop = answered(get, { status: 200, headers: {} }, { request: bytes(""), response: bytes("") })
    assert.strictEqual(entryOf({ ...hop, requestBody: Option.some(Option.none()) }).request.bodySize, 0)
    assert.isUndefined(
      entryOf({ ...hop, requestBody: Option.some(Option.none()) }, ["requestBodies"]).request.postData
    )
    assert.strictEqual(entryOf({ ...hop, requestBody: Option.none() }).request.bodySize, -1)
  })

  it("writes a response's body and transfer sizes as the hop's end counted them, and what decoding saved", () => {
    const get = sent("GET", "https://shop.example.com/", "text/plain", "Q1.0")
    const hop = answered(
      get,
      { status: 200, headers: { "content-type": "text/plain" } },
      { request: bytes(""), response: bytes("x".repeat(100)) }
    )
    const counted = (transferBytes: Option.Option<number>, bodyBytes: Option.Option<number>) =>
      entryOf({
        ...hop,
        end: Option.some({
          _tag: "Finished",
          transferBytes,
          bodyBytes,
          requestHeadersBytes: Option.none(),
          responseHeadersBytes: Option.none(),
          at: at(3),
          httpVersion: Option.none(),
          serverAddress: Option.none(),
          securityProtocol: Option.none()
        })
      })
        .response
    const known = counted(Option.some(300), Option.some(40))
    assert.deepInclude(known, { bodySize: 40, _transferSize: 300 })
    assert.strictEqual(known.content.compression, 60)
    const unknown = counted(Option.some(300), Option.none())
    assert.deepInclude(unknown, { bodySize: -1, _transferSize: 300 })
    assert.isUndefined(unknown.content.compression)
  })

  it("writes the header blocks a failed hop counted before it failed, and no body or transfer total", () => {
    const get = sent("GET", "https://shop.example.com/", "text/plain", "Q1.0")
    const hop = answered(
      get,
      { status: 200, headers: { "content-type": "text/plain" } },
      { request: bytes(""), response: bytes("") }
    )
    const written = entryOf({
      ...hop,
      end: Option.some({
        _tag: "Failed",
        error: "NS_ERROR_NET_RESET",
        requestHeadersBytes: Option.some(366),
        responseHeadersBytes: Option.some(182),
        canceled: false,
        at: at(3)
      })
    })
    assert.strictEqual(written.request.headersSize, 366)
    assert.deepInclude(written.response, { headersSize: 182, bodySize: -1, _transferSize: -1 })
  })

  it("keeps a MIME type's parameters, in a response's content and a request's postData", () => {
    const upload = sent("POST", "https://shop.example.com/upload", "multipart/form-data; boundary=x", "Q1.0")
    const written = entryOf(
      answered(
        upload,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        { request: bytes("--x--"), response: bytes("<p>é</p>") }
      ),
      ["requestBodies"]
    )
    assert.strictEqual(written.response.content.mimeType, "text/html; charset=utf-8")
    assert.strictEqual(written.response.content.text, "<p>é</p>")
    assert.strictEqual(written.request.postData?.mimeType, "multipart/form-data; boundary=x")
  })

  it("writes a body that isn't valid UTF-8 as base64, whatever its MIME type says", () => {
    const invalid = new Uint8Array([0x61, 0xff, 0xfe])
    const post = sent("POST", "https://shop.example.com/notes", "text/plain", "Q1.0")
    const written = entryOf(
      answered(
        post,
        { status: 200, headers: { "content-type": "text/plain" } },
        { request: invalid, response: invalid }
      ),
      ["requestBodies"]
    )
    assert.strictEqual(written.response.content.text, "Yf/+")
    assert.strictEqual(written.response.content.encoding, "base64")
    assert.deepStrictEqual(written.request.postData, { mimeType: "text/plain", text: "Yf/+", _encoding: "base64" })
  })

  it("preserves a leading UTF-8 BOM when exporting text bodies for replay", () => {
    const text = "\uFEFFhello"
    const post = sent("POST", "https://shop.example.com/notes", "text/plain", "Q1.0")
    const written = entryOf(
      answered(
        post,
        { status: 200, headers: { "content-type": "text/plain" } },
        { request: bytes(text), response: bytes(text) }
      ),
      ["requestBodies"]
    )
    assert.strictEqual(written.response.content.text, text)
    assert.strictEqual(written.request.postData?.text, text)
  })

  const withCookies = (headers: Record<string, string>, response: Record<string, string>) => {
    const get = new NetworkRequest.NetworkRequest({
      ...request("GET", "https://shop.example.com/", headers),
      at: at(1)
    })
    return answered(get, { status: 200, headers: response }, { request: bytes(""), response: bytes("") })
  }

  it("reads a Set-Cookie's Max-Age as its expiry from the response's time, before its Expires", () => {
    const written = entryOf(
      withCookies(
        {},
        {
          "set-cookie": [
            "a=1; Expires=Fri, 30 Oct 2026 12:00:00 GMT; Max-Age=60",
            "b=2; Max-Age=0",
            "c=3; Max-Age=soon; Expires=Fri, 30 Oct 2026 12:00:00 GMT"
          ].join("\n")
        }
      ),
      ["cookies"]
    )
    assert.deepStrictEqual(written.response.cookies, [
      { name: "a", value: "1", expires: new Date(Date.UTC(2026, 9, 30) + 2 + 60_000).toISOString() },
      { name: "b", value: "2", expires: new Date(0).toISOString() },
      { name: "c", value: "3", expires: "2026-10-30T12:00:00.000Z" }
    ])
  })

  it("exports cookies whose numeric Max-Age exceeds the date range", () => {
    for (const maxAge of ["999999999999999", "9".repeat(400)]) {
      const written = entryOf(withCookies({}, { "set-cookie": `a=1; Max-Age=${maxAge}` }))
      assert.strictEqual(written.response.cookies.length, 1)
      assert.strictEqual(written.response.cookies[0]!.value, "REDACTED")
      assert.strictEqual(written.response.cookies[0]!.expires, new Date(8.64e15).toISOString())
    }
  })

  it("keeps a cookie with no name, in a request's Cookie and a response's Set-Cookie", () => {
    const written = entryOf(withCookies({ cookie: "a=1; token" }, { "set-cookie": "secret; Path=/" }), ["cookies"])
    assert.deepStrictEqual(written.request.cookies, [{ name: "a", value: "1" }, { name: "", value: "token" }])
    assert.deepStrictEqual(written.response.cookies, [{ name: "", value: "secret", path: "/" }])
  })

  it("redacts the value of a cookie with no name, in its headers and its cookies", () => {
    const written = entryOf(withCookies({ cookie: "a=1; token" }, { "set-cookie": "secret; Path=/" }))
    assert.deepStrictEqual(written.request.cookies, [{ name: "a", value: "REDACTED" }, { name: "", value: "REDACTED" }])
    assert.deepStrictEqual(written.request.headers, [{ name: "cookie", value: "a=REDACTED; REDACTED" }])
    assert.deepStrictEqual(written.response.cookies, [{ name: "", value: "REDACTED", path: "/" }])
    assert.deepStrictEqual(
      written.response.headers.filter((header) => header.name === "set-cookie"),
      [{ name: "set-cookie", value: "REDACTED; Path=/" }]
    )
  })
})
