/**
 * The request headers the browser owns: the Fetch standard's forbidden request headers, which a page's script can't
 * set. A route's change can't set or remove one either; the request keeps the browser's value. `Content-Length` is
 * among them, and the browser sets it from the body sent. `Cookie` is the cookie store's: a continued request leaves
 * it out, so the browser sends the store's cookies as they are when the request goes, not as they were when it paused.
 */

const names = new Set([
  "accept-charset",
  "accept-encoding",
  "access-control-request-headers",
  "access-control-request-method",
  "connection",
  "content-length",
  "cookie",
  "cookie2",
  "date",
  "dnt",
  "expect",
  "host",
  "keep-alive",
  "origin",
  "referer",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "via"
])

const methodOverrides = new Set(["x-http-method", "x-http-method-override", "x-method-override"])

const forbiddenMethods = new Set(["connect", "trace", "track"])

/** Whether the browser owns a request header, by its name and, for a method override, its value. */
export const owned = (name: string, value: string): boolean => {
  const lower = name.toLowerCase()
  if (names.has(lower) || lower.startsWith("proxy-") || lower.startsWith("sec-")) return true
  // A method override is the browser's when it names a method a page can't send
  return methodOverrides.has(lower) &&
    value.split(",").some((method) => forbiddenMethods.has(method.trim().toLowerCase()))
}
