/**
 * HAR replay: a route handler that answers requests from a recorded HAR.
 *
 * - **Reading.** The file is read once, as the handler is made: a HAR, or a zip such as `content: "attach"`
 *   writes, told apart by the zip's signature, never by the file's extension. A zip's HAR is its one entry whose
 *   name ends in `.har`, in any case, so another tool's zip reads too; one with none, or more than one, fails as
 *   the handler is made. The HAR is decoded with the schema an export writes with (`harLog.ts`), so one that
 *   isn't HAR 1.2 fails as the handler is made. Bodies come from an entry's `text`, base64 where its `encoding`
 *   (a response's) or `_encoding` (a request's) says so, or the file its `_file` names: in the zip, or for a
 *   plain HAR beside it, relative to its directory. A plain HAR's files are all read as the handler is made, and
 *   one outside its directory, or one that can't be read, fails it then.
 * - **Matching.** An entry matches a request by method and URL, and by body where both have one: byte for byte,
 *   or, where both are `multipart/form-data`, with each one's own boundary delimiters removed, as a browser
 *   picks a fresh boundary for each submission. Among those, the one whose recorded request headers the request
 *   sent most of wins (names in any case, values exact), and of those the latest, as a later recording of the
 *   same request is the newer answer.
 * - **Answering.** A matched entry's response is fulfilled as recorded: a redirect as a redirect, which the
 *   browser follows to the next request. A response's body is replayed decoded, so the headers that describe
 *   an encoding or a length go, and a `Set-Cookie` whose value an export redacted goes with them. An entry that
 *   failed without a response is replayed as a failure.
 */
import * as Bytes from "effect/Bytes"
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as FileSystem from "effect/FileSystem"
import * as Cookies from "effect/http/Cookies"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Har from "../Har.ts"
import * as Reason from "../Reason.ts"
import type * as Route from "../Route.ts"
import * as HarLog from "./harLog.ts"
import * as Operation from "./operation.ts"
import * as Paths from "./paths.ts"
import * as RouteDecision from "./routeDecision.ts"

/** Settings for `Route.fromHar`. */
export interface Options {
  readonly notFound?: "abort" | "fallthrough" | undefined
}

/** A zip starts with its first entry's header, or, when it holds nothing, with its end-of-central-directory record. */
const zipSignatures = [[0x50, 0x4b, 0x03, 0x04], [0x50, 0x4b, 0x05, 0x06]]

/** The headers a decoded body can't be replayed with. */
const describesEncoding = new Set(["content-encoding", "content-length", "transfer-encoding"])

/** A HAR as replay reads it: its entries, and the files a zip holds beside it. */
const read = Effect.fnUntraced(function*(path: string) {
  const fs = yield* FileSystem.FileSystem
  const bytes = yield* fs.readFile(path)
  const files = new Map<string, Uint8Array>()
  let har = bytes
  if (zipSignatures.some((signature) => signature.every((byte, at) => bytes[at] === byte))) {
    // The zip's HAR is its one entry named `*.har`, in any case: `har.har` in Strider's export, any such name in
    // another tool's or one renamed by hand. None, or more than one, is refused rather than one picked. They are
    // counted as the zip is read, since two entries of one name are one in `files`
    const names: Array<string> = []
    const hars: Array<Uint8Array> = []
    // Effect marks Zip experimental: it loads here, on a zip's read, so programs that never read one don't load it
    const Zip = yield* Effect.promise(() => import("effect/encoding/Zip"))
    yield* Stream.make(bytes).pipe(
      Stream.pipeThroughChannel(Zip.decode()),
      Stream.runForEach((entry) =>
        Stream.mkUint8Array(entry.body).pipe(Effect.map((content) => {
          names.push(entry.header.path)
          if (entry.header.type === "File" && entry.header.path.toLowerCase().endsWith(".har")) hars.push(content)
          files.set(entry.header.path, content)
        }))
      )
    )
    if (hars.length !== 1) {
      const held = names.length === 0 ? "nothing" : names.join(", ")
      return yield* Effect.fail(
        new Reason.InvalidInput({
          input: "path",
          expected: "a HAR, or a zip holding one entry named *.har",
          hint: `${path} holds ${held}`
        })
      )
    }
    har = hars[0]!
  }
  const log = yield* Schema.decodeUnknownEffect(HarLog.LogJson)(new TextDecoder().decode(har)).pipe(
    Effect.mapError((error) =>
      new Reason.InvalidInput({ input: "path", expected: "a HAR 1.2 log", hint: `${path}: ${error.message}` })
    )
  )
  if (har === bytes) {
    // A plain HAR's files are beside it, named relative to its directory, and never outside it: neither by
    // their names nor by a symbolic link on the way, so containment is checked on the real paths. It holds for
    // the directory as it is now: `FileSystem` can't open a file without following links, so a link swapped in
    // between the check and the read is followed
    const readFailed = (name: string) => (error: { readonly message: string }) =>
      new Har.ReadFailed({ path, hint: `${name}: ${error.message}`, cause: error })
    const rules = Paths.hostRules(yield* Effect.serviceOption(Path.Path))
    const parent = Paths.dirname(path, rules)
    const directory = yield* fs.realPath(parent).pipe(Effect.mapError(readFailed(parent)))
    const named = new Set(log.log.entries.flatMap((entry) => [
      ...(entry.request.postData?._file === undefined ? [] : [entry.request.postData._file]),
      ...(entry.response.content._file === undefined ? [] : [entry.response.content._file])
    ]))
    const outside = (name: string) =>
      new Reason.InvalidInput({
        input: "path",
        expected: "a HAR whose _file names are inside its directory",
        hint: `${path} names ${name}, outside ${directory}`
      })
    for (const name of named) {
      const inside = Paths.within(directory, name, rules)
      if (inside === undefined || inside === "") return yield* Effect.fail(outside(name))
      const real = yield* fs.realPath(`${directory}/${inside}`).pipe(Effect.mapError(readFailed(name)))
      const really = Paths.within(directory, real, rules)
      if (really === undefined || really === "") return yield* Effect.fail(outside(name))
      files.set(name, yield* fs.readFile(real).pipe(Effect.mapError(readFailed(name))))
    }
  }
  return { entries: log.log.entries, files }
})

/**
 * How many of an entry's recorded request headers the request sent alike: names in any case, values exact. A
 * header the request didn't send matches nothing, an empty recorded value included.
 */
const sharedHeaders = (entry: HarLog.Entry, sent: Readonly<Record<string, string | undefined>>) =>
  entry.request.headers.filter(({ name, value }) => {
    const values = sent[name.toLowerCase()]
    return values !== undefined && values.split("\n").includes(value)
  }).length

/** The boundary a `multipart/form-data` content type declares, as bytes, if it is one that declares it. */
const multipartBoundary = (contentType: string | undefined): Uint8Array | undefined => {
  if (contentType === undefined) return undefined
  const [type = "", ...parameters] = contentType.split(";")
  if (type.trim().toLowerCase() !== "multipart/form-data") return undefined
  for (const parameter of parameters) {
    const at = parameter.indexOf("=")
    if (at === -1 || parameter.slice(0, at).trim().toLowerCase() !== "boundary") continue
    const value = parameter.slice(at + 1).trim().replace(/^"(.*)"$/, "$1")
    return value === "" ? undefined : new TextEncoder().encode(value)
  }
  return undefined
}

/**
 * A multipart body with its boundary's delimiters removed: `--` and the boundary where they start the body or
 * follow a CRLF. A part's content can't hold that sequence, so every byte of its fields and files is kept, the
 * boundary's text inside a value included.
 */
const withoutDelimiters = (bytes: Uint8Array, boundary: Uint8Array): Uint8Array => {
  const delimiter = new Uint8Array(boundary.length + 2)
  delimiter.set([0x2d, 0x2d])
  delimiter.set(boundary, 2)
  const kept = new Uint8Array(bytes.length)
  let length = 0
  let from = 0
  let at = 0
  while (at + delimiter.length <= bytes.length) {
    const starts = at === 0 || (bytes[at - 2] === 0x0d && bytes[at - 1] === 0x0a)
    let offset = 0
    if (starts) {
      while (offset < delimiter.length && bytes[at + offset] === delimiter[offset]) offset++
    }
    if (starts && offset === delimiter.length) {
      kept.set(bytes.subarray(from, at), length)
      length += at - from
      from = at + delimiter.length
      at = from
    } else {
      // The next place a delimiter can start: just after the next CRLF
      const lineFeed = bytes.indexOf(0x0a, at)
      if (lineFeed === -1) break
      at = lineFeed + 1
    }
  }
  kept.set(bytes.subarray(from), length)
  return kept.subarray(0, length + bytes.length - from)
}

/**
 * Whether a recorded body and a sent one are the same: byte for byte, or, where both are `multipart/form-data`
 * with a boundary, with each one's own boundary delimiters removed, since a browser picks a fresh boundary for each
 * submission.
 */
const sameBody = (
  recorded: Uint8Array,
  recordedType: string | undefined,
  sent: Uint8Array,
  sentType: string | undefined
) => {
  if (Bytes.Equivalence(recorded, sent)) return true
  const recordedBoundary = multipartBoundary(recordedType)
  const sentBoundary = multipartBoundary(sentType)
  if (recordedBoundary === undefined || sentBoundary === undefined) return false
  return Bytes.Equivalence(withoutDelimiters(recorded, recordedBoundary), withoutDelimiters(sent, sentBoundary))
}

/** An entry's recorded request content type: its header, or else its body's MIME type. */
const requestContentType = (entry: HarLog.Entry) =>
  entry.request.headers.find(({ name }) => name.toLowerCase() === "content-type")?.value ??
    entry.request.postData?.mimeType

/** A body as an entry holds it: its text, decoded where it says it is base64, or the file it names. */
const bodyOf = (
  body: { readonly text?: string | undefined; readonly _file?: string | undefined } | undefined,
  base64: boolean,
  files: ReadonlyMap<string, Uint8Array>
): Option.Option<Uint8Array> => {
  if (body === undefined) return Option.none()
  if (body._file !== undefined) return Option.fromUndefinedOr(files.get(body._file))
  if (body.text === undefined || body.text === "") return Option.none()
  if (!base64) return Option.some(new TextEncoder().encode(body.text))
  const decoded = Encoding.decode(body.text)
  return decoded._tag === "Success" ? Option.some(decoded.success) : Option.none()
}

/** An entry's response, as a route fulfills it. */
const responseOf = (entry: HarLog.Entry, files: ReadonlyMap<string, Uint8Array>) => {
  const { response } = entry
  const headers: Array<[string, string]> = []
  const setCookies: Array<string> = []
  let contentType: string | undefined
  for (const { name, value } of response.headers) {
    const lower = name.toLowerCase()
    if (describesEncoding.has(lower)) continue
    if (lower === "content-type") contentType = value
    else if (lower === "set-cookie") {
      if (!/^[^=;]*=REDACTED(;|$)/.test(value)) setCookies.push(value)
    } else headers.push([name, value])
  }
  const body = bodyOf(response.content, response.content.encoding === "base64", files)
  return HttpServerResponse.uint8Array(Option.getOrElse(body, () => new Uint8Array()), {
    status: response.status,
    ...(response.statusText === "" ? {} : { statusText: response.statusText }),
    headers,
    ...(contentType === undefined ? {} : { contentType }),
    ...(setCookies.length === 0 ? {} : { cookies: Cookies.fromSetCookie(setCookies) })
  })
}

/** A route handler that answers from the HAR at `path`, read now. */
export const fromHar = (
  path: string,
  options?: Options | undefined
): Effect.Effect<Route.Handler<never, never, "request">, Har.HarError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const id = Operation.idNow()
    const { entries, files } = yield* read(path).pipe(
      Effect.mapError((error) =>
        new Har.HarError({
          reason: error._tag === "InvalidInput" || error._tag === "ReadFailed"
            ? error
            : new Har.ReadFailed({ path, hint: error.message, cause: error }),
          diagnostics: Operation.diagnostics(id)
        })
      )
    )
    const notFound = RouteDecision.make(
      options?.notFound === "fallthrough" ? { _tag: "Fallthrough" } : { _tag: "Abort", reason: "failed" }
    )
    return (intercepted) =>
      Effect.gen(function*() {
        const { method, url } = intercepted.request
        // A WebSocket's handshake can't be fulfilled: its 101 fails the socket, so such an entry answers nothing
        const candidates = entries.filter((entry) =>
          entry.response.status !== 101 && entry.request.method === method && entry.request.url === url
        )
        let matching = candidates
        if (candidates.some((entry) => entry.request.postData !== undefined)) {
          const sent = yield* intercepted.requestBody.pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>()))
          if (Option.isSome(sent)) {
            const sentType = intercepted.request.headers["content-type"]?.split("\n")[0]
            matching = candidates.filter((entry) =>
              Option.match(bodyOf(entry.request.postData, entry.request.postData?._encoding === "base64", files), {
                onNone: () => true,
                onSome: (recorded) => sameBody(recorded, requestContentType(entry), sent.value, sentType)
              })
            )
          }
        }
        // The most request headers in common wins, and among those the latest
        let entry: HarLog.Entry | undefined
        let best = -1
        for (const candidate of matching) {
          const shared = sharedHeaders(candidate, intercepted.request.headers)
          if (shared >= best) {
            entry = candidate
            best = shared
          }
        }
        if (entry === undefined) return notFound
        // A request that failed without a response is replayed as a failure
        if (entry.response.status <= 0) return RouteDecision.make({ _tag: "Abort", reason: "failed" })
        return RouteDecision.make({ _tag: "Fulfill", response: responseOf(entry, files) })
      })
  })
