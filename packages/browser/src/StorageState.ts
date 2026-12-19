/**
 * A context's saved storage: cookies, `localStorage`, IndexedDB, and origin-private files, for each origin and
 * partition.
 *
 * Export a signed-in context's state with `context.exportStorageState`, save it with the `Json` codec, and start
 * new contexts from it with `UserContext.Options.storageState`. It carries secrets: values are `Redacted` in
 * memory, and `Json` writes them out in full.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Schema from "effect/Schema"
import * as CookieJar from "./CookieJar.ts"
import * as Url from "./Url.ts"

/**
 * Schema for one IndexedDB database's contents.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const IndexedDbDatabase = Schema.Struct({
  name: Schema.String,
  version: Schema.Int,
  stores: Schema.Array(Schema.Struct({
    name: Schema.String,
    /** The store's key path; `None` for out-of-line keys. */
    keyPath: Schema.Option(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    autoIncrement: Schema.Boolean,
    indexes: Schema.Array(Schema.Struct({
      name: Schema.String,
      keyPath: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
      unique: Schema.Boolean,
      multiEntry: Schema.Boolean
    })),
    /**
     * Each record's key and value in Strider's JSON-safe encoding, which keeps a `Date`, `RegExp`, `Map`,
     * `Set`, `ArrayBuffer`, typed array, `bigint`, `undefined`, and the numbers JSON can't write.
     */
    records: Schema.Array(Schema.Struct({
      key: Schema.Unknown,
      value: Schema.Redacted(Schema.Unknown)
    }))
  }))
})

/**
 * Schema for one entry of an origin's private file system (OPFS): a directory, or a file and its bytes.
 *
 * **Details**
 *
 * `path` is relative to the origin's root, its names joined by `/`. An origin's entries are sorted by path, so a
 * directory comes before what it holds; an empty directory is an entry of its own. A file's bytes are `Redacted`
 * in memory, and `Json` writes them as base64.
 *
 * **Example** (Listing the files a saved state carries)
 *
 * ```ts import.meta.vitest
 * import { StorageState } from "@usestrider/browser"
 * import { Redacted } from "effect"
 *
 * const describe = (entry: typeof StorageState.OpfsEntry.Type) =>
 *   entry._tag === "File"
 *     ? `${entry.path}: ${Redacted.value(entry.data).byteLength} bytes`
 *     : `${entry.path}/`
 *
 * const listing = (state: StorageState.StorageState) =>
 *   state.origins.flatMap((origin) => (origin.opfs ?? []).map(describe))
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const OpfsEntry = Schema.Union([
  Schema.TaggedStruct("Directory", { path: Schema.String }),
  Schema.TaggedStruct("File", { path: Schema.String, data: Schema.Redacted(Schema.Uint8Array) })
])

/**
 * Schema for one origin's storage within one partition.
 *
 * **Details**
 *
 * A partitioned origin also has `topLevelOrigin`: the origin of the page it was read under. A restore writes its
 * storage from a frame in a page at that origin, or, in a state saved without one, at `partition`'s site on its
 * default port. WebKit needs it, because it keys a partition by the top-level origin, port included; Chromium
 * and Firefox key it by site.
 *
 * Chromium and Firefox also give a frame on the page's own site a partition of its own when a frame above it is on
 * another site. Such an origin is saved partitioned on its own site, with `crossSiteAncestor` true, and restored
 * from a frame below a frame on another site. Stock WebKit keys that frame's storage as the site's own, so there a
 * state with such a partition fails `newContext` and `setStorageState` with `Incompatible` before anything changes.
 *
 * `opfs` holds the origin's private file system, where it has entries. It is absent for an origin with none, where
 * the page exposes no origin-private file system (such as stock WebKit by default), and in a state saved before
 * Strider carried it.
 *
 * **Example** (Saving an origin with a private file)
 *
 * ```ts import.meta.vitest
 * import { StorageState, Url } from "@usestrider/browser"
 * import { Effect, Redacted, Schema } from "effect"
 *
 * const saved = Schema.encodeEffect(StorageState.Json)(
 *   new StorageState.StorageState({
 *     cookies: [],
 *     origins: [{
 *       origin: Url.Origin.make("https://app.example.com"),
 *       partition: { _tag: "Unpartitioned" },
 *       localStorage: [],
 *       indexedDb: [],
 *       opfs: [
 *         { _tag: "Directory", path: "cache" },
 *         {
 *           _tag: "File",
 *           path: "cache/token",
 *           data: Redacted.make(new TextEncoder().encode("s3cret"))
 *         }
 *       ]
 *     }]
 *   })
 * )
 *
 * const program = Effect.gen(function*() {
 *   const json = yield* saved
 *   yield* Effect.log(json.length)
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const OriginState = Schema.Struct({
  origin: Url.Origin,
  partition: CookieJar.PartitionKey,
  topLevelOrigin: Schema.optionalKey(Url.Origin),
  localStorage: Schema.Array(Schema.Tuple([Schema.String, Schema.Redacted(Schema.String)])),
  indexedDb: Schema.Array(IndexedDbDatabase),
  opfs: Schema.optionalKey(Schema.Array(OpfsEntry))
})

/**
 * A context's saved storage.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export class StorageState extends Schema.Class<StorageState>("@usestrider/browser/StorageState")({
  cookies: Schema.Array(CookieJar.Cookie),
  origins: Schema.Array(OriginState)
}) {}

/**
 * Codec between a `StorageState` and its JSON text, for saving to disk and reading back.
 *
 * **Details**
 *
 * It writes each `Redacted` value in full, through `Schema.toCodecJson`. Effect's default JSON encoding
 * (`Schema.fromJsonString(StorageState)`) writes `"<redacted>"` instead, which suits logs but loses every secret
 * in a saved file.
 *
 * **Example** (Logging in once and reusing the session)
 *
 * ```ts import.meta.vitest
 * import { Browser, Expect, StorageState } from "@usestrider/browser"
 * import { Config, Effect, Schema } from "effect"
 *
 * const loginOnce = Effect.gen(function*() {
 *   const json = yield* Effect.scoped(Effect.gen(function*() {
 *     const page = yield* Browser.newPage()
 *     yield* page.goto("https://app.example.com/login")
 *     yield* page.getByLabel("Email").fill("me@example.com")
 *     yield* page.getByLabel("Password").fill(yield* Config.Redacted("PASSWORD"))
 *     yield* page.getByRole("button", { name: "Sign in" }).click()
 *     yield* page.getByText("Welcome").pipe(Expect.toBeVisible)
 *     const state = yield* page.context.exportStorageState
 *     return yield* Schema.encodeEffect(StorageState.Json)(state)
 *   }))
 *   const storageState = yield* Schema.decodeEffect(StorageState.Json)(json)
 *   return yield* Browser.newPage({ storageState })
 * })
 * ```
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const Json = Schema.fromJsonString(Schema.toCodecJson(StorageState))

/**
 * Reason for a storage state the context can't apply in full, such as partitioned cookies on a backend that
 * can't set them.
 *
 * **Details**
 *
 * Creation refuses before making a context; replacement refuses before changing the existing context's storage.
 *
 * **Example** (Starting signed out when the state doesn't apply)
 *
 * ```ts import.meta.vitest
 * import { Browser, StorageState } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const signedIn = Effect.fn("signedIn")(
 *   function*(storageState: StorageState.StorageState) {
 *     return yield* Browser.newContext({ storageState }).pipe(
 *       Effect.catchReason(
 *         "UserContextError",
 *         "Incompatible",
 *         (reason) =>
 *           Effect.logWarning(`Starting signed out: ${reason.hint}`).pipe(
 *             Effect.andThen(Browser.newContext())
 *           )
 *       )
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class Incompatible extends Schema.Error<Incompatible>("@usestrider/browser/StorageState/Incompatible")({
  _tag: Schema.tag("Incompatible"),
  partitions: Schema.Array(Schema.String),
  hint: Schema.String
}) {
  override get message(): string {
    return `Can't apply ${this.partitions.length} partitions (${this.hint})`
  }
}

/**
 * Reason for a failed storage replacement whose changes may already have begun.
 *
 * **Details**
 *
 * Cookies and origin storage may already have changed; this reason does not confirm that any change occurred.
 * No rollback is attempted; pending IndexedDB deletions
 * may complete later when open connections close. Stop writers and release storage handles before retrying.
 * Deadlines remain `Deadline.Timeout`, and interruption remains interruption; both can also leave partial changes.
 *
 * **Example** (Reporting a partially applied login)
 *
 * ```ts import.meta.vitest
 * import { StorageState, UserContext } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const replace = Effect.fn("replace")(
 *   function*(context: UserContext.UserContext, state: StorageState.StorageState) {
 *     yield* context.setStorageState(state).pipe(
 *       Effect.catchReason(
 *         "UserContextError",
 *         "PartiallyApplied",
 *         (reason) => Effect.logWarning(reason.hint)
 *       )
 *     )
 *   }
 * )
 * ```
 *
 * @stability unstable
 * @category reasons
 * @since 0.1.0
 */
export class PartiallyApplied
  extends Schema.Error<PartiallyApplied>("@usestrider/browser/StorageState/PartiallyApplied")({
    _tag: Schema.tag("PartiallyApplied"),
    hint: Schema.String
  })
{
  override get message(): string {
    return `Storage replacement may be partial; pending database deletions may complete later (${this.hint})`
  }
}
