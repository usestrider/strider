/**
 * HAR 1.2 as a schema: what a recording writes and what replay reads, so the two can't drift apart.
 *
 * - **HAR 1.2's fields**, required where the format requires them, in the order the format lists them, which is the
 *   order an export writes them in. A field neither side uses, such as `comment`, isn't declared: decoding drops it.
 * - **Extensions** start with `_`, as the format asks, and are optional, so a HAR another tool wrote still decodes.
 *   Playwright's, which its trace viewer reads: `_monotonicTime`, `_resourceType`, `_frameref`, `_transferSize`,
 *   `_failureText`, `_file` and `_webSocketMessages`. Ours: `_servedBy`, `_incomplete`, `_observedBy` (`"script"` where a page script reported the frames), and a request body's
 *   `_encoding`, as HAR's `postData` has no `encoding` of its own for a body that isn't text.
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"

/** A header or a query parameter. */
export const NameValue = Schema.Struct({ name: Schema.String, value: Schema.String })

/** A cookie a request sent or a response set. `sameSite` is an extension browsers' HARs share. */
export const Cookie = Schema.Struct({
  name: Schema.String,
  value: Schema.String,
  path: Schema.optionalKey(Schema.String),
  domain: Schema.optionalKey(Schema.String),
  expires: Schema.optionalKey(Schema.String),
  httpOnly: Schema.optionalKey(Schema.Boolean),
  secure: Schema.optionalKey(Schema.Boolean),
  sameSite: Schema.optionalKey(Schema.String)
})

/** One parameter of a form a request posted. */
export const Param = Schema.Struct({
  name: Schema.String,
  value: Schema.optionalKey(Schema.String),
  fileName: Schema.optionalKey(Schema.String),
  contentType: Schema.optionalKey(Schema.String)
})

/** A request's body: its text, or its bytes as base64 (`_encoding`), or a file beside the HAR (`_file`). */
export const PostData = Schema.Struct({
  mimeType: Schema.String,
  // HAR 1.2 has `text` and `params` exclude each other, so another tool's form may have `params` alone
  text: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Array(Param)),
  _encoding: Schema.optionalKey(Schema.String),
  _file: Schema.optionalKey(Schema.String)
})

/** A response's body: its text, base64 where `encoding` says so, or a file beside the HAR (`_file`). */
export const Content = Schema.Struct({
  size: Schema.Number,
  mimeType: Schema.String,
  compression: Schema.optionalKey(Schema.Number),
  text: Schema.optionalKey(Schema.String),
  encoding: Schema.optionalKey(Schema.String),
  _file: Schema.optionalKey(Schema.String)
})

export const Request = Schema.Struct({
  method: Schema.String,
  url: Schema.String,
  httpVersion: Schema.String,
  cookies: Schema.Array(Cookie),
  headers: Schema.Array(NameValue),
  queryString: Schema.Array(NameValue),
  postData: Schema.optionalKey(PostData),
  headersSize: Schema.Number,
  bodySize: Schema.Number
})

export const Response = Schema.Struct({
  status: Schema.Number,
  statusText: Schema.String,
  httpVersion: Schema.String,
  cookies: Schema.Array(Cookie),
  headers: Schema.Array(NameValue),
  content: Content,
  redirectURL: Schema.String,
  headersSize: Schema.Number,
  bodySize: Schema.Number,
  _transferSize: Schema.optionalKey(Schema.Number),
  _failureText: Schema.optionalKey(Schema.String)
})

/** The phases of a request, in milliseconds; -1 for one that doesn't apply or wasn't measured. */
export const Timings = Schema.Struct({
  blocked: Schema.optionalKey(Schema.Number),
  dns: Schema.optionalKey(Schema.Number),
  connect: Schema.optionalKey(Schema.Number),
  ssl: Schema.optionalKey(Schema.Number),
  send: Schema.Number,
  wait: Schema.Number,
  receive: Schema.Number
})

/** One frame of a WebSocket, on its handshake's entry: `opcode` 1 for text, 2 for binary, as base64. */
export const WebSocketMessage = Schema.Struct({
  type: Schema.Literals(["send", "receive"]),
  time: Schema.Number,
  opcode: Schema.Number,
  data: Schema.String
})

/** The TLS details of an HTTPS response, with those the browser didn't report left out. */
export const SecurityDetails = Schema.Struct({
  protocol: Schema.optionalKey(Schema.String),
  subjectName: Schema.optionalKey(Schema.String),
  issuer: Schema.optionalKey(Schema.String),
  validFrom: Schema.optionalKey(Schema.Number),
  validTo: Schema.optionalKey(Schema.Number)
})

export const Entry = Schema.Struct({
  pageref: Schema.optionalKey(Schema.String),
  startedDateTime: Schema.String,
  time: Schema.Number,
  request: Request,
  response: Response,
  // Its fields are optional, and an export writes none
  cache: Schema.Struct({}),
  timings: Timings,
  serverIPAddress: Schema.optionalKey(Schema.String),
  _serverPort: Schema.optionalKey(Schema.Number),
  _securityDetails: Schema.optionalKey(SecurityDetails),
  _monotonicTime: Schema.optionalKey(Schema.Number),
  _resourceType: Schema.optionalKey(Schema.String),
  _frameref: Schema.optionalKey(Schema.String),
  _servedBy: Schema.optionalKey(Schema.String),
  _incomplete: Schema.optionalKey(Schema.Boolean),
  _webSocketMessages: Schema.optionalKey(Schema.Array(WebSocketMessage)),
  _observedBy: Schema.optionalKey(Schema.Literal("script"))
})

export type Entry = typeof Entry.Type

export const Page = Schema.Struct({
  startedDateTime: Schema.String,
  id: Schema.String,
  title: Schema.String,
  pageTimings: Schema.Struct({
    onContentLoad: Schema.optionalKey(Schema.Number),
    onLoad: Schema.optionalKey(Schema.Number)
  })
})

const Software = Schema.Struct({ name: Schema.String, version: Schema.String })

/** A HAR file's top level. */
export const Log = Schema.Struct({
  log: Schema.Struct({
    version: Schema.String,
    creator: Software,
    browser: Schema.optionalKey(Software),
    pages: Schema.optionalKey(Schema.Array(Page)),
    entries: Schema.Array(Entry)
  })
})

export type Log = typeof Log.Type

/** A HAR file's text, indented by two spaces as an export writes it. */
export const LogJson = Schema.fromJsonString(Log, { space: 2 })

/** An entry, or another part of a HAR, that couldn't be written as JSON, such as one longer than the longest string. */
export class Unserializable extends Data.TaggedError("Unserializable")<{ readonly message: string }> {}

/**
 * A HAR file's text, indented by two spaces as an export writes it, in pieces whose concatenation is the file: the
 * header, each entry, and the closing brackets. The log is encoded by its schema at once, so a log that doesn't fit
 * it fails before anything is written. A HAR with bodies embedded can be longer than the longest string the
 * JavaScript engine allows, so it is never one string; only an entry is. Each piece is serialized as it is pulled,
 * so a writer holds one at a time.
 */
export const text = (log: Log): Effect.Effect<Stream.Stream<string, Unserializable>, Schema.SchemaError> =>
  Effect.map(Schema.encodeEffect(Log)(log), (encoded) =>
    Stream.fromIterable(pieces(encoded), { chunkSize: 1 }).pipe(
      Stream.mapEffect((piece) =>
        Effect.try({
          try: piece,
          catch: (cause) => new Unserializable({ message: cause instanceof Error ? cause.message : String(cause) })
        })
      )
    ))

// JSON.stringify(value, null, 2) nested `depth` levels down; a JSON text has no raw line break in a string
const nested = (value: unknown, depth: number) => (): string =>
  JSON.stringify(value, null, 2).replaceAll("\n", `\n${"  ".repeat(depth)}`)

const literal = (text: string) => (): string => text

// What JSON.stringify(encoded, null, 2) writes, with `entries` written one at a time, each piece serialized when called
function* pieces(encoded: typeof Log.Encoded): Generator<() => string> {
  const fields = Object.entries(encoded.log).filter(([, value]) => value !== undefined)
  yield literal("{\n  \"log\": {")
  for (const [index, [key, value]] of fields.entries()) {
    yield literal(`${index === 0 ? "" : ","}\n    ${JSON.stringify(key)}: `)
    if (key === "entries" && Array.isArray(value) && value.length > 0) {
      yield literal("[")
      for (const [at, entry] of value.entries()) {
        const json = nested(entry, 3)
        yield () => `${at === 0 ? "" : ","}\n      ${json()}`
      }
      yield literal("\n    ]")
    } else {
      yield nested(value, 2)
    }
  }
  yield literal(fields.length === 0 ? "}\n}" : "\n  }\n}")
}
