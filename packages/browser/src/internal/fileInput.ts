/** Shared preparation of caller-local files, in-memory files and browser-host paths. */
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as Fiber from "effect/Fiber"
import * as Mime from "effect/http/Mime"
import * as Option from "effect/Option"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as FileInput from "../FileInput.ts"
import * as Locator from "../Locator.ts"
import type * as MonotonicInstant from "../MonotonicInstant.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Evaluation from "./evaluation.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import { isAbsolute } from "./paths.ts"
import * as Runtime from "./runtime.ts"

/** A file made in the page: its name, MIME type and bytes. */
export interface Made {
  readonly _tag: "Bytes"
  readonly name: string
  readonly mimeType: string
  readonly data: Uint8Array
  readonly lastModified?: number | undefined
}

/** Where a file's bytes come from. */
export type Source =
  | { readonly _tag: "Local"; readonly path: string }
  | { readonly _tag: "Remote"; readonly path: string }
  | Made

const chunkSize = 64 * 1024

const TypeId = "~@usestrider/browser/FileInput"
const SourceKey = "~@usestrider/browser/FileInput/source"

export const make = (source: Source): FileInput.FileInput =>
  ({ [TypeId]: TypeId, [SourceKey]: source }) as unknown as FileInput.FileInput

export const source = (input: FileInput.FileInput): Source => (input as unknown as Record<string, Source>)[SourceKey]!

/** Local descriptors keep the file unopened until the scoped transfer. */
export interface LocalMade {
  readonly _tag: "Local"
  readonly path: string
  readonly name: string
  readonly mimeType: string
}
export type TransferFile = Made | LocalMade

/** Refuses a folder, before anything is sent, where the browser takes files only (`upload.folders`). */
export const refuseFolders = Effect.fnUntraced(function*(runtime: Runtime.Runtime, selected: ReadonlyArray<Kind>) {
  if (!selected.includes("Folder")) return
  const capabilities = yield* SubscriptionRef.get(runtime.model.adapter.capabilities)
  const entry = capabilities.entries.find((each) => each.name === "upload.folders")
  if (entry === undefined || entry.status !== "unsupported") return
  return yield* Effect.fail(
    new Reason.Unsupported({
      capability: "upload.folders",
      backend: runtime.backend,
      hint: entry.limitations.join("; ") || `${runtime.backend} takes files only`
    })
  )
})

/**
 * Refuses a launched browser's local path with no file, through the captured `FileSystem`, before the browser is
 * asked: browsers differ on one, Chromium and stock WebKit putting it on the input and Firefox refusing it. Without
 * a `FileSystem` the browser decides.
 */
const refuseMissing = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  sources: ReadonlyArray<Source>,
  files: ReadonlyArray<string>
) {
  if (Option.isNone(runtime.fileSystem)) return
  for (let index = 0; index < files.length; index++) {
    if (sources[index]!._tag !== "Local") continue
    const path = files[index]!
    const exists = yield* runtime.fileSystem.value.exists(path).pipe(Effect.orElseSucceed(() => false))
    if (!exists) {
      return yield* Effect.fail(new Locator.FileUnreadable({ path, hint: "No file is at that path on this machine" }))
    }
  }
})

/** Resolves a `Local` path the same way native and transferred uploads do. */
const resolveLocal = (runtime: Runtime.Runtime, given: string): Option.Option<string> =>
  runtime.model.adapter.ownership === "launched" && isAbsolute(given)
    ? Option.some(given)
    : Option.map(runtime.path, (path) => path.resolve(given))

/**
 * Select native paths for launched browsers and caller-side transfer for attached browsers, with each file's
 * kind. A folder is refused where the browser takes files only, and from a transferred selection, which holds files.
 */
export const prepare = Effect.fnUntraced(
  function*(runtime: Runtime.Runtime, files: ReadonlyArray<FileInput.FileInput>) {
    const sources = files.map(source)
    const native = (from: Source): from is Extract<Source, { readonly _tag: "Local" | "Remote" }> =>
      from._tag === "Remote" || (from._tag === "Local" && runtime.model.adapter.ownership === "launched")
    const paths = sources.filter(native)
    if (paths.length > 0 && paths.length !== sources.length) {
      return yield* Effect.fail(
        new Reason.InvalidInput({
          input: "files",
          expected: "native paths alone, or transferred files alone",
          hint:
            "Launched Local and Remote are paths; attached Local and Bytes are transferred. These groups cannot be mixed."
        })
      )
    }
    const resolve = (given: string) =>
      Option.match(resolveLocal(runtime, given), {
        onNone: () =>
          Effect.fail(
            new Reason.InvalidInput({
              input: "FileInput.local",
              expected: "an absolute path, or Effect's Path to resolve a relative one",
              hint: "The browser layer was built without Path"
            })
          ),
        onSome: Effect.succeed
      })
    if (paths.length > 0) {
      const files = yield* Effect.forEach(
        paths,
        (from) => from._tag === "Remote" ? Effect.succeed(from.path) : resolve(from.path)
      )
      const selected = yield* kinds(runtime, paths)
      yield* refuseFolders(runtime, selected)
      yield* refuseMissing(runtime, paths, files)
      return { _tag: "Paths", files, kinds: selected } as const
    }
    const selected = yield* kinds(runtime, sources)
    if (selected.includes("Folder")) {
      return yield* Effect.fail(
        new Reason.InvalidInput({
          input: "files",
          expected: "files, for a selection sent from this machine",
          hint: "A folder is set only by path, in a browser Strider launched"
        })
      )
    }
    const made = yield* Effect.forEach(
      sources,
      (from) => transferred(runtime, from as Exclude<Source, { _tag: "Remote" }>)
    )
    return { _tag: "Made", files: made, kinds: selected } as const
  }
)

/** A file the library sends the page: bytes as given, or a local file it reads with the captured services. */
export const transferred = (
  runtime: Runtime.Runtime,
  from: Exclude<Source, { readonly _tag: "Remote" }>
): Effect.Effect<TransferFile, Reason.InvalidInput> => {
  if (from._tag === "Bytes") return Effect.succeed(from)
  if (Option.isNone(runtime.fileSystem) || Option.isNone(runtime.path)) {
    return Effect.fail(
      new Reason.InvalidInput({
        input: "FileInput.local",
        expected: "Effect's FileSystem and Path services when building the browser layer",
        hint: "Local files the page is sent are read on the caller"
      })
    )
  }
  const path = runtime.path.value.resolve(from.path)
  const name = runtime.path.value.basename(path)
  return Effect.succeed({
    _tag: "Local",
    path,
    name,
    mimeType: Option.getOrElse(Mime.getType(name), () => "application/octet-stream")
  })
}

interface Collector {
  files: Array<File>
  parts: Array<Blob>
}
function beginUpload(element: HTMLInputElement, count: number): Collector | false {
  if (element.type !== "file" || (count > 0 && element.webkitdirectory) || (count > 1 && !element.multiple)) {
    return false
  }
  return { files: [], parts: [] }
}
function appendChunk(collector: Collector, encoded: string) {
  const binary = atob(encoded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  collector.parts.push(new Blob([bytes]))
}
function finishFile(collector: Collector, name: string, mimeType: string, lastModified?: number) {
  collector.files.push(
    new File(collector.parts, name, {
      type: mimeType,
      ...(lastModified === undefined ? {} : { lastModified })
    })
  )
  collector.parts.length = 0
}
function commitUpload(collector: Collector, element: HTMLInputElement) {
  const count = collector.files.length
  if (element.type !== "file" || (count > 0 && element.webkitdirectory) || (count > 1 && !element.multiple)) {
    return false
  }
  const transfer = new DataTransfer()
  for (const file of collector.files) transfer.items.add(file)
  element.files = transfer.files
  element.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
  element.dispatchEvent(new Event("change", { bubbles: true }))
  collector.files.length = 0
  return true
}
/** The whole upload in one call, for files that fit a single chunk: no collector, no handle to release. */
function uploadAll(
  element: HTMLInputElement,
  files: ReadonlyArray<readonly [string, string, number | undefined, string]>
) {
  const count = files.length
  if (element.type !== "file" || (count > 0 && element.webkitdirectory) || (count > 1 && !element.multiple)) {
    return false
  }
  const transfer = new DataTransfer()
  for (const [name, mimeType, lastModified, encoded] of files) {
    const binary = atob(encoded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    transfer.items.add(
      new File([bytes], name, { type: mimeType, ...(lastModified === undefined ? {} : { lastModified }) })
    )
  }
  element.files = transfer.files
  element.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
  element.dispatchEvent(new Event("change", { bubbles: true }))
  return true
}
function discardUpload(collector: Collector) {
  collector.parts.length = 0
  collector.files.length = 0
}

/**
 * Releases a page-side collector handle and clears its buffered parts. When scoped to a frame under an input permit,
 * runs detached in the model scope and stops waiting as soon as the frame has a pending cross-document navigation
 * while still waiting synchronously when not navigating.
 */
const releaseCollector = (
  runtime: Runtime.Runtime,
  call: (
    fn: Function,
    args: ReadonlyArray<Adapter.LocalValue>,
    result?: "value" | "handle",
    at?: MonotonicInstant.MonotonicInstant
  ) => Effect.Effect<Adapter.RemoteValue, Evaluation.Failure>,
  handle: Adapter.HandleId,
  page: Option.Option<Model.PageEntry>,
  frame: Target.NavigableId | undefined
): Effect.Effect<void> => {
  const release = Operation.detached(Effect.gen(function*() {
    const at = yield* BrowserClock.after(1000)
    yield* call(discardUpload, [{ _tag: "Handle", handle }], "value", at).pipe(Effect.ignore)
    yield* runtime.model.adapter.releaseHandles([handle]).pipe(BrowserClock.until(at), Effect.ignore)
  })).pipe(Effect.ignore)
  if (frame === undefined || Option.isNone(page)) return release
  const entry = page.value
  return Effect.gen(function*() {
    const fiber = yield* Effect.forkIn(release, runtime.model.scope, { startImmediately: true })
    if (Runtime.pendingNavigation(entry.state.getUnsafe(), entry.id, frame) !== undefined) return
    yield* Effect.raceFirst(
      Effect.asVoid(Fiber.join(fiber)),
      Effect.asVoid(Runtime.navigationPending(entry, frame))
    )
  })
}

/** What a selected file is, as far as the caller can tell: a `Remote` path is the browser's to read. */
export type Kind = "Folder" | "File" | "Unknown"

/**
 * Each source's kind: a `Local` path resolved and read through the captured `FileSystem` (unknown without the
 * services needed to resolve and read it, or where it can't be read), made bytes a file, and a `Remote` path
 * unknown.
 */
export const kinds = (
  runtime: Runtime.Runtime,
  sources: ReadonlyArray<Source>
): Effect.Effect<ReadonlyArray<Kind>> =>
  Effect.forEach(sources, (from): Effect.Effect<Kind> => {
    if (from._tag === "Bytes") return Effect.succeed("File")
    if (from._tag === "Remote" || Option.isNone(runtime.fileSystem)) return Effect.succeed("Unknown")
    const resolved = resolveLocal(runtime, from.path)
    if (Option.isNone(resolved)) return Effect.succeed("Unknown")
    return runtime.fileSystem.value.stat(resolved.value).pipe(
      Effect.map((info): Kind => info.type === "Directory" ? "Folder" : "File"),
      Effect.orElseSucceed((): Kind => "Unknown")
    )
  })

/**
 * What an input takes that a selection of these kinds isn't, or `undefined` where it fits: an input with
 * `webkitdirectory` takes one folder, and one without takes files, several only with `multiple`.
 */
const misfit = (input: { readonly multiple: boolean; readonly directory: boolean }, selected: ReadonlyArray<Kind>) => {
  if (input.directory) {
    if (selected.includes("File")) return "a folder, not files, for an input with webkitdirectory"
    if (selected.length > 1) return "one folder for an input with webkitdirectory"
    return undefined
  }
  if (selected.includes("Folder")) return "files, not a folder, for an input without webkitdirectory"
  if (selected.length > 1 && !input.multiple) return "at most one file for an input without multiple"
  return undefined
}

/**
 * Checks a selection against the input it is for, before anything is sent: one evaluation reads the input's
 * `multiple` and `webkitdirectory`, and a selection that doesn't fit fails `InvalidInput`. Kinds the caller can't
 * tell are left to the browser.
 */
export const checkSelection = Effect.fnUntraced(
  function*(runtime: Runtime.Runtime, node: Adapter.NodeBinding, selected: ReadonlyArray<Kind>, options: {
    readonly page: Option.Option<Model.PageEntry>
    readonly at: MonotonicInstant.MonotonicInstant
    readonly id: Diagnostics.OperationId
  }) {
    if (selected.length <= 1 && selected.every((kind) => kind === "Unknown")) return
    const realm = yield* Evaluation.documentRealm(
      runtime,
      options.page,
      node.document,
      yield* Runtime.ownWorld(runtime, Evaluation.isolatedWorld),
      options.id
    )
    const result = yield* Evaluation.call(runtime, {
      realm,
      functionDeclaration:
        "function(element) { return (element.multiple ? 1 : 0) | (element.webkitdirectory ? 2 : 0) }",
      arguments: [{ _tag: "Node", node }],
      result: "value",
      userActivation: false,
      ...options
    })
    if (result.type !== "number") return
    const flags = Number(result.value)
    const expected = misfit({ multiple: (flags & 1) !== 0, directory: (flags & 2) !== 0 }, selected)
    if (expected !== undefined) {
      return yield* Effect.fail({
        _tag: "Reason" as const,
        reason: new Reason.InvalidInput({ input: "files", expected, hint: "The existing selection is unchanged" })
      })
    }
  }
)

/**
 * Prepare a scoped upload and return its final assignment. All-Bytes selections totaling at most 64 KiB
 * encode complete files for one assignment call in the engine utility world. Other selections transfer
 * acknowledged chunks into an isolated-world collector before assignment; stock WebKit uses the page world.
 */
export const prepareMade = Effect.fnUntraced(
  function*(runtime: Runtime.Runtime, node: Adapter.NodeBinding, files: ReadonlyArray<TransferFile>, options: {
    readonly dispatch: Operation.Record
    readonly page: Option.Option<Model.PageEntry>
    readonly frame?: Target.NavigableId | undefined
    readonly at: MonotonicInstant.MonotonicInstant
    readonly id: Diagnostics.OperationId
  }) {
    // All-Bytes selections totaling at most 64 KiB, including empty ones, reuse the engine utility world.
    const single = files.every((file): file is Made => file._tag === "Bytes") &&
      files.reduce((total, file) => total + file.data.length, 0) <= chunkSize
    const realm = yield* Evaluation.documentRealm(
      runtime,
      options.page,
      node.document,
      yield* Runtime.ownWorld(runtime, single ? Runtime.utilityWorld : Evaluation.isolatedWorld),
      options.id
    )
    const call = Effect.fnUntraced(function*(
      fn: Function,
      args: ReadonlyArray<Adapter.LocalValue>,
      result: "value" | "handle" = "value",
      at = options.at,
      dispatch?: Operation.Record
    ) {
      if ((yield* BrowserClock.left(at)) <= 0) return yield* Effect.fail({ _tag: "Deadline" as const })
      return yield* Evaluation.call(runtime, {
        realm,
        functionDeclaration: fn.toString(),
        arguments: args,
        result,
        userActivation: false,
        page: options.page,
        id: options.id,
        ...(dispatch === undefined ? {} : { dispatch }),
        at
      })
    })
    const invalid = () => ({
      _tag: "Reason" as const,
      reason: new Reason.InvalidInput({
        input: "files",
        expected: "a file input without webkitdirectory, accepting this number of files",
        hint: "The existing selection is unchanged"
      })
    })
    if (single) {
      const encoded = (files as ReadonlyArray<Made>).map((file) =>
        [file.name, file.mimeType, file.lastModified, Encoding.encode(file.data)] as const
      )
      const local = yield* Evaluation.toLocal([encoded], realm)
      const commitAll = Effect.fnUntraced(function*() {
        const result = yield* call(
          uploadAll,
          [{ _tag: "Node", node }, ...local],
          "value",
          options.at,
          options.dispatch
        )
        if (result.type === "boolean" && !result.value) return yield* Effect.fail(invalid())
      })
      return commitAll()
    }
    const count = yield* Evaluation.toLocal([files.length], realm)
    const collector = yield* Effect.uninterruptibleMask((restore) =>
      Effect.flatMap(
        restore(call(beginUpload, [{ _tag: "Node", node }, ...count], "handle")),
        (value) =>
          "handle" in value && value.handle !== undefined
            ? Effect.as(
              Effect.addFinalizer(() => releaseCollector(runtime, call, value.handle!, options.page, options.frame)),
              value
            )
            : Effect.succeed(value)
      )
    )
    if (!("handle" in collector) || collector.handle === undefined) return yield* Effect.fail(invalid())
    const handle: Adapter.LocalValue = { _tag: "Handle", handle: collector.handle }
    for (const file of files) yield* sendFile(runtime, call, handle, realm, file)
    const commit = Effect.fnUntraced(function*() {
      const result = yield* call(commitUpload, [handle, { _tag: "Node", node }], "value", options.at, options.dispatch)
      if (result.type === "boolean" && !result.value) return yield* Effect.fail(invalid())
    })
    return commit()
  }
)

/** Sends one file to a collector in the page, in acknowledged chunks, and makes it a `File` there. */
const sendFile = (
  runtime: Runtime.Runtime,
  call: (
    fn: Function,
    args: ReadonlyArray<Adapter.LocalValue>
  ) => Effect.Effect<Adapter.RemoteValue, Evaluation.Failure>,
  handle: Adapter.LocalValue,
  realm: Target.RealmId,
  file: TransferFile
) =>
  Effect.scoped(Effect.gen(function*() {
    let lastModified: number | undefined
    const chunk = Effect.fnUntraced(function*(data: Uint8Array) {
      yield* call(appendChunk, [handle, ...yield* Evaluation.toLocal([Encoding.encode(data)], realm)])
    })
    if (file._tag === "Local") {
      const unreadable = (error: unknown) => ({
        _tag: "Reason" as const,
        reason: new Locator.FileUnreadable({ path: file.path, hint: String(error) })
      })
      const opened = yield* Option.getOrThrow(runtime.fileSystem).open(file.path).pipe(
        Effect.mapError(unreadable)
      )
      const info = yield* opened.stat.pipe(Effect.mapError(unreadable))
      lastModified = Option.getOrUndefined(Option.map(info.mtime, (time) => time.getTime()))
      while (true) {
        const bytes = yield* opened.readAlloc(chunkSize).pipe(Effect.mapError(unreadable))
        if (Option.isNone(bytes)) break
        yield* chunk(bytes.value)
      }
    } else {
      lastModified = file.lastModified
      for (let offset = 0; offset < file.data.length; offset += chunkSize) {
        yield* chunk(file.data.subarray(offset, offset + chunkSize))
      }
    }
    yield* call(finishFile, [
      handle,
      ...yield* Evaluation.toLocal([file.name, file.mimeType, lastModified], realm)
    ])
  }))

/** Prepare and commit in one upload scope for locator actions. */
export const setMade = Effect.fnUntraced(
  function*(runtime: Runtime.Runtime, node: Adapter.NodeBinding, files: ReadonlyArray<TransferFile>, options: {
    readonly dispatch: Operation.Record
    readonly page: Option.Option<Model.PageEntry>
    readonly frame?: Target.NavigableId | undefined
    readonly at: MonotonicInstant.MonotonicInstant
    readonly id: Diagnostics.OperationId
  }) {
    const page = Option.getOrUndefined(options.page)
    const frame = options.frame
    const navigatingNow = () =>
      page !== undefined && frame !== undefined &&
      Runtime.pendingNavigation(page.state.getUnsafe(), page.id, frame) !== undefined
    if (navigatingNow()) return { _tag: "Navigating", frame: frame! } as const
    const completed = yield* Effect.scoped(Effect.gen(function*() {
      const prepared = page !== undefined && frame !== undefined
        ? yield* Effect.raceFirst(
          Effect.map(prepareMade(runtime, node, files, options), (apply) => ({ _tag: "Ready" as const, apply })),
          Effect.as(Runtime.navigationPending(page, frame), { _tag: "Navigating" as const, frame })
        )
        : { _tag: "Ready" as const, apply: yield* prepareMade(runtime, node, files, options) }
      if (prepared._tag === "Navigating") return prepared
      if (navigatingNow()) return { _tag: "Navigating" as const, frame: frame! }
      yield* prepared.apply
      return "done" as const
    })).pipe(BrowserClock.until(options.at))
    if (Option.isNone(completed)) return yield* Effect.fail({ _tag: "Deadline" as const })
    return completed.value
  }
)

const dropOutcome = Evaluation.fromRemoteLiteral(["dropped", "refused", "unsupported"], "Locator.drop")

function beginDrop(): Collector {
  return { files: [], parts: [] }
}
/**
 * A drop the page dispatches onto the element: one `DataTransfer` with the collected files, then the data entries,
 * and untrusted `dragenter` and `dragover` at the point, `position` from the padding box (or for `display: contents`,
 * from the top left of the bounds of what it renders) or the centre, on the element there when it is inside this one
 * in the flat tree; then `drop` where the `dragover` was canceled, or else `dragleave`.
 * Returns what came of it: `"unsupported"`, before anything is dispatched, when the document has no native
 * `DataTransfer` or `DragEvent` constructor.
 */
function dropCollected(
  collector: Collector | null,
  element: Element,
  position: { readonly x: number; readonly y: number } | null,
  entries: ReadonlyArray<readonly [string, string]>
) {
  if (typeof DataTransfer !== "function" || typeof DragEvent !== "function") return "unsupported"
  const contents = getComputedStyle(element).display === "contents"
  // Node kinds, told by brand rather than with instanceof: a node keeps the prototypes of the window that made it, so
  // one adopted from an iframe's document is no instance of this window's Element. Where this runs in the page's
  // world, the getters come from the originals kept as the document started, so a page's replaced globals don't count
  // A DOM collection's items by index, never through its iterator, which the page can replace
  const itemsOf = <T>(list: ArrayLike<T>): Array<T> => {
    const items: Array<T> = []
    for (let index = 0; index < list.length; index++) items.push(list[index]!)
    return items
  }
  const keptConstructors = (globalThis as any)[Symbol.for("@usestrider/browser/constructors")] as
    | Partial<typeof globalThis>
    | undefined
  const nodeTypeGetter = Object.getOwnPropertyDescriptor((keptConstructors?.Node ?? Node).prototype, "nodeType")!.get!
  const hostGetter = Object.getOwnPropertyDescriptor((keptConstructors?.ShadowRoot ?? ShadowRoot).prototype, "host")!
    .get!
  const nodeTypeOf = (value: unknown): number => {
    if (typeof value !== "object" || value === null) return 0
    try {
      return Reflect.apply(nodeTypeGetter, value, [])
    } catch {
      return 0
    }
  }
  const isElement = (value: unknown): value is Element => nodeTypeOf(value) === 1
  const isShadowRoot = (value: unknown): value is ShadowRoot => {
    if (nodeTypeOf(value) !== 11) return false
    try {
      Reflect.apply(hostGetter, value, [])
      return true
    } catch {
      return false
    }
  }
  const isText = (value: unknown): value is Text => nodeTypeOf(value) === 3 || nodeTypeOf(value) === 4
  const localNameGetter = Object.getOwnPropertyDescriptor(
    (keptConstructors?.Element ?? Element).prototype,
    "localName"
  )!
    .get!
  const namespaceGetter = Object.getOwnPropertyDescriptor(
    (keptConstructors?.Element ?? Element).prototype,
    "namespaceURI"
  )!
    .get!
  const isSlot = (value: unknown): value is HTMLSlotElement =>
    isElement(value) && Reflect.apply(namespaceGetter, value, []) === "http://www.w3.org/1999/xhtml" &&
    Reflect.apply(localNameGetter, value, []) === "slot"
  const boxOf = (node: Element) => {
    if (!contents) return node.getBoundingClientRect()
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    const visit = (current: Node) => {
      const shadow = isElement(current) ? current.shadowRoot : null
      const assigned = isSlot(current) ? current.assignedNodes({ flatten: true }) : []
      const children = shadow !== null
        ? itemsOf(shadow.childNodes)
        : assigned.length > 0
        ? assigned
        : itemsOf(current.childNodes)
      for (const child of children) {
        if (isElement(child) && getComputedStyle(child).display === "contents") visit(child)
        else if (isElement(child)) {
          for (const rect of itemsOf(child.getClientRects())) {
            if (rect.width > 0 && rect.height > 0) {
              if (rect.left < left) left = rect.left
              if (rect.top < top) top = rect.top
              if (rect.right > right) right = rect.right
              if (rect.bottom > bottom) bottom = rect.bottom
            }
          }
        } else if (isText(child)) {
          const range = node.ownerDocument.createRange()
          range.selectNodeContents(child)
          for (const rect of itemsOf(range.getClientRects())) {
            if (rect.width > 0 && rect.height > 0) {
              if (rect.left < left) left = rect.left
              if (rect.top < top) top = rect.top
              if (rect.right > right) right = rect.right
              if (rect.bottom > bottom) bottom = rect.bottom
            }
          }
        }
      }
    }
    visit(node)
    return left === Infinity
      ? node.getBoundingClientRect()
      : { left, top, width: right - left, height: bottom - top }
  }
  const box = boxOf(element)
  const at = position === null
    ? { x: box.left + box.width / 2, y: box.top + box.height / 2 }
    : {
      x: box.left + (contents ? 0 : element.clientLeft) + position.x,
      y: box.top + (contents ? 0 : element.clientTop) + position.y
    }
  const root = element.getRootNode()
  let hit = isShadowRoot(root)
    ? root.elementFromPoint(at.x, at.y)
    : element.ownerDocument.elementFromPoint(at.x, at.y)
  while (hit !== null && hit.shadowRoot !== null) {
    const shadow = hit.shadowRoot
    const answer = shadow.elementFromPoint(at.x, at.y)
    const inner = answer !== null && answer.getRootNode() === shadow ? answer : shadow.elementsFromPoint(at.x, at.y)[0]
    if (inner === undefined || inner.getRootNode() !== shadow) break
    hit = inner
  }
  const contains = (ancestor: Element, node: Element) => {
    for (let current: Node | null = node; current !== null;) {
      if (current === ancestor) return true
      current = isElement(current) && current.assignedSlot !== null
        ? current.assignedSlot
        : isShadowRoot(current)
        ? current.host
        : current.parentNode
    }
    return false
  }
  const over = hit !== null && contains(element, hit) ? hit : element
  const dataTransfer = new DataTransfer()
  if (collector !== null) {
    for (const file of collector.files) dataTransfer.items.add(file)
    collector.files.length = 0
  }
  for (const [type, value] of entries) dataTransfer.setData(type, value)
  const fire = (type: string) =>
    over.dispatchEvent(
      new DragEvent(type, {
        bubbles: true,
        cancelable: type !== "dragleave",
        composed: true,
        dataTransfer,
        clientX: at.x,
        clientY: at.y
      })
    )
  fire("dragenter")
  const accepted = !fire("dragover")
  if (accepted) fire("drop")
  else {
    dataTransfer.dropEffect = "none"
    fire("dragleave")
  }
  return accepted ? "dropped" : "refused"
}

/**
 * Drops files and data onto the element: each file sent in acknowledged chunks to a collector in the isolated world
 * (the page's on stock WebKit), then the drop's events dispatched there. Succeeds with what came of it.
 */
export const drop = Effect.fnUntraced(
  function*(runtime: Runtime.Runtime, node: Adapter.NodeBinding, files: ReadonlyArray<TransferFile>, options: {
    readonly data: ReadonlyArray<readonly [string, string]>
    readonly position: { readonly x: number; readonly y: number } | null
    readonly dispatch: Operation.Record
    readonly page: Option.Option<Model.PageEntry>
    readonly frame?: Target.NavigableId | undefined
    readonly at: MonotonicInstant.MonotonicInstant
    readonly id: Diagnostics.OperationId
  }) {
    const page = Option.getOrUndefined(options.page)
    const frame = options.frame
    const navigatingNow = () =>
      page !== undefined && frame !== undefined &&
      Runtime.pendingNavigation(page.state.getUnsafe(), page.id, frame) !== undefined
    const raceNav = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      page !== undefined && frame !== undefined
        ? Effect.raceFirst(
          Effect.map(effect, (value) => ({ _tag: "Value" as const, value })),
          Effect.as(Runtime.navigationPending(page, frame), { _tag: "Navigating" as const, frame })
        )
        : Effect.map(effect, (value) => ({ _tag: "Value" as const, value }))
    if (navigatingNow()) return { _tag: "Navigating", frame: frame! } as const
    const setup = yield* raceNav(Effect.gen(function*() {
      const realm = yield* Evaluation.documentRealm(
        runtime,
        options.page,
        node.document,
        yield* Runtime.ownWorld(runtime, Evaluation.isolatedWorld),
        options.id
      )
      const rest = yield* Evaluation.toLocal([options.position, options.data], realm, 2)
      const empty = files.length === 0 ? (yield* Evaluation.toLocal([null], realm))[0]! : undefined
      return { realm, rest, empty }
    }))
    if (setup._tag === "Navigating") return setup
    const { realm, rest, empty } = setup.value
    const call = Effect.fnUntraced(function*(
      fn: Function,
      args: ReadonlyArray<Adapter.LocalValue>,
      result: "value" | "handle" = "value",
      at = options.at,
      dispatch?: Operation.Record
    ) {
      if ((yield* BrowserClock.left(at)) <= 0) return yield* Effect.fail({ _tag: "Deadline" as const })
      return yield* Evaluation.call(runtime, {
        realm,
        functionDeclaration: fn.toString(),
        arguments: args,
        result,
        userActivation: false,
        page: options.page,
        id: options.id,
        ...(dispatch === undefined ? {} : { dispatch }),
        at
      })
    })
    const dispatch = (collector: Adapter.LocalValue) =>
      call(dropCollected, [collector, { _tag: "Node", node }, ...rest], "value", options.at, options.dispatch).pipe(
        Effect.flatMap(dropOutcome)
      )
    if (files.length === 0) {
      if (navigatingNow()) return { _tag: "Navigating", frame: frame! }
      return yield* dispatch(empty!)
    }
    const completed = yield* Effect.scoped(Effect.gen(function*() {
      const staged = yield* raceNav(Effect.gen(function*() {
        const collector = yield* Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(
            restore(call(beginDrop, [], "handle")),
            (value) =>
              "handle" in value && value.handle !== undefined
                ? Effect.as(
                  Effect.addFinalizer(() =>
                    releaseCollector(runtime, call, value.handle!, options.page, options.frame)
                  ),
                  value
                )
                : Effect.succeed(value)
          )
        )
        if (!("handle" in collector) || collector.handle === undefined) {
          return yield* Effect.fail({
            _tag: "Reason" as const,
            reason: new Reason.BackendFailure({
              kind: "IncompatibleResponse",
              method: "Locator.drop",
              hint: "The page made no collector for the dropped files"
            })
          })
        }
        const handle: Adapter.LocalValue = { _tag: "Handle", handle: collector.handle }
        for (const file of files) yield* sendFile(runtime, call, handle, realm, file)
        return handle
      }))
      if (staged._tag === "Navigating") return staged
      if (navigatingNow()) return { _tag: "Navigating" as const, frame: frame! }
      return yield* dispatch(staged.value)
    })).pipe(BrowserClock.until(options.at))
    if (Option.isNone(completed)) return yield* Effect.fail({ _tag: "Deadline" as const })
    return completed.value
  }
)
