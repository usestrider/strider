/**
 * What Strider reads and writes of a WebM file Firefox recorded: whether it holds a frame, and its duration, which
 * Firefox leaves at zero.
 *
 * A frame is found through the file's elements: the EBML header, then the Segment, then a Cluster, then a
 * SimpleBlock, or a Block in a BlockGroup, with a frame's bytes after its track number, timecode and flags. Firefox
 * writes the Segment and each Cluster with an unknown size, as a live stream does, so an unknown size is read as
 * running until a sibling begins or the bytes end.
 */
import * as ByteSize from "effect/ByteSize"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"

const ebmlHeader = 0x1a45dfa3
const segment = 0x18538067
const info = 0x1549a966
const timecodeScale = 0x2ad7b1
const duration = 0x4489
const cluster = 0x1f43b675
const simpleBlock = 0xa3
const blockGroup = 0xa0
const block = 0xa1
const blockDuration = 0x9b
const timecode = 0xe7

/** The Segment's own children, any of which ends a Cluster of unknown size. */
const segmentChildren = new Set([
  0x114d9b74, // SeekHead
  info,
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

/** The elements whose children the duration is read from: entered, where any other is passed over by its size. */
const entered = new Set([segment, info, cluster, blockGroup])

/** The longest element header: a 4-byte ID and an 8-byte size. A block's own header is no longer. */
const headerLength = 12

/** How much of the file is read at a time. */
const windowLength = 64 * 1024

const unsigned = (bytes: Uint8Array): number => bytes.reduce((value, byte) => value * 256 + byte, 0)

/**
 * Writes the duration of the WebM file at `path` over a Duration element of zero, at that element's own width, so no
 * other byte changes. The duration is the end of the last frame: its time, plus its BlockDuration, or else the interval
 * from the frame before it, or else, for a file with one frame, `frameNanos`. A file that ends partway through an
 * element counts up to the last complete frame.
 *
 * The file is left as it is when its Duration already has a value, when it has none 4 or 8 bytes wide, or when an
 * element can't be read. It is written once, after the whole walk, and a write that fails has the element's former
 * bytes put back.
 *
 * The walk reads the file a window at a time and skips the frames' own bytes, so its memory doesn't grow with the
 * recording.
 */
export const writeDuration = Effect.fnUntraced(function*(
  fs: FileSystem.FileSystem,
  path: string,
  frameNanos: number
) {
  const file = yield* fs.open(path, { flag: "r+" })
  const fileSize = Number(ByteSize.toBigInt((yield* file.stat).size))

  let window = new Uint8Array(0)
  let windowAt = 0
  /** The file's bytes from `at`, `length` of them or as many as it has. */
  const read = Effect.fnUntraced(function*(at: number, length: number) {
    const wanted = Math.min(length, fileSize - at)
    if (at < windowAt || at + wanted > windowAt + window.length) {
      window = new Uint8Array(0)
      windowAt = at
      while (window.length < wanted) {
        const more = yield* file.readAlloc(windowLength, { position: BigInt(at + window.length) })
        if (Option.isNone(more)) break
        const joined = new Uint8Array(window.length + more.value.length)
        joined.set(window)
        joined.set(more.value, window.length)
        window = joined
      }
    }
    return window.subarray(at - windowAt, at - windowAt + wanted)
  })

  let scale = 1_000_000
  let target: { readonly at: number; readonly width: 4 | 8 } | undefined
  let clusterTime = 0
  /** The BlockGroup being read: where it ends, and its Block's time and BlockDuration, which come in either order. */
  let group: { readonly end: number; time?: number; length?: number } | undefined
  let last: { readonly time: number; readonly length: number | undefined } | undefined

  let at = 0
  while (at < fileSize) {
    const found = element(yield* read(at, headerLength), 0)
    if (found === "more") break
    if (found === "none") return
    const data = at + found.data
    if (group !== undefined && at >= group.end) group = undefined
    if (entered.has(found.id)) {
      if (found.id === blockGroup) {
        // Only the Segment and a Cluster can have an unknown size
        if (found.size === undefined) return
        group = { end: data + found.size }
      }
      at = data
      continue
    }
    if (found.size === undefined) return
    const { id, size } = found
    if (data + size > fileSize) break
    if (id === duration) {
      if (size === 4 || size === 8) {
        const bytes = yield* read(data, size)
        const view = new DataView(bytes.buffer, bytes.byteOffset, size)
        if ((size === 4 ? view.getFloat32(0) : view.getFloat64(0)) !== 0) return
        target = { at: data, width: size }
      } else {
        target = undefined
      }
    } else if (id === timecodeScale || id === timecode || id === blockDuration) {
      if (size > 8) return
      const value = unsigned(yield* read(data, size))
      if (id === timecodeScale) scale = value
      else if (id === timecode) clusterTime = value
      else if (value > 0 && group !== undefined) group.length = value
    } else if (id === simpleBlock || id === block) {
      const header = yield* read(data, Math.min(size, headerLength))
      if (blockHoldsFrame(header, 0, size) !== "none") {
        const track = vintLength(header[0]!, 8)
        const blockTime = clusterTime + new DataView(header.buffer, header.byteOffset + track, 2).getInt16(0)
        if (last === undefined) last = { time: blockTime, length: undefined }
        else if (blockTime > last.time) last = { time: blockTime, length: blockTime - last.time }
        if (id === block && group !== undefined) group.time = blockTime
      }
    }
    // A BlockDuration replaces the interval once both it and its own Block are read, if that is the last frame
    if (group?.length !== undefined && group.time !== undefined && group.time === last?.time) {
      last = { time: group.time, length: group.length }
    }
    at = data + size
  }

  if (target === undefined || last === undefined) return
  const value = last.time + (last.length ?? frameNanos / scale)
  if (!(value > 0 && Number.isFinite(value))) return
  const former = (yield* read(target.at, target.width)).slice()
  const written = new Uint8Array(target.width)
  const view = new DataView(written.buffer)
  if (target.width === 4) view.setFloat32(0, value)
  else view.setFloat64(0, value)
  const position = BigInt(target.at)
  const write = (bytes: Uint8Array) => Effect.andThen(file.seek(position, "start"), file.writeAll(bytes))
  yield* write(written).pipe(Effect.onError(() => Effect.ignore(write(former))))
}, Effect.scoped)
