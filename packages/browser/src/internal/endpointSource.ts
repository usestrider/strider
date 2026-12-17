/**
 * Where a browser's endpoint came from, when it may not be shown. A credential can be anywhere in an endpoint, its path
 * included, so a connection to one that came from a variable shows none of it, under any diagnostics preset. Each
 * message of connecting, up to the protocol's handshake, and of the connection's loss is built from the variable's name
 * and from facts that can't hold the endpoint: an error's code, a response's status, a command's method. The text of an
 * error the browser or another library wrote can quote the URL, so it's never used. Once connected, a command the
 * browser rejects shows the browser's description, as on any connection.
 */
import * as Context from "effect/Context"
import * as Predicate from "effect/Predicate"
import type * as Protocol from "../protocol/Protocol.ts"

/**
 * The environment variable the endpoint being connected to came from, or `undefined` when messages may show the
 * endpoint as the diagnostics preset does. A connection reads it once, as it connects.
 */
export const Variable: Context.Reference<string | undefined> = Context.Reference<string | undefined>(
  "@usestrider/browser/internal/endpointSource/Variable",
  { defaultValue: () => undefined }
)

/** What a message calls the endpoint that came from `variable`. */
export const named = (variable: string): string => `the endpoint in ${variable}`

/** The first code or response status in an error or what it holds beneath it; a read that throws ends the search. */
const factOf = (error: unknown, depth: number): string | undefined => {
  if (!Predicate.isObject(error) || depth === 0) return undefined
  const held = error as Readonly<Record<string, unknown>>
  if (typeof held.code === "string" && /^[A-Z][A-Z\d_]*$/.test(held.code)) return held.code
  if (Predicate.hasProperty(held.response, "status") && typeof held.response.status === "number") {
    return `status ${held.response.status}`
  }
  const beneath = [held.reason, held.cause, held.error, ...(Array.isArray(held.errors) ? held.errors : [])]
  for (const each of beneath) {
    const fact = factOf(each, depth - 1)
    if (fact !== undefined) return fact
  }
  return undefined
}

/** An error's code or its response's status, in parentheses after a space, or nothing when it has neither. */
export const detail = (error: unknown): string => {
  try {
    const fact = factOf(error, 8)
    return fact === undefined ? "" : ` (${fact})`
  } catch {
    return ""
  }
}

/** The WebDriver BiDi error codes a session's start can be refused with. Any other code is whatever the peer wrote. */
const bidiCodes: ReadonlySet<unknown> = new Set([
  "invalid argument",
  "invalid session id",
  "no such frame",
  "session not created",
  "unknown command",
  "unknown error",
  "unsupported operation"
])

/**
 * Why a command of the handshake failed, for an endpoint that came from `variable`: the command's method, and what
 * Strider knows of the failure, without the browser's description or the value that didn't decode.
 */
export const handshakeFailure = (variable: string, error: Protocol.ProtocolError): string => {
  const reason = error.reason
  const endpoint = named(variable)
  switch (reason._tag) {
    case "Rejected": {
      const code = typeof reason.code === "number" || bidiCodes.has(reason.code) ? ` (${reason.code})` : ""
      return `${endpoint} rejected ${reason.method}: ${reason.reason}${code}`
    }
    case "Unsupported":
      return `${endpoint} doesn't support ${reason.method}`
    case "Decode":
      return `${endpoint} answered ${reason.method} with what doesn't decode`
    case "Encode":
      return `the parameters of ${reason.method} to ${endpoint} didn't encode`
    // The connection's loss is described without the endpoint where it's made
    case "SessionEnded":
    case "NoReply":
    case "EventOverflow":
      return `${endpoint}: ${error.message}`
  }
}
