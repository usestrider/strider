/** URLs under a browser's endpoint. */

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
