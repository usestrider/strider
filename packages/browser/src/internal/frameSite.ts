/** The site a frame's document is in, which decides the process a browser with site isolation runs it in. */
import { isPublicSuffix } from "./cookiePublicSuffix.ts"

interface Frame {
  readonly parent?: Frame | undefined
  readonly document?: { readonly url: string } | undefined
}

/**
 * The scheme and registrable domain of a frame's document. A document with no URL of its own, an `about:` or `data:`
 * one, takes its parent's. `undefined` where no document up to the top has one.
 */
export const siteOfFrame = (frame: Frame): string | undefined => {
  const url = frame.document?.url
  const parsed = url === undefined || url.startsWith("about:") || url.startsWith("data:") ? null : URL.parse(url)
  if (parsed === null) return frame.parent === undefined ? undefined : siteOfFrame(frame.parent)
  const origin = URL.parse(parsed.origin)
  if (origin === null) return parsed.protocol
  const host = origin.hostname
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return `${origin.protocol}//${host}`
  const labels = host.split(".")
  let from = labels.length - 1
  while (from > 0 && isPublicSuffix(labels.slice(from).join("."))) from--
  return `${origin.protocol}//${labels.slice(from).join(".")}`
}
