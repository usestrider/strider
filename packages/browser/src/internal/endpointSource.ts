/**
 * Where a browser's endpoint came from, when it may not be shown. A credential can be anywhere in an endpoint, its path
 * included, so a connection to one that came from a variable shows none of it, under any diagnostics preset. Each
 * message of the connection is built from the variable's name and from facts that can't hold the endpoint: an error's
 * code and a response's status, never the text of an error another library made, which can quote the URL.
 */
import * as Context from "effect/Context"
import * as Predicate from "effect/Predicate"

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
