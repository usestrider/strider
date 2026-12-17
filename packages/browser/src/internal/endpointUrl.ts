/** URLs under a browser's endpoint, and the requests to them. */
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as UrlParams from "effect/http/UrlParams"
import * as Diagnostics from "../Diagnostics.ts"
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

/**
 * `fetch`, with what it fails with redacted whole: its error can name the URL, as its refusal of one with userinfo
 * does, or hold one that does beneath it, and the HTTP client's span ends with that error.
 */
const redactingFetch =
  (fetch: typeof globalThis.fetch, preset: Diagnostics.Preset): typeof globalThis.fetch => async (input, init) => {
    try {
      return await fetch(input, init)
    } catch (error) {
      throw Redaction.error(error, preset)
    }
  }

/**
 * Runs requests to an endpoint so that what the HTTP client itself shows of it, in its spans and its errors, follows
 * the preset: under `"strict"`, no query value and no userinfo. The URL requested is unchanged.
 */
export const requesting =
  (preset: Diagnostics.Preset) => <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    preset === "local" ? Diagnostics.withPreset(self, preset) : self.pipe(
      Effect.provideService(UrlParams.CurrentRedactedNames, everyName),
      Effect.updateService(FetchHttpClient.Fetch, (fetch) => redactingFetch(fetch, preset)),
      Diagnostics.withPreset(preset)
    )
