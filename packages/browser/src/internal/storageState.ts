/**
 * Storage state: a context's cookies, and the `localStorage`, IndexedDB, and private file system of every origin
 * the context has seen, in its pages and frames, open or since gone, or in a state imported into it, exported; and
 * the same written into a new context before its first page.
 *
 * - **Export** reads each origin's storage from the isolated world, in a document of the context open at it, or,
 *   with none, in a seed page whose single page-scoped route fulfills its documents from a per-origin URL map,
 *   resolving partitioned leaf documents directly from `entry.state.frames` and closing the page before the export
 *   returns. An origin that holds nothing is left out. A cross-site frame's storage is its page's top-level site's
 *   partition, and says so.
 * - **IndexedDB records** cross in an encoding of ours (`readOrigin`), so what JSON can't write survives. Firefox
 *   gives the isolated world the page's objects, so types are told by their tag, not `instanceof`. A value
 *   that can't be encoded fails the export with `Unsupported`, naming its database and store.
 * - **Private files** cross as a flat list sorted by path, directories as entries of their own and files' bytes in
 *   base64. A file a worker holds a sync access handle to still reads; one the page can't read fails the export,
 *   naming its path. A backend without them (`storageState.opfs`) refuses a state that has some.
 * - **Import & replacement** set cookies and read/clear/write origins on a single seed page backed by one
 *   page-scoped `RegExp` route (reused across clear, stock WebKit cookie clearing, and write in `setStorageState`,
 *   and skipped altogether when none of those phases needs a page), reaching partitioned origins down nested frames
 *   resolved from `entry.state.frames`. The page and its route are gone when the operation returns.
 */
import * as Effect from "effect/Effect"
import * as Encoding from "effect/encoding/Base64"
import * as Exit from "effect/Exit"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type * as CookieJar from "../CookieJar.ts"
import * as Deadline from "../Deadline.ts"
import type * as Diagnostics from "../Diagnostics.ts"
import type * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import * as Route from "../Route.ts"
import * as StorageState from "../StorageState.ts"
import * as Target from "../Target.ts"
import * as Url from "../Url.ts"
import * as UserContext from "../UserContext.ts"
import type * as Adapter from "./adapter.ts"
import * as BrowserClock from "./browserClock.ts"
import * as Evaluation from "./evaluation.ts"
import * as Handles from "./handles.ts"
import * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import * as Runtime from "./runtime.ts"
import * as Storage from "./storage.ts"
import * as WebAuthn from "./webauthn.ts"

// ── In the page ───────────────────────────────────────────────────────────────────────────────────────────

const KeyPath = Schema.Union([Schema.String, Schema.Array(Schema.String)])

/** One origin's storage as the page gives it: entries, and databases with encoded records. */
const Read = Schema.Struct({
  local: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  indexedDb: Schema.Array(Schema.Struct({
    name: Schema.String,
    version: Schema.Number,
    stores: Schema.Array(Schema.Struct({
      name: Schema.String,
      keyPath: Schema.NullOr(KeyPath),
      autoIncrement: Schema.Boolean,
      indexes: Schema.Array(Schema.Struct({
        name: Schema.String,
        keyPath: KeyPath,
        unique: Schema.Boolean,
        multiEntry: Schema.Boolean
      })),
      records: Schema.Array(Schema.Struct({ key: Schema.Unknown, value: Schema.Unknown }))
    }))
  })),
  /** The private file system's entries, sorted by path: a file's bytes in base64, a directory's `null`. */
  files: Schema.Array(Schema.Struct({ path: Schema.String, data: Schema.NullOr(Schema.String) }))
})

type Read = typeof Read.Type

/** What `readOrigin` answers, as JSON text: the storage, or what it couldn't encode, and where. */
const ReadAnswer = Schema.fromJsonString(Schema.Union([
  Schema.TaggedStruct("Read", { read: Read }),
  Schema.TaggedStruct("Unencodable", { database: Schema.String, store: Schema.String, what: Schema.String }),
  Schema.TaggedStruct("UnreadableFile", { path: Schema.String, what: Schema.String })
]))

type ReadAnswer = typeof ReadAnswer.Type

/**
 * Reads the document's origin storage, as JSON text. Self-contained: its source is evaluated in the page.
 *
 * The encoding: JSON's own values as themselves; anything else a single-key object whose key starts with `$`
 * (`$date`, `$regexp`, `$map`, `$set`, `$bigint`, `$number`, `$undefined`, `$bytes`); and a plain object with a key
 * that starts with `$` wrapped as `$object`, so nothing is read back as something else.
 */
export async function readOrigin(): Promise<string> {
  class Unencodable {
    readonly what: string
    constructor(what: string) {
      this.what = what
    }
  }
  const base64 = (bytes: Uint8Array) => {
    let text = ""
    for (let at = 0; at < bytes.length; at += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
    }
    return btoa(text)
  }
  // A view of the page's own bytes is made with the page's `Uint8Array`, and copied: Firefox forbids reading typed
  // arrays across compartments (QUIRKS.md)
  const pageGlobal = (globalThis as { window?: { wrappedJSObject?: typeof globalThis } }).window?.wrappedJSObject ??
    globalThis
  const bytesOf = (buffer: ArrayBuffer, offset: number, length: number) => {
    const view = new pageGlobal.Uint8Array(buffer, offset, length)
    const copy = new Uint8Array(length)
    for (let index = 0; index < length; index++) copy[index] = view[index]!
    return copy
  }
  const TYPED = [
    "Int8Array",
    "Uint8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float16Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
    "DataView"
  ]
  const encode = (value: unknown, seen: Set<object>): unknown => {
    switch (typeof value) {
      case "string":
      case "boolean":
        return value
      case "number":
        return Number.isFinite(value) && !Object.is(value, -0) ? value : { $number: String(value) }
      case "bigint":
        return { $bigint: String(value) }
      case "undefined":
        return { $undefined: true }
      case "object":
        break
      default:
        throw new Unencodable(`a ${typeof value}`)
    }
    if (value === null) return null
    const object = value as object
    if (seen.has(object)) throw new Unencodable("a value that refers to itself")
    seen.add(object)
    try {
      // By tag, not `instanceof`: Firefox gives the isolated world the page's objects
      const tag = Object.prototype.toString.call(object).slice(8, -1)
      if (tag === "Date") {
        const time = (object as Date).getTime()
        return { $date: Number.isNaN(time) ? null : time }
      }
      if (tag === "RegExp") return { $regexp: [(object as RegExp).source, (object as RegExp).flags] }
      if (tag === "Array") return Array.from(object as ArrayLike<unknown>, (item) => encode(item, seen))
      if (tag === "Map") {
        return {
          $map: Array.from(object as Map<unknown, unknown>, ([key, item]) => [encode(key, seen), encode(item, seen)])
        }
      }
      if (tag === "Set") return { $set: Array.from(object as Set<unknown>, (item) => encode(item, seen)) }
      if (tag === "ArrayBuffer") {
        const buffer = object as ArrayBuffer
        return { $bytes: ["ArrayBuffer", base64(bytesOf(buffer, 0, buffer.byteLength))] }
      }
      if (TYPED.includes(tag)) {
        const view = object as ArrayBufferView
        return { $bytes: [tag, base64(bytesOf(view.buffer as ArrayBuffer, view.byteOffset, view.byteLength))] }
      }
      if (tag !== "Object") throw new Unencodable(`a ${tag}`)
      const entries = Object.entries(object).map(([key, item]) => [key, encode(item, seen)] as const)
      return entries.some(([key]) => key.startsWith("$")) ? { $object: entries } : Object.fromEntries(entries)
    } finally {
      seen.delete(object)
    }
  }
  // Firefox gives the isolated world the page's objects behind Xrays, which a `Map` or `Set` can't be iterated
  // through (QUIRKS.md): the records are the page's own clones, so the Xrays are waived to read them
  const waived = (value: unknown): unknown =>
    value !== null && typeof value === "object" && "wrappedJSObject" in value
      ? (value as { readonly wrappedJSObject: unknown }).wrappedJSObject
      : value
  const request = <A>(made: IDBRequest<A>) =>
    new Promise<A>((resolve, reject) => {
      made.onsuccess = () => resolve(made.result)
      made.onerror = () => reject(made.error)
    })
  const local: Array<readonly [string, string]> = []
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index)!
    local.push([key, localStorage.getItem(key)!])
  }
  const databases: Array<Read["indexedDb"][number]> = []
  for (const info of await indexedDB.databases()) {
    if (info.name === undefined) continue
    const opening = indexedDB.open(info.name)
    const db = await request(opening)
    try {
      const names = Array.from(db.objectStoreNames)
      const stores: Array<Read["indexedDb"][number]["stores"][number]> = []
      if (names.length > 0) {
        const transaction = db.transaction(names, "readonly")
        // Every request is made at once, in one task, so the transaction stays active for all of them
        const reads = names.map((name) => {
          const store = transaction.objectStore(name)
          return {
            store,
            keys: request(store.getAllKeys()),
            values: request(store.getAll())
          }
        })
        for (const { keys, store, values } of reads) {
          const [allKeys, allValues] = await Promise.all([keys, values])
          const records: Array<{ key: unknown; value: unknown }> = []
          for (let index = 0; index < allKeys.length; index++) {
            try {
              records.push({
                key: encode(waived(allKeys[index]), new Set()),
                value: encode(waived(allValues[index]), new Set())
              })
            } catch (error) {
              if (!(error instanceof Unencodable)) throw error
              return JSON.stringify(
                { _tag: "Unencodable", database: db.name, store: store.name, what: error.what } satisfies ReadAnswer
              )
            }
          }
          stores.push({
            name: store.name,
            keyPath: store.keyPath,
            autoIncrement: store.autoIncrement,
            indexes: Array.from(store.indexNames, (name) => {
              const index = store.index(name)
              return { name: index.name, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry }
            }),
            records
          })
        }
      }
      databases.push({ name: db.name, version: db.version, stores })
    } finally {
      db.close()
    }
  }
  const files: Array<Read["files"][number]> = []
  const storage = navigator.storage as StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }
  if (isSecureContext && storage?.getDirectory !== undefined) {
    // Firefox Xrays do not expose Symbol.asyncIterator; drive the WebIDL iterator directly
    const walk = async (directory: FileSystemDirectoryHandle, prefix: string): Promise<string | undefined> => {
      const iterator = (directory as FileSystemDirectoryHandle & { values: () => AsyncIterator<FileSystemHandle> })
        .values()
      while (true) {
        const next = await iterator.next()
        if (next.done) return undefined
        const path = `${prefix}${next.value.name}`
        if (next.value.kind === "directory") {
          files.push({ path, data: null })
          const unreadable = await walk(next.value as FileSystemDirectoryHandle, `${path}/`)
          if (unreadable !== undefined) return unreadable
        } else {
          try {
            const buffer = await (await (next.value as FileSystemFileHandle).getFile()).arrayBuffer()
            files.push({ path, data: base64(bytesOf(buffer, 0, buffer.byteLength)) })
          } catch (error) {
            return JSON.stringify(
              {
                _tag: "UnreadableFile",
                path,
                what: String((error as { name?: string }).name ?? error)
              } satisfies ReadAnswer
            )
          }
        }
      }
    }
    const unreadable = await walk(await storage.getDirectory(), "")
    if (unreadable !== undefined) return unreadable
    files.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  }
  return JSON.stringify({ _tag: "Read", read: { local, indexedDb: databases, files } } satisfies ReadAnswer)
}

/** Writes an origin's storage, from JSON text as `readOrigin` gave it. Self-contained, as `readOrigin` is. */
export async function writeOrigin(text: string): Promise<void> {
  const state = JSON.parse(text) as Read
  const bytes = (data: string) => Uint8Array.from(atob(data), (character) => character.charCodeAt(0))
  const TYPED: Record<string, new(buffer: ArrayBuffer) => unknown> = {
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    BigInt64Array,
    BigUint64Array,
    DataView
  }
  const Float16 = (globalThis as { Float16Array?: new(buffer: ArrayBuffer) => unknown }).Float16Array
  if (Float16 !== undefined) TYPED["Float16Array"] = Float16
  const decode = (value: unknown): unknown => {
    if (value === null || typeof value !== "object") return value
    if (Array.isArray(value)) return value.map(decode)
    const entries = Object.entries(value)
    if (entries.length === 1 && entries[0]![0].startsWith("$")) {
      const [tag, data] = entries[0] as [string, any]
      switch (tag) {
        case "$number":
          return Number(data)
        case "$bigint":
          return BigInt(data)
        case "$undefined":
          return undefined
        case "$date":
          return new Date(data === null ? NaN : data)
        case "$regexp":
          return new RegExp(data[0], data[1])
        case "$map":
          return new Map(data.map(([key, item]: [unknown, unknown]) => [decode(key), decode(item)]))
        case "$set":
          return new Set(data.map(decode))
        case "$bytes": {
          const buffer = bytes(data[1]).buffer
          return data[0] === "ArrayBuffer" ? buffer : new TYPED[data[0]]!(buffer)
        }
        case "$object":
          return Object.fromEntries(data.map(([key, item]: [string, unknown]) => [key, decode(item)]))
      }
    }
    return Object.fromEntries(entries.map(([key, item]) => [key, decode(item)]))
  }
  for (const [key, value] of state.local) localStorage.setItem(key, value)
  for (const database of state.indexedDb) {
    const opening = indexedDB.open(database.name, database.version)
    opening.onupgradeneeded = () => {
      const db = opening.result
      for (const store of database.stores) {
        const made = db.createObjectStore(store.name, {
          keyPath: store.keyPath === null ? null : store.keyPath as string | Array<string>,
          autoIncrement: store.autoIncrement
        })
        for (const index of store.indexes) {
          made.createIndex(index.name, index.keyPath as string | Array<string>, {
            unique: index.unique,
            multiEntry: index.multiEntry
          })
        }
      }
    }
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      opening.onsuccess = () => resolve(opening.result)
      opening.onerror = () => reject(opening.error)
    })
    try {
      const names = database.stores.map((store) => store.name)
      if (names.length === 0) continue
      const transaction = db.transaction(names, "readwrite")
      for (const store of database.stores) {
        const target = transaction.objectStore(store.name)
        for (const record of store.records) {
          if (store.keyPath === null) target.put(decode(record.value), decode(record.key) as IDBValidKey)
          else target.put(decode(record.value))
        }
      }
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onerror = () => reject(transaction.error)
        transaction.onabort = () => reject(transaction.error)
      })
    } finally {
      db.close()
    }
  }
  if (state.files.length > 0) {
    const storage = navigator.storage as StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }
    if (!isSecureContext || storage?.getDirectory === undefined) {
      throw new Error("the document has no origin-private file system to write its files to")
    }
    const root = await storage.getDirectory()
    const directoryOf = async (names: ReadonlyArray<string>) => {
      let directory = root
      for (const name of names) directory = await directory.getDirectoryHandle(name, { create: true })
      return directory
    }
    for (const entry of state.files) {
      const names = entry.path.split("/")
      if (entry.data === null) {
        await directoryOf(names)
        continue
      }
      const file = await (await directoryOf(names.slice(0, -1))).getFileHandle(names[names.length - 1]!, {
        create: true
      })
      const writable = await file.createWritable()
      await writable.write(bytes(entry.data))
      await writable.close()
    }
  }
}

// ── Sites and partitions ──────────────────────────────────────────────────────────────────────────────────

/**
 * A URL's site: its scheme and registrable domain. Without the public suffix list, a domain's last two labels
 * stand for it; an IP address or a one-label host is its own (QUIRKS.md).
 */
export const siteOf = (url: URL): string => {
  const host = url.hostname
  const ip = /^[\d.]+$/.test(host) || host.startsWith("[")
  const labels = host.split(".")
  return `${url.protocol}//${ip || labels.length <= 2 ? host : labels.slice(-2).join(".")}`
}

const contextError = (reason: UserContext.UserContextErrorReason, id: Diagnostics.OperationId, operation: string) =>
  new UserContext.UserContextError({ operation, reason, diagnostics: Operation.diagnostics(id) })

/** An evaluation's failure, as a context's. */
const evaluationFailure = (operation: string, record: Operation.Record) => (failure: Evaluation.Failure) =>
  failure._tag === "Deadline"
    ? failure.error ?? record.timeout(Option.some("The page didn't answer before the deadline"))
    : contextError(
      failure._tag === "Gone"
        ? new Reason.BackendFailure({ kind: "Rejected", method: operation, hint: failure.error.message })
        : failure.reason._tag === "Unsupported" || failure.reason._tag === "BackendFailure"
        ? failure.reason
        : new Reason.BackendFailure({ kind: "Rejected", method: operation, hint: failure.reason.message }),
      record.id,
      operation
    )

// ── Export ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * An origin whose storage is exported, the partition it is in, the origin of the page it is under, and the origins
 * of the documents from that page's down to it, which reach the partition again.
 */
interface Source {
  readonly origin: string
  readonly partition: CookieJar.PartitionKey
  readonly topLevelOrigin: string
  readonly chain: ReadonlyArray<string>
}

/** A source with a document open on it, which its storage is read from. */
interface OpenSource extends Source {
  readonly document: Target.DocumentId
  readonly page: Model.PageEntry
}

/**
 * Whether a cookie's domain and a host are one, or one is a subdomain of the other, so the host is sent the cookie.
 * A saved state is narrowed by hosts rather than `siteOf`, whose last two labels would make `shop.co.uk` every
 * `.co.uk` cookie.
 */
export const related = (domain: string, host: string): boolean => {
  const bare = domain.replace(/^\./, "")
  return bare === host || bare.endsWith(`.${host}`) || host.endsWith(`.${bare}`)
}

/** A document's origin as its context's history records it: a file's is `file://`. */
const originOfUrl = (url: URL): string => url.protocol === "file:" ? "file://" : url.origin

/**
 * An HTTP(S) document's origin under the documents above it, from its page's down, as a source: partitioned where
 * its site isn't the top's, or, where the backend keys storage by it (`ancestorKeyed`), where a document between
 * them is on another site.
 */
const sourceAt = (
  chain: ReadonlyArray<URL>,
  hosts: ReadonlyArray<string> | undefined,
  ancestorKeyed: boolean
): Source | undefined => {
  const top = chain[0]
  const url = chain[chain.length - 1]
  if (top === undefined || url === undefined) return undefined
  if (hosts !== undefined && !hosts.some((host) => related(top.hostname, host))) return undefined
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
  // A page that isn't on a site, such as about:blank, has no site to key a frame's partition by
  const topSite = Schema.decodeUnknownOption(Url.Site)(siteOf(top))
  if (Option.isNone(topSite)) return undefined
  const crossSite = (each: URL) => siteOf(each) !== topSite.value
  const partitioned = crossSite(url) || (ancestorKeyed && chain.slice(1, -1).some(crossSite))
  return {
    origin: url.origin,
    partition: partitioned
      ? { _tag: "Partitioned", topLevelSite: topSite.value, crossSiteAncestor: Option.some(true) }
      : { _tag: "Unpartitioned" },
    topLevelOrigin: top.origin,
    chain: chain.map(originOfUrl)
  }
}

const keyOf = (source: Source) =>
  `${source.origin} ${source.partition._tag === "Partitioned" ? source.partition.topLevelSite : ""}`

/** Whether a backend keys a same-site frame's storage by whether a document above it is on another site. */
const ancestorKeyed = (runtime: Runtime.Runtime) =>
  Effect.map(
    SubscriptionRef.get(runtime.model.adapter.capabilities),
    (capabilities) =>
      capabilities.entries.some((each) =>
        each.name === "storageState.partitioned.crossSiteAncestor" && each.status === "supported"
      )
  )

/** Each document open in a context's pages and frames, with the URLs of the documents from its page's down to it. */
const openDocuments = Effect.fnUntraced(function*(runtime: Runtime.Runtime, context: UserContext.Id) {
  const open: Array<
    { readonly document: Target.DocumentId; readonly page: Model.PageEntry; readonly chain: ReadonlyArray<URL> }
  > = []
  for (const page of yield* runtime.model.pages.get) {
    if (page.context !== context) continue
    const { frames, status: state } = yield* page.state.get
    if (state._tag !== "Open") continue
    const top = URL.parse(state.url)
    if (top === null) continue
    open.push({ document: state.document.id, page, chain: [top] })
    const byId = new Map(frames.map((frame) => [frame.id, frame]))
    for (const frame of frames) {
      if (Option.isNone(frame.document)) continue
      const entry = runtime.model.document(frame.document.value)
      if (Option.isNone(entry)) continue
      const url = URL.parse((yield* entry.value.state.get).url)
      if (url === null) continue
      // The URLs of the frames above it, up to the page's
      const chain = [url]
      let parent = frame.parent
      while (parent !== page.id) {
        const above = byId.get(parent)
        const at = above === undefined ? null : URL.parse(above.url)
        if (above === undefined || at === null) break
        chain.unshift(at)
        parent = above.parent
      }
      if (parent === page.id) open.push({ document: frame.document.value, page, chain: [top, ...chain] })
    }
  }
  return open
})

/** One document per origin and partition, of the documents open in the context's pages and frames. */
const sourcesOf = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  context: UserContext.Id,
  hosts: ReadonlyArray<string> | undefined,
  ancestorKeyed: boolean
) {
  const sources = new Map<string, OpenSource>()
  for (const { chain, document, page } of yield* openDocuments(runtime, context)) {
    const source = sourceAt(chain, hosts, ancestorKeyed)
    if (source !== undefined && !sources.has(keyOf(source))) sources.set(keyOf(source), { ...source, document, page })
  }
  return [...sources.values()]
})

/**
 * One source per origin and partition the context's documents committed at, as its history records them, or that a
 * storage state imported into it held: the top of each chain of origins is the partition's top-level origin.
 */
const historyOf = (
  entry: Model.ContextEntry,
  hosts: ReadonlyArray<string> | undefined,
  ancestorKeyed: boolean
): Array<Source> => {
  const sources = new Map<string, Source>()
  for (const chain of histories.get(entry)?.origins.values() ?? []) {
    const urls = chain.map((origin) => URL.parse(origin))
    if (!urls.every(Predicate.isNotNull)) continue
    const source = sourceAt(urls, hosts, ancestorKeyed)
    if (source !== undefined && !sources.has(keyOf(source))) sources.set(keyOf(source), source)
  }
  return [...sources.values()]
}

/**
 * `context.exportStorageState`, narrowed to the state of `hosts` when given (`related`). An origin a document of the
 * context has open is read from that document; one only its history holds, from a page whose documents routes
 * fulfill, unless `history` is false. An origin that holds nothing is left out.
 */
export const exportState = (
  runtime: Runtime.Runtime,
  context: UserContext.UserContext,
  entry: Model.ContextEntry,
  options?: { readonly hosts?: ReadonlyArray<string> | undefined; readonly history?: boolean | undefined }
) =>
  Effect.gen(function*() {
    const operation = "UserContext.exportStorageState"
    const hosts = options?.hosts
    const record = yield* Operation.record
    const { id } = record
    const cookies = yield* runtime.model.adapter.cookies(context.id).pipe(
      Effect.mapError((error) => {
        const mapped = Operation.fromAdapter(error, id, runtime.backend)
        return mapped._tag === "Timeout" ? mapped.error : contextError(
          mapped._tag === "Reason"
            ? mapped.reason
            : new Reason.BackendFailure({
              kind: "Rejected",
              method: operation,
              hint: mapped.error.message
            }),
          id,
          operation
        )
      })
    )
    const origins: Array<typeof StorageState.OriginState.Type> = []
    const keep = (source: Source, text: unknown) =>
      Effect.map(originOf(runtime, source, text, id), (origin) => {
        if (origin.localStorage.length > 0 || origin.indexedDb.length > 0 || origin.opfs !== undefined) {
          origins.push(origin)
        }
      })
    const keyed = yield* ancestorKeyed(runtime)
    const open = yield* sourcesOf(runtime, context.id, hosts, keyed)
    for (const source of open) {
      const text = yield* readDocument(runtime, source.document, source.page, false, id).pipe(
        Effect.map(Option.some),
        // A document that ended since it was listed has nothing to read: its origin is read elsewhere or not at all
        Effect.catchIf((failure) => failure._tag === "Gone", () => Effect.succeedNone),
        Effect.mapError(evaluationFailure(operation, record))
      )
      if (Option.isSome(text)) yield* keep(source, text.value)
    }
    const listed = new Set(open.map(keyOf))
    const past = options?.history === false
      ? []
      : historyOf(entry, hosts, keyed).filter((source) => !listed.has(keyOf(source)))
    if (past.length > 0) {
      yield* withSeedPage(
        context,
        operation,
        id,
        (seed) =>
          Effect.forEach(past, (source, index) =>
            Effect.gen(function*() {
              const read = (failure: unknown) => seedFailure(failure, record, id, operation, "read", source.origin)
              const document = yield* seedDocument(seed, source, {
                path: `export/${index}`,
                chain: source.chain,
                fail: read
              })
              const text = yield* readDocument(runtime, document, seed.entry, true, id).pipe(
                Effect.mapError((failure) => read(failure._tag === "Reason" ? failure.reason : failure))
              )
              yield* keep(source, text)
            }), { discard: true })
      )
    }
    const kept = cookies.map(Storage.fromAdapter).filter((cookie) =>
      hosts === undefined || hosts.some((host) =>
        related(cookie.domain, host) ||
        (cookie.partitionKey._tag === "Partitioned" &&
          related(new URL(cookie.partitionKey.topLevelSite).hostname, host))
      )
    )
    return new StorageState.StorageState({ cookies: kept, origins })
  }).pipe(Operation.named("UserContext.exportStorageState", { attributes: { "browser.context.id": context.id } }))

/** Reads a document's origin's storage, in the library's isolated world, as the page answers it. */
const readDocument = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  document: Target.DocumentId,
  page: Model.PageEntry,
  // Whether the read is one the operation sends, to the seed page, rather than a look at a page that was open
  dispatched: boolean,
  id: Diagnostics.OperationId
) {
  const record = yield* Operation.record
  const realm = yield* Evaluation.documentRealm(
    runtime,
    Option.some(page),
    document,
    yield* Runtime.ownWorld(runtime, Evaluation.isolatedWorld),
    id
  )
  const value = yield* Evaluation.call(runtime, {
    ...(dispatched ? { dispatch: record } : {}),
    realm,
    functionDeclaration: readOrigin.toString(),
    arguments: [],
    result: "value",
    userActivation: false,
    page: Option.some(page),
    at: record.budget.at,
    id
  })
  return yield* Evaluation.fromRemote(value)
})

/** What a page read of a source's storage, as a saved origin. */
const originOf = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  source: Source,
  text: unknown,
  id: Diagnostics.OperationId
) {
  const operation = "UserContext.exportStorageState"
  const answer = yield* Schema.decodeUnknownEffect(ReadAnswer)(text).pipe(
    Effect.mapError((error) =>
      contextError(
        new Reason.BackendFailure({
          kind: "IncompatibleResponse",
          method: operation,
          hint: `${source.origin}: the page's storage didn't read as expected (${error.message})`
        }),
        id,
        operation
      )
    )
  )
  if (answer._tag === "UnreadableFile") {
    return yield* Effect.fail(contextError(
      new Reason.BackendFailure({
        kind: "Rejected",
        method: operation,
        hint: `${source.origin}: reading the private file ${JSON.stringify(answer.path)} failed (${answer.what})`
      }),
      id,
      operation
    ))
  }
  if (answer._tag === "Unencodable") {
    return yield* Effect.fail(contextError(
      new Reason.Unsupported({
        capability: "storageState.indexedDbValue",
        backend: runtime.backend,
        hint: `${source.origin}, database ${JSON.stringify(answer.database)}, store ${
          JSON.stringify(answer.store)
        }: ${answer.what} can't be saved`
      }),
      id,
      operation
    ))
  }
  const origin: typeof StorageState.OriginState.Type = {
    origin: Url.Origin.make(source.origin),
    partition: source.partition,
    // Where the partition's key is an origin, as stock WebKit's is, the restore needs it
    ...(source.partition._tag === "Partitioned" ? { topLevelOrigin: Url.Origin.make(source.topLevelOrigin) } : {}),
    localStorage: answer.read.local.map(([key, value]) => [key, Redacted.make(value)] as const),
    indexedDb: answer.read.indexedDb.map((database) => ({
      name: database.name,
      version: database.version,
      stores: database.stores.map((store) => ({
        name: store.name,
        keyPath: Option.fromNullishOr(store.keyPath),
        autoIncrement: store.autoIncrement,
        indexes: store.indexes,
        records: store.records.map((record) => ({ key: record.key, value: Redacted.make(record.value) }))
      }))
    })),
    ...(answer.read.files.length > 0
      ? { opfs: yield* Effect.forEach(answer.read.files, opfsEntry(source, id)) }
      : {})
  }
  return origin
})

/** A private file system entry as the page read it, as a saved one: a file's base64 decoded. */
const opfsEntry =
  (source: Source, id: Diagnostics.OperationId) =>
  (
    entry: Read["files"][number]
  ): Effect.Effect<typeof StorageState.OpfsEntry.Type, UserContext.UserContextError> => {
    if (entry.data === null) return Effect.succeed({ _tag: "Directory", path: entry.path })
    const decoded = Encoding.decode(entry.data)
    return decoded._tag === "Success"
      ? Effect.succeed({ _tag: "File", path: entry.path, data: Redacted.make(decoded.success) })
      : Effect.fail(contextError(
        new Reason.BackendFailure({
          kind: "IncompatibleResponse",
          method: "UserContext.exportStorageState",
          hint: `${source.origin}: the page's file ${JSON.stringify(entry.path)} didn't read as base64`
        }),
        id,
        "UserContext.exportStorageState"
      ))
  }

// ── Import ────────────────────────────────────────────────────────────────────────────────────────────────

/** Where a context's storage state is written from: a document the route fulfills. */
const seedPath = "/__strider_storage_state__"
/** Matches every origin's seed URL on a seed page without resolving against the context's `baseURL`. */
const seedRoutePattern = new RegExp(`^https?://[^/]+${seedPath}/`)
const normalizeUrl = (url: string): string => URL.parse(url)?.href ?? url

/**
 * The partitions a backend can't set: those of partitioned cookies where `cookies.partitioned` is unsupported, those
 * with a cross-site ancestor where `cookies.partitioned.crossSiteAncestor` is, and an origin's partition on its own
 * site where `storageState.partitioned.crossSiteAncestor` is, since the backend keys that storage as the site's own.
 * Checked before the context is created, so nothing is applied partly.
 */
export const unsupportedPartitions = (runtime: Runtime.Runtime, state: StorageState.StorageState) =>
  Effect.map(SubscriptionRef.get(runtime.model.adapter.capabilities), (capabilities) => {
    const lacks = (name: string) =>
      capabilities.entries.some((each) => each.name === name && each.status === "unsupported")
    const partitions = lacks("cookies.partitioned")
    const ancestors = lacks("cookies.partitioned.crossSiteAncestor")
    const sameSite = lacks("storageState.partitioned.crossSiteAncestor")
    return [
      ...new Set([
        ...state.cookies.flatMap((cookie) =>
          cookie.partitionKey._tag === "Partitioned" &&
            (partitions || (ancestors && Option.getOrElse(cookie.partitionKey.crossSiteAncestor, () => false)))
            ? [cookie.partitionKey.topLevelSite]
            : []
        ),
        ...state.origins.flatMap((origin) => {
          const url = URL.parse(origin.origin)
          return sameSite && origin.partition._tag === "Partitioned" && url !== null &&
              siteOf(url) === origin.partition.topLevelSite
            ? [origin.partition.topLevelSite]
            : []
        })
      ])
    ]
  })

/**
 * Whether an origin is potentially trustworthy, as the Secure Contexts spec defines it: HTTPS, or a loopback host.
 * Only a document at one is a secure context, which a private file system needs.
 */
const trustworthy = (origin: string): boolean => {
  const url = URL.parse(origin)
  if (url === null) return false
  if (url.protocol === "https:" || url.protocol === "wss:") return true
  if (url.protocol !== "http:" && url.protocol !== "ws:") return false
  return loopback(url)
}

/** Whether a URL's host is a loopback one. */
const loopback = (url: URL): boolean => {
  // `localhost.` and `*.localhost.` are loopback too: a trailing dot names the same host
  const host = url.hostname.toLowerCase().replace(/\.$/, "")
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) ||
    host === "[::1]"
}

/**
 * Fails with `Unsupported` where the state has private files the backend can't write: where it has no private file
 * system (`storageState.opfs`), or for an origin, or the top-level origin a partitioned one is written under, that
 * can't be a secure context. Checked before anything is created or changed, so nothing is applied partly.
 */
export const refuseUnsupportedOpfs = (
  runtime: Runtime.Runtime,
  state: StorageState.StorageState,
  id: Diagnostics.OperationId,
  operation: string
) =>
  Effect.flatMap(SubscriptionRef.get(runtime.model.adapter.capabilities), (capabilities) => {
    const refuse = (hint: string) =>
      Effect.fail(contextError(
        new Reason.Unsupported({ capability: "storageState.opfs", backend: runtime.backend, hint }),
        id,
        operation
      ))
    const withFiles = state.origins.filter((origin) => (origin.opfs?.length ?? 0) > 0)
    if (withFiles.length === 0) return Effect.void
    const entry = capabilities.entries.find((each) => each.name === "storageState.opfs")
    if (entry?.status === "unsupported") {
      return refuse(
        `${runtime.backend} has no origin-private file system to restore the files of ${
          withFiles.map((origin) => origin.origin).join(", ")
        }`
      )
    }
    const insecure = [...new Set(withFiles.flatMap((origin) => chainOf(origin).filter((part) => !trustworthy(part))))]
    return insecure.length === 0 ? Effect.void : refuse(
      `Private files can be written only in a secure context: ${insecure.join(", ")} isn't HTTPS or a loopback host`
    )
  })

/**
 * Fails with `Unsupported` where the state has a cookie with an empty name and the backend can't set one
 * (`cookies.nameless`). Checked before anything is created or changed, so nothing is applied partly.
 */
export const refuseNamelessCookies = (
  runtime: Runtime.Runtime,
  state: StorageState.StorageState,
  id: Diagnostics.OperationId,
  operation: string
) =>
  Effect.flatMap(SubscriptionRef.get(runtime.model.adapter.capabilities), (capabilities) => {
    const nameless = state.cookies.filter((cookie) => cookie.name === "")
    if (nameless.length === 0) return Effect.void
    const entry = capabilities.entries.find((each) => each.name === "cookies.nameless")
    if (entry === undefined || entry.status !== "unsupported") return Effect.void
    return Effect.fail(contextError(
      new Reason.Unsupported({
        capability: "cookies.nameless",
        backend: runtime.backend,
        hint: `${entry.limitations.join("; ") || `${runtime.backend} can't set a cookie with an empty name`}: ${
          [...new Set(nameless.map((cookie) => `${cookie.domain}${cookie.path}`))].join(", ")
        } has one`
      }),
      id,
      operation
    ))
  })

/**
 * Fails with `InvalidInput` where the state has a cookie a browser refuses: a `SameSite=None`, `__Secure-` or
 * partitioned cookie that isn't `Secure`, or a `__Host-` cookie that isn't `Secure`, has a leading-dot domain, or has a
 * path other than `/`. Checked before anything is created or changed, and before any capability check, so every
 * backend refuses the same state the same way and nothing is applied partly.
 */
export const refuseBrokenCookies = (
  state: StorageState.StorageState,
  id: Diagnostics.OperationId,
  operation: string
) => {
  const broken = state.cookies.flatMap((cookie) => {
    const rule = Storage.brokenRule({
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      sameSite: Option.getOrUndefined(cookie.sameSite),
      partitioned: cookie.partitionKey._tag === "Partitioned"
    })
    return rule === undefined ? [] : [`${cookie.name} at ${cookie.domain}${cookie.path} (${rule.rule})`]
  })
  if (broken.length === 0) return Effect.void
  return Effect.fail(contextError(
    new Reason.InvalidInput({
      input: "storageState",
      expected: "cookies a browser stores",
      hint: `Browsers refuse these cookies: ${[...new Set(broken)].join(", ")}`
    }),
    id,
    operation
  ))
}

/** The data `writeOrigin` takes, from a saved origin. */
const toRead = (origin: typeof StorageState.OriginState.Type): Read => ({
  local: origin.localStorage.map(([key, value]) => [key, Redacted.value(value)] as const),
  indexedDb: origin.indexedDb.map((database) => ({
    name: database.name,
    version: database.version,
    stores: database.stores.map((store) => ({
      name: store.name,
      keyPath: Option.getOrNull(store.keyPath),
      autoIncrement: store.autoIncrement,
      indexes: store.indexes,
      records: store.records.map((record) => ({ key: record.key, value: Redacted.value(record.value) }))
    }))
  })),
  files: (origin.opfs ?? []).map((entry) =>
    entry._tag === "Directory"
      ? { path: entry.path, data: null }
      : { path: entry.path, data: Encoding.encode(Redacted.value(entry.data)) }
  )
})

/** A page's, route's or target's failure in the context's own setup, as a context's: a target that went, as BackendFailure. */
const setupFailure =
  (operation: string, id: Diagnostics.OperationId) =>
  (
    error: Route.RouteError | Page.PageError | Target.TargetGone | Deadline.Timeout
  ): UserContext.UserContextError | Deadline.Timeout =>
    Deadline.isTimeout(error)
      ? error
      : contextError(asReason(Target.isTargetGone(error) ? error : error.reason, operation), id, operation)

/** A seed page's failure to reach or evaluate an origin: the deadline is the operation's Timeout; anything else fails it. */
const seedFailure = (
  failure: unknown,
  record: Operation.Record,
  id: Diagnostics.OperationId,
  operation: string,
  verb: "read" | "write",
  origin: string
) =>
  Deadline.isTimeout(failure)
    ? failure
    : Predicate.isTagged(failure, "Deadline")
    ? record.timeout(Option.some(`The page didn't ${verb} ${origin}'s storage before the deadline`))
    : contextError(
      new Reason.BackendFailure({
        kind: "Rejected",
        method: operation,
        hint: `${verb === "read" ? "Reading" : "Writing"} ${origin}'s storage failed: ${
          String((failure as { message?: string }).message ?? failure)
        }`
      }),
      id,
      operation
    )

/** A hidden seed page and its single route's normalized-URL HTML response table. */
interface SeedPage {
  readonly page: Page.Page
  readonly entry: Model.PageEntry
  readonly responses: Map<string, string>
}

/**
 * Runs `use` with a new page of the context, backed by one page-scoped `seedRoutePattern` route that fulfills URLs
 * registered in `responses` and falls through otherwise, and closes the page before it returns.
 */
const withSeedPage = <A, E>(
  context: UserContext.UserContext,
  operation: string,
  id: Diagnostics.OperationId,
  use: (seed: SeedPage) => Effect.Effect<A, E, Scope.Scope>
) =>
  Effect.acquireUseRelease(Scope.make(), (scope) =>
    Effect.gen(function*() {
      const page = yield* context.newPage.pipe(Effect.mapError(setupFailure(operation, id)))
      const { entry } = Handles.page(page)
      seedPages.add(entry)
      const responses = new Map<string, string>()
      yield* page.route(seedRoutePattern, ({ request }) => {
        const body = responses.get(normalizeUrl(request.url))
        return body === undefined
          ? Route.fallthrough
          : Route.fulfill(HttpServerResponse.text(body, { contentType: "text/html" }))
      }).pipe(Effect.mapError(setupFailure(operation, id)))
      const result = yield* use({ page, entry, responses })
      // Closed and confirmed before it returns: Firefox fails a tab created while one closes (QUIRKS.md)
      yield* page.close().pipe(
        Effect.mapError((error) =>
          Deadline.isTimeout(error) ? error : contextError(asReason(error, operation), id, operation)
        )
      )
      return result
    }).pipe(Scope.provide(scope)), (scope) => Scope.close(scope, Exit.void).pipe(Operation.detached))

type SeedLeaf =
  | { readonly _tag: "Found"; readonly document: Target.DocumentId }
  | { readonly _tag: "Closed" }

/**
 * Resolves the committed leaf document of a partitioned seed chain from `entry.state.frames`, walking by `parent`
 * and normalized `url` and requiring `Option.isSome(frame.document)` and no pending navigation on the leaf or its
 * ancestors.
 */
const seedLeafIn = (
  entry: Model.PageEntry,
  state: Model.PageState,
  normalizedUrls: ReadonlyArray<string>
): SeedLeaf | undefined => {
  if (state.status._tag !== "Open") return { _tag: "Closed" }
  if (normalizeUrl(state.status.url) !== normalizedUrls[0]) return undefined
  let parents: Array<Target.NavigableId> = [entry.id]
  for (let depth = 1; depth < normalizedUrls.length; depth++) {
    const targetUrl = normalizedUrls[depth]!
    const isLeaf = depth === normalizedUrls.length - 1
    const next: Array<Target.NavigableId> = []
    for (const frame of state.frames) {
      if (!parents.includes(frame.parent) || normalizeUrl(frame.url) !== targetUrl) continue
      if (isLeaf) {
        if (Option.isSome(frame.document) && Model.pendingNavigation(state, entry.id, frame.id) === undefined) {
          return { _tag: "Found", document: frame.document.value }
        }
      } else if (Option.isSome(frame.document)) {
        next.push(frame.id)
      }
    }
    if (next.length === 0) return undefined
    parents = next
  }
  return undefined
}

/**
 * The failure of a seed page whose top-level document loaded at another origin than `requested`'s, as when Chromium's
 * HTTPS-Upgrades loads a public host's `http:` URL over HTTPS: its storage is another origin's, so the seed fails
 * rather than writing or reading it. `undefined` when the page is closed or at the requested origin.
 */
const elsewhere = (state: Model.PageState, requested: string): Error | undefined => {
  if (state.status._tag !== "Open") return undefined
  const actual = state.status.url
  if (URL.parse(actual)?.origin === URL.parse(requested)?.origin) return undefined
  return new Error(
    `the page asked for ${requested} loaded ${actual}, another origin, so its storage isn't the requested origin's`
  )
}

/**
 * Navigates a seed page to a document of `origin`, which the seed page's single route fulfills, and returns it: the
 * origin itself, or for a partition the last of frames nested down a chain of ancestor origins (resolved directly
 * from `entry.state.frames` without running the page query engine).
 */
const seedDocument = Effect.fnUntraced(function*<E>(
  seed: SeedPage,
  origin: {
    readonly origin: string
    readonly partition: CookieJar.PartitionKey
    readonly topLevelOrigin?: string | undefined
  },
  options: {
    readonly path: string
    readonly chain?: ReadonlyArray<string> | undefined
    readonly fail: (failure: unknown) => E
  }
) {
  const { budget } = yield* Operation.record
  const { entry, page, responses } = seed
  const { fail, path } = options
  const chain = options.chain ?? chainOf(origin)
  responses.clear()
  return yield* Effect.gen(function*() {
    if (chain !== undefined && chain.length > 1) {
      const urls = chain.map((ancestor, depth) => `${ancestor}${seedPath}/${path}/ancestor/${depth}`)
      const normalizedUrls = urls.map(normalizeUrl)
      for (let depth = 0; depth < urls.length; depth++) {
        const child = urls[depth + 1]
        responses.set(
          normalizedUrls[depth]!,
          child === undefined
            ? "<!DOCTYPE html><title>storage state</title>"
            : `<!DOCTYPE html><iframe src="${child}"></iframe>`
        )
      }
      yield* page.goto(urls[0]!, { waitUntil: "load" }).pipe(Effect.mapError(fail))
      const landed = elsewhere(entry.state.getUnsafe(), urls[0]!)
      if (landed !== undefined) return yield* Effect.fail(fail(landed))
      const immediate = seedLeafIn(entry, entry.state.getUnsafe(), normalizedUrls)
      const resolved = immediate !== undefined
        ? Option.some(immediate)
        : yield* entry.state.changes.pipe(
          Stream.map((state) => seedLeafIn(entry, state, normalizedUrls)),
          Stream.filter(Predicate.isNotUndefined),
          Stream.runHead,
          Effect.map(Option.getOrElse((): SeedLeaf => ({ _tag: "Closed" }))),
          BrowserClock.until(budget.at)
        )
      if (Option.isNone(resolved)) return yield* Effect.fail(fail({ _tag: "Deadline" }))
      if (resolved.value._tag === "Closed") return yield* Effect.fail(fail(new Error("the page closed")))
      return resolved.value.document
    }
    const seedUrl = `${origin.origin}${seedPath}/${path}`
    responses.set(normalizeUrl(seedUrl), "<!DOCTYPE html><title>storage state</title>")
    yield* page.goto(seedUrl, { waitUntil: "load" }).pipe(Effect.mapError(fail))
    const current = yield* entry.state.get
    const state = current.status
    if (state._tag !== "Open") return yield* Effect.fail(fail(new Error("the page closed")))
    const landed = elsewhere(current, seedUrl)
    if (landed !== undefined) return yield* Effect.fail(fail(landed))
    return state.document.id
  }).pipe(Effect.ensuring(Effect.sync(() => responses.clear())))
})

/**
 * Writes a storage state into a new context, before its first page: the cookies, then each origin's storage from
 * a page of the context whose documents its single route fulfills.
 */
export const applyState = (
  runtime: Runtime.Runtime,
  context: UserContext.UserContext,
  state: StorageState.StorageState,
  id: Diagnostics.OperationId,
  replacement?: {
    readonly chains: ReadonlyArray<ReadonlyArray<string>>
    readonly phase: "clear" | "write"
    readonly seed?: SeedPage | undefined
  } | undefined
) =>
  Effect.gen(function*() {
    const operation = replacement === undefined ? "Browser.newContext" : "UserContext.setStorageState"
    const record = yield* Operation.record
    const budget = record.budget
    const adapterFailure = (error: Parameters<typeof Operation.fromAdapter>[0]) => {
      const mapped = Operation.fromAdapter(error, id, runtime.backend)
      if (mapped._tag === "Timeout") return mapped.error
      return contextError(
        mapped._tag === "Reason"
          ? mapped.reason
          : new Reason.BackendFailure({
            kind: "Rejected",
            method: operation,
            hint: mapped.error.message
          }),
        id,
        operation
      )
    }
    if (state.cookies.length > 0) {
      yield* runtime.model.adapter.setCookies(context.id, state.cookies.map(Storage.toAdapter)).pipe(
        Effect.mapError(adapterFailure)
      )
    }
    const origins = replacement === undefined
      ? state.origins.filter((origin) =>
        origin.localStorage.length > 0 || origin.indexedDb.length > 0 || (origin.opfs?.length ?? 0) > 0
      )
      : state.origins
    if (origins.length === 0) return
    const run = Effect.fnUntraced(function*(seed: SeedPage) {
      for (const [index, origin] of origins.entries()) {
        const write = (failure: unknown) => seedFailure(failure, record, id, operation, "write", origin.origin)
        const data = JSON.stringify(toRead(origin))
        const document = yield* seedDocument(
          seed,
          origin,
          {
            path: replacement === undefined ? `${index}` : `${replacement.phase}/${index}`,
            chain: replacement?.chains[index],
            fail: write
          }
        )
        yield* Effect.gen(function*() {
          const realm = yield* Evaluation.documentRealm(
            runtime,
            Option.some(seed.entry),
            document,
            yield* Runtime.ownWorld(runtime, Evaluation.isolatedWorld),
            id
          )
          if (replacement?.phase === "clear") {
            yield* Evaluation.call(runtime, {
              dispatch: record,
              realm,
              functionDeclaration: clearOrigin.toString(),
              arguments: [],
              result: "value",
              userActivation: false,
              page: Option.some(seed.entry),
              at: budget.at,
              id
            })
          }
          if (replacement?.phase !== "clear") {
            yield* Evaluation.call(runtime, {
              dispatch: record,
              realm,
              functionDeclaration: writeOrigin.toString(),
              arguments: [{ _tag: "Value", value: { type: "string", value: data } }],
              result: "value",
              userActivation: false,
              page: Option.some(seed.entry),
              at: budget.at,
              id
            })
          }
        }).pipe(Effect.mapError((failure) => write(failure._tag === "Reason" ? failure.reason : failure)))
        yield* Effect.annotateCurrentSpan(`browser.storage_state.origin.${index}`, origin.origin)
      }
    })
    if (replacement?.seed !== undefined) yield* run(replacement.seed)
    else yield* withSeedPage(context, operation, id, run)
  }).pipe(Operation.named("StorageState.apply", { attributes: { "browser.context.id": context.id } }))

/** A page's or route's failure reason, as a context's. */
const asReason = (reason: { readonly _tag: string; readonly message: string }, operation: string) =>
  reason._tag === "InvalidInput" || reason._tag === "NotPermitted" || reason._tag === "Unsupported" ||
    reason._tag === "BackendFailure"
    ? reason as UserContext.UserContextErrorReason
    : new Reason.BackendFailure({ kind: "Rejected", method: operation, hint: reason.message })

/** Deletes origin data without silently leaving blocked databases behind. Evaluated in the browser. */
export async function clearOrigin(): Promise<void> {
  for (const database of await indexedDB.databases()) {
    if (database.name === undefined) continue
    await new Promise<void>((resolve, reject) => {
      const deletion = indexedDB.deleteDatabase(database.name!)
      deletion.onsuccess = () => resolve()
      deletion.onerror = () => reject(deletion.error)
      deletion.onblocked = () =>
        reject(new Error("IndexedDB deletion is blocked by an open connection; it may complete later"))
    })
  }
  localStorage.clear()
  const storage = navigator.storage as StorageManager & { getDirectory?: () => Promise<FileSystemDirectoryHandle> }
  if (isSecureContext && storage?.getDirectory !== undefined) {
    const directory = await storage.getDirectory()
    // Firefox Xrays do not expose Symbol.asyncIterator; drive the WebIDL iterator directly.
    const iterator = (directory as FileSystemDirectoryHandle & { keys: () => AsyncIterator<string> }).keys()
    while (true) {
      const entry = await iterator.next()
      if (entry.done) break
      await directory.removeEntry(entry.value, { recursive: true })
    }
  }
}

/**
 * Every origin a context's documents committed at, or a storage state imported into it held, each as the chain of
 * origins from its top-level one, and every host its cookies were set for.
 */
interface History {
  readonly origins: Map<string, ReadonlyArray<string>>
  readonly cookieOrigins: Set<string>
  unsupportedHistory: boolean
  /** Whether `setStorageState` may replace the context's storage: it was created with `storageStateTracking`. */
  readonly replaceable: boolean
  /** The scopes it is recorded for, each a creation or a control of the context: the last to close ends it. */
  holders: number
  /** The scope its observer runs in, which lasts as long as the history, not the scope that started it. */
  readonly observing: Scope.Closeable
}
const histories = new WeakMap<Model.ContextEntry, History>()
/**
 * The pages storage state opens to read and write origins, whose documents routes fulfill: what they reach is
 * already in the history or holds nothing, so neither their routed ancestors nor their requests are recorded.
 */
const seedPages = new WeakSet<Model.PageEntry>()
/** Serializes the scopes acquiring a context's history, so concurrent controls find or create the same one. */
const acquiring = new WeakMap<Model.ContextEntry, Semaphore.Semaphore>()
const acquiringLock = (entry: Model.ContextEntry) => {
  let lock = acquiring.get(entry)
  if (lock === undefined) acquiring.set(entry, lock = Semaphore.makeUnsafe(1))
  return lock
}

/** A native partition is reproduced by its ancestor origins, including their ports and cross-site ancestors. */
const remember = (history: History, chain: ReadonlyArray<string>) => {
  const leaf = chain[chain.length - 1]
  if (leaf === undefined || URL.parse(leaf) === null) return
  if (!chain.every((origin) => /^https?:\/\//.test(origin))) {
    history.unsupportedHistory = true
    return
  }
  history.origins.set(JSON.stringify(chain), chain)
  // Storage-access grants can expose the first-party area from a partitioned frame.
  const firstParty = [chain[chain.length - 1]!]
  history.origins.set(JSON.stringify(firstParty), firstParty)
}

const rememberCookie = (history: History, domain: string) => {
  const raw = domain.replace(/^\./, "")
  let host = URL.parse(`https://${raw}`)?.hostname ?? raw.toLowerCase()
  while (host !== "") {
    history.cookieOrigins.add(`https://${host}`)
    // Domain cookies can be set on parent domains. IP addresses have no parent domain.
    if (/^[\d.]+$/.test(host) || host.startsWith("[")) break
    const dot = host.indexOf(".")
    if (dot < 0) break
    host = host.slice(dot + 1)
  }
}
const rememberCookieUrl = (history: History, origin: string) => {
  const url = URL.parse(origin)
  if (url !== null && (url.protocol === "http:" || url.protocol === "https:")) {
    rememberCookie(history, url.hostname)
  }
}

/** Cookie domains set explicitly need no document or network request to create their cookies. */
export const cookieRecorder = (entry: Model.ContextEntry): ((cookie: Adapter.Cookie) => void) | undefined => {
  const history = histories.get(entry)
  return history === undefined ? undefined : (cookie) => rememberCookie(history, cookie.domain)
}

/**
 * The origins of the documents that reach a saved origin's partition, from the page's down: a partition on the
 * top-level site itself is reached below a frame on another site, which a route fulfills. That frame is a loopback
 * host under a loopback page and a reserved `.example` host under any other, so a public page never frames a local
 * one.
 */
const chainOf = (origin: {
  readonly origin: string
  readonly partition: CookieJar.PartitionKey
  readonly topLevelOrigin?: string | undefined
}): ReadonlyArray<string> => {
  if (origin.partition._tag === "Unpartitioned") return [origin.origin]
  const top = origin.topLevelOrigin ?? origin.partition.topLevelSite
  const url = URL.parse(origin.origin)
  if (url === null || siteOf(url) !== origin.partition.topLevelSite) return [top, origin.origin]
  const site = origin.partition.topLevelSite
  const across = new URL(top)
  const hosts = loopback(across) ? ["127.0.0.1", "localhost"] : ["storage-state.example", "storage-state-2.example"]
  across.hostname = hosts.find((host) => siteOf(new URL(`${url.protocol}//${host}`)) !== site)!
  return [top, across.origin, origin.origin]
}

/**
 * Records a context's history for the scope, seeded with the state imported into it and the documents it has open:
 * from its creation for a context the connection creates, before import and its first page, or from when control
 * of it begins. A history already recorded is kept until the last scope it is recorded for closes.
 */
export const track = Effect.fnUntraced(
  function*(
    runtime: Runtime.Runtime,
    entry: Model.ContextEntry,
    options: { readonly state?: StorageState.StorageState | undefined; readonly replaceable: boolean }
  ) {
    const lock = acquiringLock(entry)
    const scope = yield* Scope.Scope
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const known = histories.get(entry)
        const history: History = known ?? {
          origins: new Map(),
          cookieOrigins: new Set(),
          unsupportedHistory: false,
          replaceable: options.replaceable,
          holders: 0,
          observing: Scope.makeUnsafe()
        }
        history.holders++
        if (known === undefined) histories.set(entry, history)
        // Whichever scope closes last, the first or one that joined it, ends the history and its observer
        yield* Scope.addFinalizer(
          scope,
          Effect.suspend(() => {
            if (--history.holders > 0) return Effect.void
            if (histories.get(entry) === history) histories.delete(entry)
            return Scope.close(history.observing, Exit.void)
          })
        )
        for (const origin of options.state?.origins ?? []) remember(history, chainOf(origin))
        for (const cookie of options.state?.cookies ?? []) rememberCookie(history, cookie.domain)
        if (known !== undefined) return
        yield* restore(
          Effect.gen(function*() {
            yield* runtime.model.observeStorageSources(entry, (origins, cookieOnly, page) => {
              if (page !== undefined && seedPages.has(page)) return
              for (const origin of origins) rememberCookieUrl(history, origin)
              if (!cookieOnly) remember(history, origins)
            }).pipe(Scope.provide(history.observing))
            // Documents committed before it observed
            for (const { chain } of yield* openDocuments(runtime, entry.id)) {
              if (chain.some((url) => url.protocol === "about:")) continue
              const origins = chain.map(originOfUrl)
              for (const origin of origins) rememberCookieUrl(history, origin)
              remember(history, origins)
            }
          })
        ).pipe(
          // A history whose observer didn't start isn't one a later control may join
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit) && histories.get(entry) === history) histories.delete(entry)
            })
          )
        )
      })
    ).pipe(lock.withPermits(1))
  }
)

export const replaceState = (
  runtime: Runtime.Runtime,
  context: UserContext.UserContext,
  entry: Model.ContextEntry,
  state: StorageState.StorageState,
  options?: { readonly recovered?: boolean | undefined }
) =>
  Effect.gen(function*() {
    const operation = "UserContext.setStorageState"
    const { id } = yield* Operation.record
    const history = histories.get(entry)
    const refuse = (hint: string) => contextError(new Reason.NotPermitted({ required: "control", hint }), id, operation)
    if (Option.isSome((yield* entry.state.get).closed)) {
      return yield* Effect.fail(refuse("The context is closed"))
    }
    if (history === undefined || !history.replaceable || options?.recovered === true) {
      return yield* Effect.fail(
        refuse(
          options?.recovered === true
            ? "Recovered or reclaimed contexts cannot track prior storage history for replacement"
            : "Create the context with storageStateTracking: true before replacing its storage"
        )
      )
    }
    yield* Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (entry.storageReplacing) return Effect.fail(refuse("Another storage replacement is in progress"))
        entry.storageReplacing = true
        return Effect.void
      }),
      () =>
        Effect.gen(function*() {
          if ((yield* entry.state.get).pages.some(WebAuthn.isHeld)) {
            return yield* Effect.fail(
              refuse("Release acquired virtual authenticators before replacing storage")
            )
          }
          yield* refuseBrokenCookies(state, id, operation)
          if (history.unsupportedHistory) {
            return yield* Effect.fail(contextError(
              new Reason.Unsupported({
                capability: "storageState.history",
                backend: runtime.backend,
                hint: "Visited non-HTTP(S) storage or an opaque ancestor partition cannot be reproduced"
              }),
              id,
              operation
            ))
          }
          yield* refuseUnsupportedOpfs(runtime, state, id, operation)
          yield* refuseNamelessCookies(runtime, state, id, operation)
          const partitions = yield* unsupportedPartitions(runtime, state)
          if (partitions.length > 0) {
            return yield* Effect.fail(
              contextError(
                new StorageState.Incompatible({
                  partitions,
                  hint: "The backend cannot restore these partitions"
                }),
                id,
                operation
              )
            )
          }
          for (const origin of state.origins) {
            if (!chainOf(origin).every((part) => /^https?:\/\//.test(part))) {
              return yield* Effect.fail(contextError(
                new Reason.Unsupported({
                  capability: "storageState.origin",
                  backend: runtime.backend,
                  hint: "Replacement requires HTTP(S) origins and partition ancestors"
                }),
                id,
                operation
              ))
            }
            if (origin.partition._tag === "Partitioned") {
              const site = new URL(origin.partition.topLevelSite)
              const top = new URL(origin.topLevelOrigin ?? origin.partition.topLevelSite)
              const child = new URL(origin.origin)
              const within = (host: string) => host === site.hostname || host.endsWith(`.${site.hostname}`)
              if (
                top.protocol !== site.protocol || !within(top.hostname) ||
                (child.protocol === site.protocol && within(child.hostname) &&
                  !Option.getOrElse(origin.partition.crossSiteAncestor, () => false))
              ) {
                return yield* Effect.fail(contextError(
                  new Reason.Unsupported({
                    capability: "storageState.partition",
                    backend: runtime.backend,
                    hint:
                      "The top-level origin must match its declared site, and a same-site partition needs crossSiteAncestor: true"
                  }),
                  id,
                  operation
                ))
              }
            }
            if (
              origin.partition._tag === "Partitioned" && Option.isSome(origin.partition.crossSiteAncestor) &&
              !origin.partition.crossSiteAncestor.value
            ) {
              return yield* Effect.fail(
                contextError(
                  new Reason.Unsupported({
                    capability: "storageState.partition",
                    backend: runtime.backend,
                    hint: "A partition with crossSiteAncestor: false cannot be reproduced by a cross-site seed frame"
                  }),
                  id,
                  operation
                )
              )
            }
          }
          for (const cookie of state.cookies) rememberCookie(history, cookie.domain)
          const incoming = new Map(state.origins.map((origin) => [JSON.stringify(chainOf(origin)), origin]))
          for (const origin of state.origins) remember(history, chainOf(origin))
          const chains = [...history.origins.values()]
          const origins = chains.map((chain): typeof StorageState.OriginState.Type =>
            incoming.get(JSON.stringify(chain)) ?? {
              origin: Url.Origin.make(chain[chain.length - 1]!),
              partition: { _tag: "Unpartitioned" },
              localStorage: [],
              indexedDb: []
            }
          )
          yield* Effect.gen(function*() {
            const capabilities = yield* SubscriptionRef.get(runtime.model.adapter.capabilities)
            const partialCookies = capabilities.entries.some((entry) =>
              entry.name === "cookies" && entry.status === "partial"
            )
            const clear = (target?: { readonly page: Target.NavigableId }) =>
              runtime.model.adapter.clearCookies(entry.id, target).pipe(Effect.mapError((error) => {
                const mapped = Operation.fromAdapter(error, id, runtime.backend)
                return mapped._tag === "Timeout" ? mapped.error : contextError(
                  new Reason.BackendFailure({
                    kind: "Rejected",
                    method: operation,
                    hint: `Storage replacement may be partial: clearing cookies failed (${error.message})`
                  }),
                  id,
                  operation
                )
              }))
            const run = Effect.fnUntraced(function*(seed?: SeedPage) {
              yield* applyState(runtime, context, new StorageState.StorageState({ cookies: [], origins }), id, {
                chains,
                phase: "clear",
                seed
              })
              if (!partialCookies) yield* clear()
              else if (seed !== undefined) {
                // Stock WebKit deletes all paths for a hostname through Automation; visit every possible cookie host.
                for (const [index, origin] of [...history.cookieOrigins].entries()) {
                  const url = `${origin}${seedPath}/cookies/${index}`
                  seed.responses.clear()
                  seed.responses.set(normalizeUrl(url), "<!DOCTYPE html>")
                  yield* seed.page.goto(url, { waitUntil: "load" }).pipe(
                    Effect.ensuring(Effect.sync(() => seed.responses.clear())),
                    Effect.mapError((error) =>
                      Deadline.isTimeout(error)
                        ? error
                        : contextError(
                          asReason(Target.isTargetGone(error) ? error : error.reason, operation),
                          id,
                          operation
                        )
                    )
                  )
                  yield* clear({ page: seed.page.id })
                }
              }
              yield* applyState(runtime, context, state, id, {
                chains: state.origins.map(chainOf),
                phase: "write",
                seed
              })
            })
            const needsSeedPage = origins.length > 0 || (partialCookies && history.cookieOrigins.size > 0) ||
              state.origins.length > 0
            if (needsSeedPage) yield* withSeedPage(context, operation, id, run)
            else yield* run()
          }).pipe(Effect.mapError((error) =>
            Deadline.isTimeout(error)
              ? error
              : contextError(new StorageState.PartiallyApplied({ hint: error.message }), id, operation)
          ))
        }),
      () =>
        Effect.sync(() => {
          entry.storageReplacing = false
        })
    )
  }).pipe(Operation.named("UserContext.setStorageState", { attributes: { "browser.context.id": entry.id } }))
