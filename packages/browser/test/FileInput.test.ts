/** Caller-local files must cross the connection; browser-host paths must stay paths. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, FileChooser, FileInput, FilePath, type Page, type Target } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { vi } from "vitest"
import type * as Adapter from "../src/internal/adapter.ts"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as Evaluation from "../src/internal/evaluation.ts"
import * as Execution from "../src/internal/execution.ts"
import * as Fake from "../src/internal/fake.ts"
import * as Preparation from "../src/internal/fileInput.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Runtime from "../src/internal/runtime.ts"

const document = "upload-document" as Target.DocumentId
const node: Adapter.NodeBinding = { document, binding: "upload-input" }
const routed: Runtime.Routed = { document, hops: [] }

it.live("bounds a native folder chooser's completion wait by its handler deadline", () =>
  Effect.scoped(Effect.gen(function*() {
    let send!: Adapter.Sink
    const entered = yield* Deferred.make<void>()
    const interrupted = yield* Deferred.make<void>()
    const connection = BrowserImpl.layer((sink) => {
      send = sink
      return Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({
          entries: Fake.capabilities.map((entry) =>
            entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
          )
        })
      })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
        ...adapter,
        ownership: "launched",
        resolve: (_obligation, decision) =>
          decision._tag === "SetFiles"
            ? Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
              Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
            )
            : Effect.void
      })))
    })
    yield* Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* FileChooser.handle(page, FileChooser.choose(FileInput.remote(FilePath.Remote.make("/browser/folder"))))
        .pipe(Deadline.withDefaultBudget("200 millis"))
      yield* send({
        _tag: "ObligationOpened",
        obligation: "folder-chooser" as Adapter.ObligationId,
        subject: {
          _tag: "FileChooser",
          navigable: Handles.page(page).entry.id,
          multiple: true,
          element: Option.some(node)
        }
      })
      assert.isTrue(Option.isSome(yield* Deferred.await(entered).pipe(Effect.timeoutOption("3 seconds"))))
      const stopped = yield* Deferred.await(interrupted).pipe(Effect.timeoutOption("3 seconds"))
      assert.isTrue(Option.isSome(stopped), "Native folder completion outlived the handler's 200ms deadline")
    }).pipe(Effect.provide(connection))
  })).pipe(Effect.provide(NodeServices.layer)))

describe("FileInput across a connection", () => {
  for (const ownership of ["launched", "attached"] as const) {
    for (const operation of ["Locator.setInputFiles", "FileChooser.choose"] as const) {
      for (
        const source of [
          "local",
          "bytes",
          "remote",
          "unreadable",
          "stat-failure",
          "read-failure",
          "missing-time",
          "changed-cardinality",
          "missing-services",
          "folder",
          "folder-without-services",
          "mixed",
          "empty",
          "no-element",
          "selection-read-failure"
        ] as const
      ) {
        if (source === "selection-read-failure" && (ownership !== "launched" || operation !== "FileChooser.choose")) {
          continue
        }
        if (source === "folder" && (ownership !== "launched" || operation !== "FileChooser.choose")) continue
        if (
          source === "folder-without-services" && (ownership !== "launched" || operation !== "Locator.setInputFiles")
        ) continue
        it.effect(`${ownership} ${operation}: ${source}`, () =>
          Effect.scoped(Effect.gen(function*() {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), "strider-upload-"))
            yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(directory, { recursive: true, force: true })))
            const file = path.join(directory, "caller.txt")
            const contents = "only on the caller: upload these bytes".repeat(5000)
            fs.writeFileSync(file, contents)
            const paths: Array<string> = []
            const evaluations: Array<Adapter.EvaluationCall> = []
            const decisions: Array<Adapter.Decision> = []
            const released: Array<Adapter.HandleId> = []
            const calls: Array<{ assignment: boolean; dispatched: boolean }> = []
            const evaluate = Evaluation.call
            const observed = vi.spyOn(Evaluation, "call").mockImplementation((runtime, options) => {
              calls.push({
                assignment: /function (commitUpload|uploadAll)/.test(options.functionDeclaration),
                dispatched: options.dispatch !== undefined
              })
              return evaluate(runtime, options)
            })
            yield* Effect.addFinalizer(() => Effect.sync(() => observed.mockRestore()))

            let send!: Adapter.Sink
            const decided = yield* Deferred.make<void>()
            // No shared filesystem is implemented by this peer: paths refer to its own host.
            const connection = BrowserImpl.layer((sink) => {
              send = sink
              return Fake.connect([], {
                info: new Browser.Info(Fake.info),
                capabilities: new Browser.CapabilitySet({
                  entries: [...Fake.capabilities, {
                    name: "upload.folders",
                    status: "unsupported" as const,
                    evidence: "The peer takes files only",
                    limitations: []
                  }].map((entry) =>
                    entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
                  )
                })
              })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
                ...adapter,
                ownership,
                realm: () => Effect.succeed("upload-realm" as Target.RealmId),
                evaluate: (_realm, call) => {
                  // The check of the selection against the input reads it, and answers nothing here
                  if (call.functionDeclaration.includes("element.webkitdirectory ? 2")) {
                    if (source === "selection-read-failure") {
                      return Effect.succeed({
                        _tag: "Exception",
                        exception: { type: "string", value: "The input attributes could not be read" },
                        text: "The input attributes could not be read",
                        stack: Option.none()
                      })
                    }
                    return Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
                  }
                  evaluations.push(call)
                  if (
                    source === "changed-cardinality" && call.functionDeclaration.includes("function commitUpload")
                  ) return Effect.succeed({ _tag: "Value", value: { type: "boolean", value: false } })
                  return Effect.succeed({
                    _tag: "Value",
                    value: call.result === "handle"
                      ? { type: "object", handle: "collector" as Adapter.HandleId }
                      : { type: "undefined" }
                  })
                },
                releaseHandles: (handles) =>
                  Effect.sync(() => {
                    released.push(...handles)
                  }),
                setInputFiles: (_node, files) =>
                  Effect.sync(() => {
                    paths.push(...files)
                  }),
                resolve: Effect.fnUntraced(function*(_obligation, decision) {
                  decisions.push(decision)
                  if (decision._tag === "SetFiles") paths.push(...decision.files)
                  yield* Deferred.succeed(decided, undefined)
                })
              })))
            })
            // Stub only DOM lookup/readiness: keep file preparation and adapter dispatch real.
            const ready = vi.spyOn(Execution.ordinary, "action").mockReturnValue(Effect.succeed({
              routed,
              response: {
                _tag: "Ready",
                element: "upload-input",
                scrolled: false,
                point: null,
                draggable: false,
                checked: null,
                fill: null,
                selected: null
              }
            }))
            const element = vi.spyOn(Runtime, "elementOrNavigating").mockReturnValue(
              Effect.succeed({ _tag: "Found", node, routed })
            )
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                ready.mockRestore()
                element.mockRestore()
              })
            )
            yield* Effect.gen(function*() {
              const page = yield* Browser.newPage()
              if (source === "missing-services" || source === "folder-without-services") {
                Object.assign(Handles.page(page).runtime, { fileSystem: Option.none() })
              }
              if (source === "stat-failure" || source === "read-failure" || source === "missing-time") {
                const runtime = Handles.page(page).runtime
                Object.assign(runtime, {
                  fileSystem: Option.map(runtime.fileSystem, (fs) => ({
                    ...fs,
                    open: (path: string) =>
                      fs.open(path).pipe(Effect.map((file) =>
                        source === "missing-time" ?
                          Object.defineProperty(Object.create(file), "stat", {
                            value: file.stat.pipe(Effect.map((info) => ({ ...info, mtime: Option.none() })))
                          }) :
                          source === "stat-failure"
                          ? Object.defineProperty(Object.create(file), "stat", {
                            value: fs.stat("/nowhere/stat-failure")
                          })
                          : Object.assign(Object.create(file), {
                            readAlloc: (size: number) =>
                              Effect.andThen(fs.stat("/nowhere/read-failure"), file.readAlloc(size))
                          })
                      ))
                  }))
                })
              }
              const unreadable = source === "unreadable" || source === "stat-failure" || source === "read-failure"
              const folder = source === "folder" || source === "folder-without-services"
              const input = folder ? FileInput.local(directory) : source === "bytes" ?
                FileInput.bytes("caller.txt", "text/plain", new TextEncoder().encode(contents)) :
                source === "remote" ?
                FileInput.remote(FilePath.Remote.make(file))
                : source === "unreadable" ?
                FileInput.local(path.join(directory, "missing.txt"))
                : source === "mixed" ?
                [FileInput.local(file), FileInput.remote(FilePath.Remote.make(file))]
                : source === "empty"
                ? []
                : FileInput.local(file)
              // Without a captured FileSystem, a folder can't be told from a file here: the path goes to the adapter,
              // which refuses it at its own boundary
              const failure = ownership === "launched"
                ? source === "folder" || source === "selection-read-failure" || source === "unreadable"
                : source === "missing-services" || unreadable || source === "mixed" ||
                  source === "changed-cardinality" ||
                  (source === "no-element" && operation === "FileChooser.choose")
              if (operation === "Locator.setInputFiles") {
                const action = page.locator("#file").setInputFiles(input)
                if (failure) {
                  const outcome = yield* action.pipe(Effect.exit)
                  if (Exit.isSuccess(outcome)) return assert.fail("Expected refusal before native file dispatch")
                  const error = Option.getOrThrow(Cause.findErrorOption(outcome.cause))
                  assert.strictEqual(error._tag, "LocatorError")
                  if (error._tag === "LocatorError") {
                    assert.strictEqual(
                      error.reason._tag,
                      folder ? "Unsupported" : unreadable ? "FileUnreadable" : "InvalidInput"
                    )
                  }
                } else yield* action
              } else {
                let userScopeClosed = false
                const choose = FileChooser.choose(input)
                const handler = yield* FileChooser.handle(
                  page,
                  Effect.fnUntraced(function*(chooser) {
                    yield* Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        userScopeClosed = true
                      })
                    )
                    return yield* choose(chooser)
                  })
                )
                yield* send({
                  _tag: "ObligationOpened",
                  obligation: "upload-chooser" as Adapter.ObligationId,
                  subject: {
                    _tag: "FileChooser",
                    navigable: Handles.page(page).entry.id,
                    multiple: true,
                    element: source === "no-element" ? Option.none() : Option.some(node)
                  }
                })
                yield* Deferred.await(decided)
                if (source === "selection-read-failure") assert.deepStrictEqual(decisions, [{ _tag: "Cancel" }])
                assert.isFalse(userScopeClosed, "preparation must not close the user handler's registration scope")
                assert.strictEqual(
                  yield* handler.handled,
                  ownership === "attached" && source === "changed-cardinality" ? 1 : failure ? 0 : 1
                )
                if (failure) {
                  assert.deepStrictEqual(decisions, [{ _tag: "Cancel" }])
                }
                yield* handler.remove
              }
              // Chunk transfer, validation and detached disposal must not acknowledge the assignment.
              for (const call of calls) assert.strictEqual(call.dispatched, call.assignment)
              const hasCollector = evaluations.some((call) => call.result === "handle")
              assert.strictEqual(released.length, hasCollector ? 1 : 0)
              if (hasCollector) {
                assert.isTrue(evaluations.some((call) => call.functionDeclaration.includes("function discardUpload")))
              }
              if (failure || source === "empty") {
                assert.deepStrictEqual(paths, [])
                if (failure) {
                  if (!unreadable && source !== "changed-cardinality") assert.deepStrictEqual(evaluations, [])
                } else assert.strictEqual(evaluations.length, 1)
                return
              }
              if (source === "remote" || (ownership === "launched" && source !== "bytes")) {
                assert.deepStrictEqual(
                  paths,
                  source === "mixed"
                    ? [file, file]
                    : source === "folder-without-services"
                    ? [directory]
                    : [file]
                )
                assert.strictEqual(evaluations.length, 0)
              } else {
                assert.notInclude(paths, file, "the caller's path is not a file on the browser host")
                const chunks = evaluations.filter((call) => call.functionDeclaration.includes("function appendChunk"))
                assert.isAbove(chunks.length, 1)
                const decoded = chunks.map((call) => {
                  const value = call.arguments[1]!
                  assert.strictEqual(value._tag, "Value")
                  if (value._tag !== "Value" || value.value.type !== "string") throw new Error("missing chunk")
                  const bytes = Buffer.from(value.value.value, "base64")
                  assert.isAtMost(bytes.length, 64 * 1024)
                  return bytes
                })
                assert.strictEqual(Buffer.concat(decoded).toString(), contents)
                const metadata = evaluations.find((call) =>
                  call.functionDeclaration.includes("function finishFile")
                )!.arguments
                assert.deepStrictEqual(metadata[1], { _tag: "Value", value: { type: "string", value: "caller.txt" } })
                assert.deepStrictEqual(metadata[2], { _tag: "Value", value: { type: "string", value: "text/plain" } })
                if (source === "bytes" || source === "missing-time") {
                  assert.deepStrictEqual(metadata[3], { _tag: "Value", value: { type: "undefined" } })
                } else {
                  const stat = yield* Option.getOrThrow(Handles.page(page).runtime.fileSystem).stat(file)
                  assert.deepStrictEqual(metadata[3], {
                    _tag: "Value",
                    value: { type: "number", value: Option.getOrThrow(stat.mtime).getTime() }
                  })
                }
              }
            }).pipe(Effect.provide(connection))
          })).pipe(Effect.provide(NodeServices.layer)))
      }
    }
  }
})

describe("file preparation", () => {
  const connection = BrowserImpl.layer(
    Fake.connect([], {
      info: new Browser.Info(Fake.info),
      capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
    })
  )
  const run = (test: (runtime: Runtime.Runtime) => Effect.Effect<void, unknown>) =>
    Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      yield* test(Handles.page(page).runtime)
    })).pipe(Effect.provide(Layer.provide(connection, NodeServices.layer)))

  it.effect("keeps launched absolute Local and Remote paths without caller services", () =>
    run((runtime) =>
      Effect.gen(function*() {
        const launched = {
          ...runtime,
          model: { ...runtime.model, adapter: { ...runtime.model.adapter, ownership: "launched" as const } },
          fileSystem: Option.none(),
          path: Option.none()
        }
        const prepared = yield* Preparation.prepare(launched, [
          FileInput.local("/caller/a.txt"),
          FileInput.remote(FilePath.Remote.make("/host/b.txt"))
        ])
        assert.deepStrictEqual(prepared, {
          _tag: "Paths",
          files: ["/caller/a.txt", "/host/b.txt"],
          kinds: ["Unknown", "Unknown"]
        })
        const relative = yield* Preparation.prepare({ ...launched, path: runtime.path }, [
          FileInput.local(path.relative(process.cwd(), import.meta.filename))
        ])
        assert.deepStrictEqual(relative, { _tag: "Paths", files: [import.meta.filename], kinds: ["Unknown"] })
        assert.strictEqual(
          (yield* Preparation.prepare(launched, [FileInput.local("relative.txt")]).pipe(Effect.flip))._tag,
          "InvalidInput"
        )
        const mixed = yield* Preparation.prepare(launched, [
          FileInput.local("/caller/a.txt"),
          FileInput.bytes("b", "text/plain", new Uint8Array())
        ]).pipe(Effect.flip)
        assert.strictEqual(mixed._tag, "InvalidInput")
      })
    ))

  it.effect("resolves relative paths, preserves names and infers MIME alongside bytes", () =>
    run((runtime) =>
      Effect.gen(function*() {
        const file = FileInput.local(path.relative(process.cwd(), import.meta.filename))
        const prepared = yield* Preparation.prepare(runtime, [
          file,
          FileInput.bytes("empty.bin", "x/test", new Uint8Array())
        ])
        assert.strictEqual(prepared._tag, "Made")
        if (prepared._tag !== "Made") return
        assert.strictEqual(prepared.files[0]!.name, "FileInput.test.ts")
        assert.propertyVal(prepared.files[0], "path", import.meta.filename)
        assert.notProperty(prepared.files[0], "data")
        assert.strictEqual(prepared.files[1]!.mimeType, "x/test")
      })
    ))

  it.effect("requires both captured caller services even for absolute local paths", () =>
    run((runtime) =>
      Effect.gen(function*() {
        for (const missing of [{ fileSystem: Option.none() }, { path: Option.none() }]) {
          const failure = yield* Preparation.prepare({ ...runtime, ...missing }, [
            FileInput.local(import.meta.filename)
          ]).pipe(Effect.flip)
          assert.strictEqual(failure._tag, "InvalidInput")
          assert.include(String(failure), "FileSystem and Path")
        }
      })
    ))

  it.effect("reports read failures and rejects remote mixtures before reading", () =>
    run((runtime) =>
      Effect.gen(function*() {
        const missing = FileInput.local("/nowhere/upload-file.txt")
        for (const file of [missing, FileInput.bytes("a", "text/plain", new Uint8Array())]) {
          const mixed = yield* Preparation.prepare(runtime, [
            file,
            FileInput.remote(FilePath.Remote.make("/remote/file"))
          ]).pipe(Effect.flip)
          assert.strictEqual(mixed._tag, "InvalidInput")
        }
        const empty = yield* Preparation.prepare({ ...runtime, fileSystem: Option.none(), path: Option.none() }, [])
        assert.deepStrictEqual(empty, { _tag: "Made", files: [], kinds: [] })
      })
    ))

  it.effect("refuses a folder in a transferred selection before reading", () =>
    run((runtime) =>
      Effect.gen(function*() {
        const failure = yield* Preparation.prepare(runtime, [FileInput.local(path.dirname(import.meta.filename))]).pipe(
          Effect.flip
        )
        assert.strictEqual(failure._tag, "InvalidInput")
      })
    ))

  it.effect("classifies resolved local paths consistently for launched and attached selections", () =>
    run((runtime) =>
      Effect.gen(function*() {
        const relative = path.relative(process.cwd(), import.meta.filename)
        const relativeFile = `${relative}/../${path.basename(import.meta.filename)}`
        const absoluteFile = `${import.meta.filename}/../${path.basename(import.meta.filename)}`
        const relativeFolder = `${relative}/..`
        const absoluteFolder = `${import.meta.filename}/..`
        const plainRelativeFolder = path.relative(process.cwd(), path.dirname(import.meta.filename))

        const launched: Runtime.Runtime = {
          ...runtime,
          model: { ...runtime.model, adapter: { ...runtime.model.adapter, ownership: "launched" as const } }
        }
        const preparedFile = yield* Preparation.prepare(launched, [FileInput.local(relativeFile)])
        assert.deepStrictEqual(preparedFile, {
          _tag: "Paths",
          files: [import.meta.filename],
          kinds: ["File"]
        })

        const unreadableAbsolute = yield* Preparation.prepare(launched, [FileInput.local(absoluteFile)]).pipe(
          Effect.flip
        )
        assert.strictEqual(unreadableAbsolute._tag, "FileUnreadable")
        if (unreadableAbsolute._tag === "FileUnreadable") {
          assert.strictEqual(unreadableAbsolute.path, absoluteFile)
        }

        const preparedFolder = yield* Preparation.prepare(launched, [FileInput.local(relativeFolder)])
        assert.deepStrictEqual(preparedFolder, {
          _tag: "Paths",
          files: [path.dirname(import.meta.filename)],
          kinds: ["Folder"]
        })

        yield* Effect.scoped(Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const unsupported = Handles.page(page).runtime
          const launchedNoFolders: Runtime.Runtime = {
            ...unsupported,
            model: { ...unsupported.model, adapter: { ...unsupported.model.adapter, ownership: "launched" as const } }
          }
          const unsupportedFolder = yield* Preparation.prepare(launchedNoFolders, [FileInput.local(relativeFolder)])
            .pipe(Effect.flip)
          assert.strictEqual(unsupportedFolder._tag, "Unsupported")

          const missingPath = yield* Preparation.prepare(
            { ...launchedNoFolders, path: Option.none() },
            [FileInput.local(plainRelativeFolder)]
          ).pipe(Effect.flip)
          assert.strictEqual(missingPath._tag, "InvalidInput")
          assert.include(String(missingPath), "Path")
        })).pipe(
          Effect.provide(Layer.provide(
            BrowserImpl.layer(
              Fake.connect([], {
                info: new Browser.Info(Fake.info),
                capabilities: new Browser.CapabilitySet({
                  entries: [...Fake.capabilities, {
                    name: "upload.folders",
                    status: "unsupported" as const,
                    evidence: "The peer takes files only",
                    limitations: []
                  }]
                })
              })
            ),
            NodeServices.layer
          ))
        )

        for (const folderPath of [relativeFolder, absoluteFolder]) {
          const attachedFolder = yield* Preparation.prepare(runtime, [FileInput.local(folderPath)]).pipe(Effect.flip)
          assert.strictEqual(attachedFolder._tag, "InvalidInput")
        }
      })
    ))
})

describe("resolved path and unknown selection checks", () => {
  const relative = path.relative(process.cwd(), import.meta.filename)
  const relativeFile = `${relative}/../${path.basename(import.meta.filename)}`
  const absoluteFile = `${import.meta.filename}/../${path.basename(import.meta.filename)}`
  const relativeFolder = `${relative}/..`

  it.effect("refuses a resolved relative folder on a plain input through Locator.setInputFiles", () =>
    Effect.scoped(Effect.gen(function*() {
      const paths: Array<string> = []
      const connection = BrowserImpl.layer((sink) =>
        Fake.connect([], {
          info: new Browser.Info(Fake.info),
          capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
        })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
          ...adapter,
          ownership: "launched",
          realm: () => Effect.succeed("upload-realm" as Target.RealmId),
          evaluate: (_realm, call) => {
            if (call.functionDeclaration.includes("element.webkitdirectory ? 2")) {
              return Effect.succeed({ _tag: "Value", value: { type: "number", value: 1 } })
            }
            return Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
          },
          setInputFiles: (_node, files) =>
            Effect.sync(() => {
              paths.push(...files)
            })
        })))
      )
      const ready = vi.spyOn(Execution.ordinary, "action").mockReturnValue(Effect.succeed({
        routed,
        response: {
          _tag: "Ready",
          element: "upload-input",
          scrolled: false,
          point: null,
          draggable: false,
          checked: null,
          fill: null,
          selected: null
        }
      }))
      const element = vi.spyOn(Runtime, "elementOrNavigating").mockReturnValue(
        Effect.succeed({ _tag: "Found", node, routed })
      )
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          ready.mockRestore()
          element.mockRestore()
        })
      )
      yield* Effect.gen(function*() {
        const page = yield* Browser.newPage()
        const outcome = yield* page.locator("#file").setInputFiles(FileInput.local(relativeFolder)).pipe(Effect.exit)
        if (Exit.isSuccess(outcome)) return assert.fail("Expected folder refusal on plain input")
        const error = Option.getOrThrow(Cause.findErrorOption(outcome.cause))
        assert.strictEqual(error._tag, "LocatorError")
        if (error._tag === "LocatorError") assert.strictEqual(error.reason._tag, "InvalidInput")
        assert.deepStrictEqual(paths, [])
      }).pipe(Effect.provide(connection))
    })).pipe(Effect.provide(NodeServices.layer)))

  for (
    const testCase of [
      {
        name: "launched chooser refuses relative file/../file on webkitdirectory",
        ownership: "launched" as const,
        unsupportedFolders: false,
        flags: 2,
        input: FileInput.local(relativeFile),
        reason: "InvalidInput" as const
      },
      {
        name: "attached chooser refuses relative file/../file on webkitdirectory",
        ownership: "attached" as const,
        unsupportedFolders: false,
        flags: 2,
        input: FileInput.local(relativeFile),
        reason: "InvalidInput" as const
      },
      {
        name: "attached chooser refuses absolute file/../file on webkitdirectory",
        ownership: "attached" as const,
        unsupportedFolders: false,
        flags: 2,
        input: FileInput.local(absoluteFile),
        reason: "InvalidInput" as const
      },
      {
        name: "launched chooser refuses relative file/.. folder without upload.folders",
        ownership: "launched" as const,
        unsupportedFolders: true,
        flags: 2,
        input: FileInput.local(relativeFolder),
        reason: "Unsupported" as const
      },
      {
        name: "launched chooser refuses two remote paths on webkitdirectory",
        ownership: "launched" as const,
        unsupportedFolders: false,
        flags: 2,
        input: [
          FileInput.remote(FilePath.Remote.make("/host/a")),
          FileInput.remote(FilePath.Remote.make("/host/b"))
        ],
        reason: "InvalidInput" as const
      }
    ] as const
  ) {
    it.effect(testCase.name, () =>
      Effect.scoped(Effect.gen(function*() {
        let send!: Adapter.Sink
        const decided = yield* Deferred.make<void>()
        const outcome = yield* Deferred.make<
          Exit.Exit<FileChooser.Decision, Effect.Error<ReturnType<ReturnType<typeof FileChooser.choose>>>>
        >()
        const paths: Array<string> = []
        const decisions: Array<Adapter.Decision> = []
        const evaluations: Array<Adapter.EvaluationCall> = []
        const connection = BrowserImpl.layer((sink) => {
          send = sink
          const entries = [
            ...Fake.capabilities,
            ...(testCase.unsupportedFolders
              ? [{
                name: "upload.folders",
                status: "unsupported" as const,
                evidence: "The peer takes files only",
                limitations: []
              }]
              : [])
          ].map((entry) =>
            entry.name === "fileChooser" ? { ...entry, status: "supported" as const, limitations: [] } : entry
          )
          return Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({ entries })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            ownership: testCase.ownership,
            realm: () => Effect.succeed("upload-realm" as Target.RealmId),
            evaluate: (_realm, call) => {
              if (call.functionDeclaration.includes("element.webkitdirectory ? 2")) {
                return Effect.succeed({ _tag: "Value", value: { type: "number", value: testCase.flags } })
              }
              evaluations.push(call)
              return Effect.succeed({ _tag: "Value", value: { type: "undefined" } })
            },
            resolve: Effect.fnUntraced(function*(_obligation, decision) {
              decisions.push(decision)
              if (decision._tag === "SetFiles") paths.push(...decision.files)
              yield* Deferred.succeed(decided, undefined)
            })
          })))
        })
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const choose = FileChooser.choose(testCase.input)
          const handler = yield* FileChooser.handle(
            page,
            (chooser) =>
              choose(chooser).pipe(
                Effect.exit,
                Effect.tap((exit) => Deferred.succeed(outcome, exit)),
                Effect.flatten
              )
          )
          yield* send({
            _tag: "ObligationOpened",
            obligation: "checked-chooser" as Adapter.ObligationId,
            subject: {
              _tag: "FileChooser",
              navigable: Handles.page(page).entry.id,
              multiple: true,
              element: Option.some(node)
            }
          })
          yield* Deferred.await(decided)
          const result = yield* Deferred.await(outcome)
          if (Exit.isSuccess(result)) return assert.fail("Expected FileChooser.choose to fail")
          const error = Option.getOrThrow(Cause.findErrorOption(result.cause))
          assert.strictEqual(error._tag, "FileChooserError")
          if (error._tag === "FileChooserError") assert.strictEqual(error.reason._tag, testCase.reason)
          assert.deepStrictEqual(decisions, [{ _tag: "Cancel" }])
          assert.deepStrictEqual(paths, [])
          assert.deepStrictEqual(evaluations, [])
          assert.strictEqual(yield* handler.handled, 0)
        }).pipe(Effect.provide(connection))
      })).pipe(Effect.provide(NodeServices.layer)))
  }
})

describe("a local read under the deadline", () => {
  // A read that never ends, as a FIFO with no writer or a hung network mount gives
  const stuck = (page: Page.Page) =>
    Effect.sync(() => {
      const runtime = Handles.page(page).runtime
      Object.assign(runtime, {
        fileSystem: Option.map(runtime.fileSystem, (fs) => ({ ...fs, open: () => Effect.never }))
      })
    })

  it.live("Locator.setInputFiles times out when the read doesn't end", () =>
    Effect.scoped(Effect.gen(function*() {
      const ready = vi.spyOn(Execution.ordinary, "action").mockReturnValue(Effect.succeed({
        routed,
        response: {
          _tag: "Ready",
          element: "upload-input",
          scrolled: false,
          point: null,
          draggable: false,
          checked: null,
          fill: null,
          selected: null
        }
      }))
      yield* Effect.addFinalizer(() => Effect.sync(() => ready.mockRestore()))
      const page = yield* Browser.newPage()
      yield* stuck(page)
      const ended = yield* page.locator("#file").setInputFiles(FileInput.local("/caller/stuck.txt")).pipe(
        Deadline.withDefaultBudget("200 millis"),
        Effect.exit,
        Effect.timeoutOption("3 seconds")
      )
      assert.isTrue(Option.isSome(ended), "the operation outlived its 200ms deadline by more than 3s")
    })).pipe(Effect.provide(Layer.provide(
      BrowserImpl.layer(Fake.connect([], {
        info: new Browser.Info(Fake.info),
        capabilities: new Browser.CapabilitySet({ entries: Fake.capabilities })
      })),
      NodeServices.layer
    ))))

  for (
    const scenario of [
      "stalled read",
      "time spent in handler",
      "scope interruption",
      "stalled chunk acknowledgement"
    ] as const
  ) {
    it.live(`FileChooser.choose cancels after ${scenario} without applying late files`, () => {
      let send!: Adapter.Sink
      const decisions: Array<Adapter.Decision> = []
      const evaluations: Array<Adapter.EvaluationCall> = []
      let released = 0
      let closed = 0
      return Effect.scoped(Effect.gen(function*() {
        const decided = yield* Deferred.make<void>()
        const reading = yield* Deferred.make<void>()
        const interrupted = yield* Deferred.make<void>()
        const release = yield* Deferred.make<Uint8Array>()
        const connection = BrowserImpl.layer((sink) => {
          send = sink
          return Fake.connect([], {
            info: new Browser.Info(Fake.info),
            capabilities: new Browser.CapabilitySet({
              entries: Fake.capabilities.map((entry) =>
                entry.name === "fileChooser" ? { ...entry, status: "supported", limitations: [] } : entry
              )
            })
          })(sink).pipe(Effect.map((adapter): Adapter.AdapterConnection => ({
            ...adapter,
            realm: () => Effect.succeed("upload-realm" as Target.RealmId),
            evaluate: (_realm, call) => {
              evaluations.push(call)
              if (
                scenario === "stalled chunk acknowledgement" &&
                call.functionDeclaration.includes("function appendChunk")
              ) {
                return Effect.andThen(Deferred.succeed(reading, undefined), Effect.never).pipe(
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined))
                )
              }
              return Effect.succeed({
                _tag: "Value",
                value: call.result === "handle"
                  ? { type: "object", handle: "collector" as Adapter.HandleId }
                  : { type: "undefined" }
              })
            },
            releaseHandles: () =>
              Effect.sync(() => {
                released++
              }),
            resolve: Effect.fnUntraced(function*(_obligation, decision) {
              decisions.push(decision)
              yield* Deferred.succeed(decided, undefined)
            })
          })))
        })
        yield* Effect.gen(function*() {
          const page = yield* Browser.newPage()
          const runtime = Handles.page(page).runtime
          Object.assign(runtime, {
            fileSystem: Option.map(runtime.fileSystem, (fs) => ({
              ...fs,
              open: () =>
                fs.open(import.meta.filename).pipe(
                  Effect.tap(() =>
                    Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        closed++
                      })
                    )
                  ),
                  Effect.map((file) =>
                    Object.assign(Object.create(file), {
                      readAlloc: () =>
                        Effect.andThen(
                          scenario === "stalled chunk acknowledgement"
                            ? Effect.void
                            : Deferred.succeed(reading, undefined),
                          scenario === "stalled chunk acknowledgement" ?
                            Effect.succeed(Option.some(new Uint8Array([1]))) :
                            scenario === "time spent in handler"
                            ? Effect.as(Effect.sleep("150 millis"), Option.some(new Uint8Array([1])))
                            : Deferred.await(release).pipe(Effect.map(Option.some))
                        ).pipe(Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)))
                    })
                  )
                )
            }))
          })
          const scope = yield* Scope.fork(yield* Effect.scope)
          const choose = FileChooser.choose(FileInput.local("/caller/stuck.txt"))
          const handler = yield* FileChooser.handle(
            page,
            (chooser) =>
              scenario === "time spent in handler"
                ? Effect.andThen(Effect.sleep("150 millis"), choose(chooser))
                : choose(chooser)
          ).pipe(Scope.provide(scope))
          yield* send({
            _tag: "ObligationOpened",
            obligation: "stuck-chooser" as Adapter.ObligationId,
            subject: {
              _tag: "FileChooser",
              navigable: Handles.page(page).entry.id,
              multiple: true,
              element: Option.some(node)
            }
          })
          const started = yield* Deferred.await(reading).pipe(Effect.timeoutOption("3 seconds"))
          assert.isTrue(Option.isSome(started), "file preparation never started")
          if (scenario === "scope interruption") yield* Scope.close(scope, Exit.void)
          const ended = yield* Deferred.await(decided).pipe(Effect.timeoutOption("3 seconds"))
          assert.isTrue(Option.isSome(ended), "the chooser stayed undecided past its budget or scope")
          assert.deepStrictEqual(decisions, [{ _tag: "Cancel" }])
          const stopped = yield* Deferred.await(interrupted).pipe(Effect.timeoutOption("3 seconds"))
          assert.isTrue(Option.isSome(stopped), "the read was left running")
          yield* Deferred.succeed(release, new Uint8Array([1]))
          assert.isFalse(
            evaluations.some((call) => call.functionDeclaration.includes("function commitUpload")),
            "canceled reads must never apply files"
          )
          assert.strictEqual(yield* handler.handled, 0)
          if (scenario === "stalled chunk acknowledgement") {
            assert.lengthOf(evaluations.filter((call) => call.functionDeclaration.includes("function appendChunk")), 1)
          }
          assert.strictEqual(released, 1)
          assert.strictEqual(closed, 1)
        }).pipe(
          Deadline.withDefaultBudget(scenario === "scope interruption" ? "30 seconds" : "200 millis"),
          Effect.provide(connection)
        )
      })).pipe(Effect.provide(NodeServices.layer))
    })
  }
})
