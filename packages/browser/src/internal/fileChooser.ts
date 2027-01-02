/**
 * The file choosers a page opens (`FileChooser`): the decisions a handler returns, the events, and the handler.
 */
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import type * as Scope from "effect/Scope"
import * as Deadline from "../Deadline.ts"
import type * as Declaration from "../Declaration.ts"
import * as FileChooser from "../FileChooser.ts"
import type * as FileInput from "../FileInput.ts"
import * as Locator from "../Locator.ts"
import type * as Page from "../Page.ts"
import * as Reason from "../Reason.ts"
import type * as Target from "../Target.ts"
import * as Access from "./access.ts"
import type * as Adapter from "./adapter.ts"
import * as EventModule from "./eventModule.ts"
import * as FileInputImpl from "./fileInput.ts"
import * as Filters from "./filters.ts"
import * as Handlers from "./handlers.ts"
import * as Handles from "./handles.ts"
import type * as Model from "./model.ts"
import * as Operation from "./operation.ts"
import type * as Runtime from "./runtime.ts"

const DecisionTypeId = "~@usestrider/browser/FileChooser/Decision"

interface DecisionImpl extends FileChooser.Decision {
  readonly files: ReadonlyArray<FileInput.FileInput> | undefined
}

const decision = (files: ReadonlyArray<FileInput.FileInput> | undefined): Effect.Effect<FileChooser.Decision> => {
  const made: DecisionImpl = { [DecisionTypeId]: DecisionTypeId, files }
  return Effect.succeed(made)
}

const canceled = decision(undefined)

const toFileChooser = (chooser: Model.FileChooserEvent): FileChooser.FileChooser =>
  chooser.multiple ? { _tag: "Multiple" } : { _tag: "Single" }

/**
 * Checks the files before they are chosen, so a selection the chooser can't take fails the handler: a folder by
 * path where the browser takes files only, then, against the chooser's input, a folder for an input without
 * `webkitdirectory`, or files, or more than one folder, for one with it. Where the browser didn't say which input
 * opened the chooser, or at most one file is chosen and no file's kind is known here, the browser decides. A failed
 * read of the input fails the handler.
 */
const fits = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  chooser: Model.FileChooserEvent,
  files: ReadonlyArray<FileInput.FileInput>
) {
  const selected = yield* FileInputImpl.kinds(runtime, files.map(FileInputImpl.source))
  const refused = (reason: FileChooser.FileChooserErrorReason) =>
    new FileChooser.FileChooserError({ reason, diagnostics: Operation.diagnosticsNow() })
  // Local paths go to a launched browser as they are, so a folder is refused where it takes files only
  if (runtime.model.adapter.ownership === "launched") {
    yield* FileInputImpl.refuseFolders(runtime, selected).pipe(Effect.mapError(refused))
  }
  if (Option.isNone(chooser.element) || (selected.length <= 1 && selected.every((kind) => kind === "Unknown"))) return
  // The running operation's record, so its failures carry what it sent; a selection run outside any has its own
  const running = yield* Operation.current
  const record = Option.isSome(running) ? running.value : yield* Operation.start("FileChooser.handle")
  // The deadline in force, which one the handler puts around the selection shortens
  const { at, budget } = yield* Operation.budget
  yield* record.during(
    "resolving",
    FileInputImpl.checkSelection(runtime, chooser.element.value, selected, {
      page: Option.some(page),
      at,
      id: record.id
    }).pipe(Effect.mapError((failure) =>
      failure._tag === "Reason"
        ? refused(failure.reason)
        : failure._tag === "Gone"
        ? failure.error
        : failure.error ?? record.timeout(Option.none(), undefined, budget)
    ))
  )
})

const toPending = (
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  chooser: Model.FileChooserEvent
): FileChooser.Pending => {
  const select = (files: ReadonlyArray<FileInput.FileInput>) =>
    Effect.andThen(fits(runtime, page, chooser, files), decision(files))
  return chooser.multiple
    ? { _tag: "Multiple", select, cancel: canceled }
    : { _tag: "Single", select: (file) => select([file]), cancel: canceled }
}

const isDecision = (u: unknown): u is FileChooser.Decision => Predicate.hasProperty(u, DecisionTypeId)

export const { history, next, stream } = EventModule.make<
  Page.Page,
  FileChooser.Filter,
  Model.FileChooserEvent,
  FileChooser.FileChooser
>({
  name: "FileChooser",
  noun: "a file chooser",
  describe: (filter) =>
    Filters.described([
      filter?.multiple === undefined ? undefined : filter.multiple ? "that takes multiple files" : "that takes one file"
    ]),
  prepare: (target, filter, operation) => {
    const behind = Handles.page(target)
    return Filters.requires(behind.runtime, operation, "fileChooser").pipe(Effect.as({
      channel: behind.entry.events.fileChooser,
      accepts: (entry) => filter?.multiple === undefined || entry.value.multiple === filter.multiple,
      deliver: toFileChooser
    }))
  }
})

export const handle = <E, R>(
  page: Page.Page,
  handler: (chooser: FileChooser.Pending) => Effect.Effect<FileChooser.Decision, E, R>
): Effect.Effect<Declaration.HandlerRegistration, Declaration.DeclarationError | Target.TargetGone, Scope.Scope | R> =>
  Effect.suspend(() => {
    const { entry, grant, runtime } = Handles.page(page)
    return Access.check(grant).pipe(
      Effect.andThen(Handlers.requires(runtime, "FileChooser.handle", "fileChooser")),
      Effect.andThen(Handlers.register({
        page: entry,
        add: (handler) => runtime.model.handleChoosers(entry, handler),
        handler,
        pending: (chooser: Model.FileChooserEvent) => toPending(runtime, entry, chooser),
        scopedDecision: true,
        decision: (
          chosen,
          chooser,
          obligation
        ): Effect.Effect<Adapter.Decision | Handlers.Staged, unknown, Scope.Scope> => {
          if (!isDecision(chosen) || !("files" in chosen)) {
            return Effect.die(
              new Error("FileChooser.handle: the handler returned something that isn't a FileChooser decision")
            )
          }
          const files = (chosen as DecisionImpl).files
          if (files === undefined) return Effect.succeed({ _tag: "Cancel" })
          return Effect.flatMap(
            FileInputImpl.prepare(runtime, files),
            (given): Effect.Effect<Adapter.Decision | Handlers.Staged, unknown, Scope.Scope> =>
              given._tag === "Paths"
                // The browser sets the paths, under the handler's deadline: on Chromium a folder's files arrive
                // only after the command's reply, and the decision waits for them
                ? Effect.succeed<Handlers.Staged>({
                  _tag: "Staged",
                  apply: setPaths(runtime, obligation, given.files)
                })
                // Made files are set on the chooser's input by the page, and the chooser is let go
                : Option.match(chooser.element, {
                  onNone: (): Effect.Effect<Handlers.Staged, unknown> =>
                    Effect.fail(
                      new Reason.Unsupported({
                        capability: "FileChooser.choose with FileInput.local or FileInput.bytes",
                        backend: runtime.backend,
                        hint: "The browser didn't say which input opened the chooser, so files can't be made on it"
                      })
                    ),
                  onSome: (node) =>
                    Effect.map(
                      prepareMade(runtime, entry, node, given.files),
                      (apply): Handlers.Staged => ({ _tag: "Staged", apply })
                    )
                })
          )
        },
        attributes: (chooser) => ({ "browser.file_chooser.multiple": chooser.multiple }),
        noun: () => "file chooser",
        operation: "FileChooser.handle.handled.waitFor",
        name: "FileChooser.handle",
        fallback: "canceling it"
      })),
      Effect.flatMap(Access.track(grant))
    )
  })

const setPaths = (runtime: Runtime.Runtime, obligation: Adapter.ObligationId, files: ReadonlyArray<string>) => {
  const decision: Adapter.Decision = { _tag: "SetFiles", files }
  return runtime.model.adapter.resolve(obligation, decision).pipe(
    Effect.mapError((error) =>
      !Deadline.isTimeout(error) && error.reason._tag === "FileUnreadable"
        ? new Locator.FileUnreadable(error.reason)
        : error
    ),
    Effect.as(decision)
  )
}

const prepareMade = Effect.fnUntraced(function*(
  runtime: Runtime.Runtime,
  page: Model.PageEntry,
  node: Adapter.NodeBinding,
  files: ReadonlyArray<FileInputImpl.TransferFile>
) {
  // Part of the handler's decision: its record and deadline
  const record = yield* Operation.record
  const { at, budget } = yield* Operation.budget
  const mapFailure = (failure: Effect.Error<ReturnType<typeof FileInputImpl.prepareMade>>) =>
    failure._tag === "Gone"
      ? failure.error
      : failure._tag === "Reason"
      ? failure.reason
      : record.timeout(
        Option.some("The page didn't answer before the deadline; the files may have been set"),
        undefined,
        budget
      )
  const apply = yield* record.during(
    "resolving",
    FileInputImpl.prepareMade(runtime, node, files, {
      dispatch: record,
      page: Option.some(page),
      at,
      id: record.id
    }).pipe(Effect.mapError(mapFailure))
  )
  return Effect.andThen(Effect.sync(() => record.markSent()), apply).pipe(
    Effect.mapError(mapFailure),
    Effect.as({ _tag: "Cancel" } satisfies Adapter.Decision as Adapter.Decision)
  )
})

/** A handler that gives a chooser the files, or fails with `FileChooserError` for one it can't. */
export const choose =
  (
    files: FileInput.FileInput | ReadonlyArray<FileInput.FileInput>
  ) =>
  (
    chooser: FileChooser.Pending
  ): Effect.Effect<FileChooser.Decision, FileChooser.FileChooserError | Target.TargetGone | Deadline.Timeout> => {
    const list: ReadonlyArray<FileInput.FileInput> = Array.isArray(files) ? files : [files as FileInput.FileInput]
    if (chooser._tag === "Multiple") return chooser.select(list)
    // No files clears the input, through the same page-side path as an empty multiple selection
    if (list.length === 0) return decision([])
    if (list.length === 1) return chooser.select(list[0]!)
    return Effect.fail(
      new FileChooser.FileChooserError({
        reason: new Reason.InvalidInput({
          input: "files",
          expected: "one file or none, for a chooser that accepts one",
          hint: `${list.length} files were given, so the chooser is canceled rather than given the first`
        }),
        diagnostics: Operation.diagnosticsNow()
      })
    )
  }
