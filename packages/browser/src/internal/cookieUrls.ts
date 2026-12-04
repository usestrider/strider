/**
 * Which URLs a cookie is sent to, as the browsers decide it by the URL alone: by domain, path and `Secure`.
 */

/** Whether a host is in a cookie's domain: the domain itself, or under it for a domain cookie. */
const domainMatches = (host: string, domain: string) =>
  domain.startsWith(".") ? host === domain.slice(1) || host.endsWith(domain) : host === domain

/** RFC 6265's path-match. */
const pathMatches = (requestPath: string, cookiePath: string) =>
  requestPath === cookiePath ||
  (requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/"))

/**
 * Whether a URL is a secure context's, to which browsers send `Secure` cookies: an `https:` or `wss:` URL, or any URL
 * to a local host, which is `localhost`, a host under `localhost`, either written with a final dot, 127.0.0.0/8 or
 * `[::1]`.
 */
const secure = (url: URL) => {
  if (url.protocol === "https:" || url.protocol === "wss:") return true
  const host = url.hostname.endsWith(".") ? url.hostname.slice(0, -1) : url.hostname
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)
}

/** Whether a request to `url` may send the cookie, by its domain, path and `Secure`. */
export const matches = (
  url: URL,
  cookie: { readonly domain: string; readonly path: string; readonly secure: boolean }
): boolean =>
  domainMatches(url.hostname, cookie.domain) && pathMatches(url.pathname === "" ? "/" : url.pathname, cookie.path) &&
  (!cookie.secure || secure(url))
