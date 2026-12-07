/**
 * Whether a WebM file holds a frame, read from its elements: the EBML header, then the Segment, then a Cluster, then
 * a SimpleBlock, or a Block in a BlockGroup, with a frame's bytes after its track number, timecode and flags. Firefox
 * writes the Segment and each Cluster with an unknown size, as a live stream does, so an unknown size is read as
 * running until a sibling begins or the bytes end.
 */

const ebmlHeader = 0x1a45dfa3
const segment = 0x18538067
const cluster = 0x1f43b675
const simpleBlock = 0xa3
const blockGroup = 0xa0
const block = 0xa1

/** The Segment's own children, any of which ends a Cluster of unknown size. */
const segmentChildren = new Set([
  0x114d9b74, // SeekHead
  0x1549a966, // Info
  0x1654ae6b, // Tracks
  cluster,
  0x1c53bb6b, // Cues
  0x1941a469, // Attachments
  0x1043a770, // Chapters
  0x1254c367 // Tags
])

/** A frame was found, the bytes show there is none, or they end before either is known. */
export type Found = "frame" | "none" | "more"

interface Element {
  readonly id: number
  /** Where its data starts. */
  readonly data: number
  /** Its data's size, or undefined when unknown. */
  readonly size: number | undefined
}

/** A variable-length integer's length, from its first byte's leading zeros, or 0 when it has none in `max`. */
const vintLength = (first: number, max: number): number => {
  for (let length = 1; length <= max; length++) {
    if (first & (0x80 >> (length - 1))) return length
  }
  return 0
}

/** The element at `at`: "more" if the bytes end within its header, "none" if it isn't one. */
const element = (bytes: Uint8Array, at: number): Element | "more" | "none" => {
  if (at >= bytes.length) return "more"
  const idLength = vintLength(bytes[at]!, 4)
  if (idLength === 0) return "none"
  if (at + idLength >= bytes.length) return "more"
  let id = 0
  for (let i = 0; i < idLength; i++) id = id * 256 + bytes[at + i]!
  const sizeAt = at + idLength
  const sizeLength = vintLength(bytes[sizeAt]!, 8)
  if (sizeLength === 0) return "none"
  if (sizeAt + sizeLength > bytes.length) return "more"
  let size = bytes[sizeAt]! & (0xff >> sizeLength)
  let unknown = size === 0xff >> sizeLength
  for (let i = 1; i < sizeLength; i++) {
    const byte = bytes[sizeAt + i]!
    size = size * 256 + byte
    unknown &&= byte === 0xff
  }
  return { id, data: sizeAt + sizeLength, size: unknown ? undefined : size }
}

/** Whether a SimpleBlock's or Block's data, of `size` bytes at `at`, carries a frame after its header. */
const blockHoldsFrame = (bytes: Uint8Array, at: number, size: number): Found => {
  if (at >= bytes.length) return "more"
  const track = vintLength(bytes[at]!, 8)
  if (track === 0) return "none"
  // The track number, a 16-bit timecode, and the flags byte come before the frame
  return size > track + 3 ? (at + size <= bytes.length ? "frame" : "more") : "none"
}

/** Whether a BlockGroup's children, from `at` to `end`, hold a Block with a frame. */
const inBlockGroup = (bytes: Uint8Array, at: number, end: number): Found => {
  while (at < end) {
    const child = element(bytes, at)
    if (typeof child === "string") return child
    if (child.size === undefined) return "none"
    if (child.id === block) {
      const found = blockHoldsFrame(bytes, child.data, child.size)
      if (found !== "none") return found
    }
    at = child.data + child.size
  }
  return "none"
}

/**
 * Whether a Cluster's children, from `at` to `end` (Infinity for an unknown size), hold a frame, and where the
 * Cluster ends when they don't.
 */
const inCluster = (bytes: Uint8Array, at: number, end: number): Found | number => {
  while (at < end) {
    const child = element(bytes, at)
    if (child === "more") return "more"
    if (child === "none") return "none"
    if (end === Infinity && segmentChildren.has(child.id)) return at
    if (child.size === undefined) return "none"
    if (child.id === simpleBlock) {
      const found = blockHoldsFrame(bytes, child.data, child.size)
      if (found !== "none") return found
    } else if (child.id === blockGroup) {
      const found = inBlockGroup(bytes, child.data, child.data + child.size)
      if (found !== "none") return found
    }
    at = child.data + child.size
  }
  return at
}

/** Whether `bytes`, the start of a WebM file, hold a frame, or end before that is known. */
export const holdsFrame = (bytes: Uint8Array): Found => {
  const header = element(bytes, 0)
  if (typeof header === "string") return header
  if (header.id !== ebmlHeader || header.size === undefined) return "none"
  const body = element(bytes, header.data + header.size)
  if (typeof body === "string") return body
  if (body.id !== segment) return "none"
  const end = body.size === undefined ? Infinity : body.data + body.size
  let at = body.data
  while (at < end) {
    const child = element(bytes, at)
    if (typeof child === "string") return child
    if (child.id === cluster) {
      const found = inCluster(bytes, child.data, child.size === undefined ? Infinity : child.data + child.size)
      if (typeof found === "string") return found
      at = found
    } else {
      if (child.size === undefined) return "none"
      at = child.data + child.size
    }
  }
  return "none"
}
