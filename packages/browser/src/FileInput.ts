/**
 * Files to upload or drop, each saying where its bytes come from.
 *
 * `local` reads a file on this machine, `remote` names one on the browser's machine, and `bytes` makes one from
 * data you already have. `setInputFiles`, file choosers, and `drop` take these, never a plain path, because a
 * browser on a remote grid can't read your local paths, and you can't read its. `drop` takes `local` and `bytes`
 * only, and always builds its files in the page.
 *
 * @stability unstable
 * @since 0.1.0
 */
import * as Predicate from "effect/Predicate"
import * as Schema from "effect/Schema"
import type * as FilePath from "./FilePath.ts"
import * as FileInputImpl from "./internal/fileInput.ts"

/**
 * Schema for a file name, such as a download's suggested name.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const FileName = Schema.String.pipe(Schema.brand("~@usestrider/browser/FileInput/FileName"))

/**
 * A file name, without a directory.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type FileName = typeof FileName.Type

/**
 * Schema for a MIME type, such as `text/csv`.
 *
 * @stability unstable
 * @category schemas
 * @since 0.1.0
 */
export const MimeType = Schema.String.pipe(Schema.brand("~@usestrider/browser/FileInput/MimeType"))

/**
 * A MIME type, such as `text/csv`.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export type MimeType = typeof MimeType.Type

const TypeId = "~@usestrider/browser/FileInput"

/**
 * A file to upload, with where its bytes come from.
 *
 * @stability unstable
 * @category models
 * @since 0.1.0
 */
export interface FileInput {
  readonly [TypeId]: typeof TypeId
}

/**
 * Creates a file input from a path on this machine.
 *
 * **Details**
 *
 * A browser Strider launched receives the path directly. Absolute paths need no caller services; relative
 * paths require Effect's `Path` service when building the browser layer. Launching through a container or wrapper
 * with a different file system requires `bytes` instead. Launched stock WebKit uses upload-time creation
 * timestamps instead of preserving disk modification times; attached transfers preserve available stat times.
 *
 * A launched browser's path with no file is `FileUnreadable` naming the path, in `Locator.setInputFiles` and in a
 * file chooser's decision alike, which then cancels the chooser: it is checked on this machine through the captured
 * `FileSystem` before the browser is asked. Without that service the browser decides: Firefox refuses it the same
 * way, while Chromium and stock WebKit put the file on the input and the page's read of it fails.
 *
 * An attached browser receives caller-side contents, read with the captured Effect `FileSystem` and `Path`
 * services. Relative paths resolve against the caller's working directory. The basename and available open-file
 * stat modification time are preserved; absent times use page-side creation time. MIME comes from the extension,
 * with `application/octet-stream` as fallback. Reads fail with `FileUnreadable` in locator operations; chooser
 * failures are reported and cancel the chooser. Transfer uses sequential 64 KiB chunks, with no library size cap;
 * browser storage grows with the files and browser resource limits still apply.
 *
 * Launched local paths may be mixed with `remote`; attached local files may be mixed with `bytes`.
 * Native paths and transferred files cannot be combined in one selection. Stock WebKit currently appends native
 * paths to an existing multiple selection instead of replacing it. Launched stock WebKit refuses native paths, through
 * an input or a file chooser, for an input that keeps another window's prototypes, such as one created in an iframe's
 * document and adopted, with `Unsupported` (`upload.otherWindowInput`); `bytes` work there, and so does an input
 * adopted from a document of the same window. When the page replaces or removes its global `Node`, stock WebKit
 * refuses native paths with `Unsupported` (`upload.replacedNode`) for an input that isn't an `instanceof` the page's
 * current `Node`.
 *
 * A launched browser can take a folder, for an input with `webkitdirectory`, only where the capability
 * `upload.folders` says so (Chromium): Firefox and stock WebKit refuse one, `local` or `remote`, through an input
 * or a file chooser, with `Unsupported` before the input changes. An attached browser is sent files only, so a folder
 * there is `InvalidInput` before anything is read.
 *
 * A selection has to fit the input it is for, and one that doesn't fails with `InvalidInput`, with the
 * selection unchanged and no `input` or `change` event: an input with `webkitdirectory` takes one folder and no files, and an input without it takes files and
 * no folder. A `local` path is checked on this machine, through the captured `FileSystem`; a `remote` path is left
 * to the browser.
 *
 * `Locator.drop` reads a local file on this machine and transfers it in chunks for launched and attached browsers
 * alike, so none of the above about native paths applies to a drop, and its files mix freely with `bytes`.
 *
 * **Gotchas**
 *
 * When Strider launches a WebKitGTK or WPE 2.54.x MiniBrowser, submitting a native `multipart/form-data` form
 * with a file set by path can terminate the web process before the request reaches the server. Both ports include
 * the fix in 2.55.1 ([WebKit bug 330664](https://bugs.webkit.org/show_bug.cgi?id=330664)). Use `FileInput.bytes`
 * when you need to exercise native form submission. If you can send the upload from page code, keep the path-based
 * file and send the form with `fetch` and `FormData`.
 *
 * **Example** (Uploading an avatar)
 *
 * ```ts import.meta.vitest
 * import { FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const upload = Effect.fn("upload")(function*(page: Page.Page) {
 *   yield* page.getByLabel("Avatar").setInputFiles(FileInput.local("./avatar.png"))
 * })
 * ```
 *
 * @see {@link remote} for a file already on the browser's host
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const local = (path: FilePath.Local | string): FileInput => FileInputImpl.make({ _tag: "Local", path })

/**
 * Creates a file input from a path on the browser's host.
 *
 * **Details**
 *
 * The browser is given the path as it is, and reads the file on its own machine. The browser supplies its
 * metadata; the MIME type may be empty. `Locator.drop` can't drop one, since its files are built in the page from
 * bytes the library reads, and fails with `InvalidInput`.
 *
 * **Gotchas**
 *
 * When Strider launches a WebKitGTK or WPE 2.54.x MiniBrowser, submitting a native `multipart/form-data` form
 * with a file set by path can terminate the web process before the request reaches the server. Both ports include
 * the fix in 2.55.1 ([WebKit bug 330664](https://bugs.webkit.org/show_bug.cgi?id=330664)). Use `FileInput.bytes`
 * when you need to exercise native form submission and can supply the contents as bytes. If the file needs to stay
 * on the browser's host, send the form from page code with `fetch` and `FormData`.
 *
 * **Example** (Uploading a file already on the grid)
 *
 * ```ts import.meta.vitest
 * import { FileInput, FilePath, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const uploadFixture = Effect.fn("uploadFixture")(function*(page: Page.Page) {
 *   const avatar = FilePath.Remote.make("/srv/fixtures/avatar.png")
 *   yield* page.getByLabel("Avatar").setInputFiles(FileInput.remote(avatar))
 * })
 * ```
 *
 * @see {@link local} for a file on this machine
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const remote = (path: FilePath.Remote): FileInput => FileInputImpl.make({ _tag: "Remote", path })

/**
 * Creates a file input from bytes in memory.
 *
 * **Details**
 *
 * For an upload, the file is made in the page and set on the input through a `DataTransfer`, with `input` and
 * `change` dispatched as when a user chooses files; for `Locator.drop`, it is made in the page and added to the
 * drop's `DataTransfer`. It keeps its MIME type and needs no file system shared with the
 * browser, so it works with a browser on another machine too. Its modification time is when it is made in the page.
 *
 * **Gotchas**
 *
 * One upload may combine bytes and local files on attached connections. Mixing bytes with launched local paths
 * or remote paths in an upload fails with `InvalidInput`
 * before the selection changes. Multiple files for an input without `multiple`, and any file for an input
 * with `webkitdirectory`, which takes a folder, fail with `InvalidInput` before changing the selection or
 * dispatching events.
 *
 * **Example** (Uploading a generated report)
 *
 * ```ts import.meta.vitest
 * import { FileInput, Page } from "@usestrider/browser"
 * import { Effect } from "effect"
 *
 * const uploadCsv = Effect.fn("uploadCsv")(
 *   function*(page: Page.Page, rows: ReadonlyArray<string>) {
 *     const csv = new TextEncoder().encode(rows.join("\n"))
 *     yield* page.getByLabel("Report").setInputFiles(
 *       FileInput.bytes("report.csv", "text/csv", csv)
 *     )
 *   }
 * )
 * ```
 *
 * @see {@link local} for a file on this machine
 *
 * @stability unstable
 * @category constructors
 * @since 0.1.0
 */
export const bytes = (name: FileName | string, mimeType: MimeType | string, data: Uint8Array): FileInput =>
  FileInputImpl.make({ _tag: "Bytes", name, mimeType, data })

/**
 * Checks whether a value is a `FileInput`.
 *
 * @stability unstable
 * @category guards
 * @since 0.1.0
 */
export const isFileInput = (u: unknown): u is FileInput => Predicate.hasProperty(u, TypeId)
