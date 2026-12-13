/** URLs under a browser's endpoint, and the requests to them. */
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as UrlParams from "effect/http/UrlParams"
import type * as Diagnostics from "../Diagnostics.ts"
import * as Redaction from "./redaction.ts"

/**
 * `path` under the endpoint `url`: appended to the endpoint's path, with a `/` between them if it lacks one, keeping
 * the endpoint's query. A browser behind a proxy or gateway may be served under a path prefix that needs its query,
 * which `new URL("/path", url)` would replace and drop.
 */
export const under = (url: URL, path: string): URL => {
  const joined = new URL(url.href)
  joined.pathname = `${url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`}${path}`
  joined.hash = ""
  return joined
}

/** Every query parameter's name: any of an endpoint's may carry its credential. */
const everyName = [/^/]

/** `fetch`, whose refusal of a URL with userinfo names the URL whole, with its errors' URLs redacted. */
const redactingFetch =
  (fetch: typeof globalThis.fetch, preset: Diagnostics.Preset): typeof globalThis.fetch => (input, init) =>
    fetch(input, init).catch((error: unknown) => {
      if (!(error instanceof Error)) throw error
      const message = Redaction.text(error.message, preset)
      if (message === error.message) throw error
      const shown = new Error(message, { cause: error.cause })
      shown.name = error.name
      if (error.stack !== undefined) shown.stack = Redaction.text(error.stack, preset)
      throw shown
    })

/**
 * Runs requests to an endpoint so that what the HTTP client itself shows of it, in its spans and its errors, follows
 * the preset: under `"strict"`, no query value and no userinfo. The URL requested is unchanged.
 */
export const requesting =
  (preset: Diagnostics.Preset) => <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    preset === "local" ? self : self.pipe(
      Effect.provideService(UrlParams.CurrentRedactedNames, everyName),
      Effect.updateService(FetchHttpClient.Fetch, (fetch) => redactingFetch(fetch, preset))
    )
