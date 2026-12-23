import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, ConsoleMessage, Diagnostics, Trace, UncaughtException, Url } from "@usestrider/browser"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Zip from "effect/encoding/Zip"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import type * as FilePath from "../src/FilePath.ts"
import * as Adapter from "../src/internal/adapter.ts"
import * as Events from "../src/internal/events.ts"
import * as Handles from "../src/internal/handles.ts"
import * as Paths from "../src/internal/paths.ts"
import * as Recordings from "../src/internal/recordings.ts"
import type * as Runtime from "../src/internal/runtime.ts"

const runtime = (fs: FileSystem.FileSystem): Runtime.Runtime =>
  ({ fileSystem: Option.some(fs), path: Option.none() }) as Runtime.Runtime

const readTraceEvents = Effect.fnUntraced(function*(fs: FileSystem.FileSystem, archive: FilePath.Local) {
  const entries = yield* fs.stream(archive).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.mapEffect((entry) =>
      Stream.mkString(Stream.decodeText(entry.body)).pipe(
        Effect.map((body) => [entry.header.path, body] as const)
      )
    ),
    Stream.runCollect
  )
  const traceText = new Map(entries).get("trace.trace")
  if (traceText === undefined) return assert.fail("Missing trace.trace")
  return traceText.trim().split("\n").map((line) => JSON.parse(line))
})

describe("Trace.exportTrace", () => {
  it.effect.skipIf(process.platform === "win32")(
    "writes to the filesystem parent of a POSIX directory symlink",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(`${root}/project/run`, { recursive: true })
        yield* fs.symlink(`${root}/project/run`, `${root}/latest`)
        const parent = `${root}/latest/..`
        yield* fs.writeFileString(`${parent}/reference.txt`, "reference")
        const expected = `${root}/project`
        assert.include(yield* fs.readDirectory(expected), "reference.txt")
        const page = yield* Browser.newPage()
        const trace = yield* Trace.record(page)
        yield* trace.exportTrace(`${parent}/trace.zip`)
        assert.notInclude(yield* fs.readDirectory(root), "trace.zip")
        assert.include(yield* fs.readDirectory(expected), "trace.zip")
      }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer))))
  )

  it.effect("redacts console location URLs under the export preset and preserves their coordinates", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const trace = yield* Trace.record(page)
      const urls = [
        "javascript:void('console-script-payload')",
        "https://reader:console-password@example.test/script.js?token=console-token#console-fragment"
      ]
      const channel = Handles.page(page).entry.events.console
      for (const url of urls) {
        Events.publish(
          channel,
          new ConsoleMessage.ConsoleMessage({
            level: "log",
            text: "console message",
            location: Option.some({ url: Url.Url.make(url), line: 12, column: 34, scriptId: Option.none() }),
            stackTrace: [],
            origin: { _tag: "Page", page: page.id },
            frame: Option.none(),
            source: { _tag: "Page", method: "log" },
            timestamp: DateTime.makeUnsafe(0),
            at: Adapter.now()
          })
        )
      }
      yield* TestClock.adjust("1 millis")

      for (const preset of ["strict", "local"] as const) {
        const archive = yield* trace.exportTrace(`${directory}/${preset}.zip`).pipe(Diagnostics.withPreset(preset))
        const locations = (yield* readTraceEvents(fs, archive))
          .filter((event) => event.type === "console")
          .map((event) => event.location)
        const expected = preset === "strict" ? ["REDACTED", "https://example.test/script.js?token=REDACTED"] : urls
        assert.deepStrictEqual(locations, expected.map((url) => ({ url, lineNumber: 12, columnNumber: 34 })), preset)
      }
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("applies the export preset to URLs in page errors and browser console diagnostics", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const trace = yield* Trace.record(page)
      const events = Handles.page(page).entry.events
      const origin = { _tag: "Page", page: page.id } as const
      const url = "https://reader:trace-password@example.test/script.js?token=trace-token#trace-fragment"
      const safeUrl = "https://example.test/script.js?token=REDACTED"
      const message =
        `Failed to load "${url}", 'javascript:void('message payload')', and 'data:text/plain,data payload'`
      const prose = [
        "Invalid data: expected a number, got null.",
        "Sources include data: blob:, then other schemes.",
        "The policy includes data:; it has other sources, too.",
        // A word attached to the scheme in prose, with a later comma on its line
        "Invalid data:missing field id, expected an object."
      ]
      const corsText = [
        `Access to fetch at '${url}' has been blocked by CORS policy for "data:text/plain,console payload".`,
        "Refused javascript:void('bare payload')",
        "Not allowed to navigate top frame to data URL: data:hello world,trace payload",
        "Not allowed to navigate top frame to data URL: data:text/plain; name=a/b,trace payload",
        // The URL serializer keeps a header's leading space or semicolon, so the warning names the URL with it
        "Not allowed to navigate top frame to data URL: data: hello world,trace payload",
        "Not allowed to navigate top frame to data URL: data:; name=a b,trace payload",
        ...prose
      ].join("\n")
      const stack = [
        `Error: ${message}`,
        `    at load (${url}:12:34)`,
        "    at run (javascript:void('trace script payload'):56:78)",
        "    at data:text/javascript,traceDataPayload():90:12",
        "    at eval (eval at run (javascript:void('eval payload'):1:2), <anonymous>:3:4)"
      ].join("\n")
      for (
        const exception of [
          { kind: "thrown", name: "Error", message, stack: Option.some(stack) },
          { kind: "unknown", name: "Error", message: corsText, stack: Option.none() }
        ] as const
      ) {
        Events.publish(
          events.exception,
          new UncaughtException.UncaughtException({
            ...exception,
            stackTrace: [],
            location: Option.none(),
            origin,
            at: Adapter.now()
          })
        )
      }
      for (const source of [{ _tag: "Browser", category: "security" }, { _tag: "Page", method: "error" }] as const) {
        Events.publish(
          events.console,
          new ConsoleMessage.ConsoleMessage({
            level: "error",
            text: corsText,
            location: Option.none(),
            stackTrace: [],
            origin,
            frame: Option.none(),
            source,
            timestamp: DateTime.makeUnsafe(0),
            at: Adapter.now()
          })
        )
      }
      yield* TestClock.adjust("1 millis")

      const exported = yield* Effect.forEach(["local", "strict"] as const, (preset) =>
        Effect.gen(function*() {
          const archive = yield* trace.exportTrace(`${directory}/${preset}.zip`).pipe(Diagnostics.withPreset(preset))
          const events = yield* readTraceEvents(fs, archive)
          return {
            preset,
            exceptions: events.filter((event) => event.type === "event" && event.method === "pageError")
              .map((event) => event.params.error.error),
            consoleText: events.filter((event) => event.type === "console").map((event) => event.text)
          }
        }))
      const safeMessage = `Failed to load "${safeUrl}", 'REDACTED', and 'data:REDACTED'`
      const safeCorsText = [
        `Access to fetch at '${safeUrl}' has been blocked by CORS policy for "data:REDACTED".`,
        "Refused REDACTED",
        "Not allowed to navigate top frame to data URL: data:REDACTED",
        "Not allowed to navigate top frame to data URL: data:REDACTED",
        "Not allowed to navigate top frame to data URL: data:REDACTED",
        "Not allowed to navigate top frame to data URL: data:REDACTED",
        ...prose
      ].join("\n")
      assert.deepStrictEqual(exported, [
        {
          preset: "local",
          exceptions: [{ name: "Error", message, stack }, { name: "Error", message: corsText }],
          consoleText: [corsText, corsText]
        },
        {
          preset: "strict",
          exceptions: [
            {
              name: "Error",
              message: safeMessage,
              stack: [
                `Error: ${safeMessage}`,
                `    at load (${safeUrl}:12:34)`,
                "    at run (REDACTED:56:78)",
                "    at data:REDACTED:90:12",
                "    at eval (eval at run (REDACTED:1:2), <anonymous>:3:4)"
              ].join("\n")
            },
            { name: "Error", message: safeCorsText }
          ],
          consoleText: [safeCorsText, corsText]
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  /** Exports one recording of the given page errors under each preset and reads back their `pageError` errors. */
  const exportedPageErrors = Effect.fnUntraced(function*(
    exceptions: ReadonlyArray<{ readonly name: string; readonly message: string }>
  ) {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped()
    const page = yield* Browser.newPage()
    const trace = yield* Trace.record(page)
    const events = Handles.page(page).entry.events
    for (const exception of exceptions) {
      Events.publish(
        events.exception,
        new UncaughtException.UncaughtException({
          kind: "unknown",
          ...exception,
          stack: Option.none(),
          stackTrace: [],
          location: Option.none(),
          origin: { _tag: "Page", page: page.id },
          at: Adapter.now()
        })
      )
    }
    yield* TestClock.adjust("1 millis")
    const read = Effect.fnUntraced(function*(preset: Diagnostics.Preset) {
      const archive = yield* trace.exportTrace(`${directory}/${preset}.zip`).pipe(Diagnostics.withPreset(preset))
      return (yield* readTraceEvents(fs, archive))
        .filter((event) => event.type === "event" && event.method === "pageError")
        .map((event) => event.params.error.error)
    })
    return { local: yield* read("local"), strict: yield* read("strict") }
  })

  it.effect("keeps ordinary text that names a URL scheme in strict page errors", () =>
    Effect.gen(function*() {
      // A word such as `data` or `about` followed by a colon and a space is prose, not a URL
      const exceptions = [
        { name: "Error", message: "Invalid data: expected a number" },
        { name: "Error", message: "Read more about: limits" },
        { name: "TypeError", message: "Unknown javascript: handler" }
      ]
      const { local, strict } = yield* exportedPageErrors(exceptions)
      assert.deepStrictEqual(local, exceptions)
      assert.deepStrictEqual(strict, exceptions)
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("ends a URL at the closing quote Firefox writes around it in strict page errors", () =>
    Effect.gen(function*() {
      // Firefox reports script loading failures as uncaught exceptions, quoting the URL in curly quotes
      const exceptions = [
        {
          name: "Error",
          message: "Loading failed for the <script> with source “https://example.test/script.js?token=trace-token”."
        },
        { name: "Error", message: "Loading failed for the <script> with source “https://example.test/script.js”." },
        {
          name: "Error",
          message: "Loading failed for the <script> with source “https://example.test/script.js#trace-fragment”."
        },
        { name: "Error", message: "Refused “javascript:void('script payload')” and ‘data:text/plain,data payload’." }
      ]
      const { local, strict } = yield* exportedPageErrors(exceptions)
      assert.deepStrictEqual(local, exceptions)
      assert.deepStrictEqual(strict, [
        {
          name: "Error",
          message: "Loading failed for the <script> with source “https://example.test/script.js?token=REDACTED”."
        },
        { name: "Error", message: "Loading failed for the <script> with source “https://example.test/script.js”." },
        { name: "Error", message: "Loading failed for the <script> with source “https://example.test/script.js”." },
        { name: "Error", message: "Refused “REDACTED” and ‘data:REDACTED’." }
      ])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("keeps standalone schemes and redacts script payloads starting with punctuation", () =>
    Effect.gen(function*() {
      const prose = [
        "Unexpected data:",
        "Sources (data:) [blob:] 'javascript:' and “data:”.",
        "Policy 'img-src data:; script-src blob:; frame-src about: view-source:;' still applies."
      ]
      const scripts = [
        "Refused to run javascript:!flag",
        "Refused to run javascript:'script payload'",
        "Refused to load data:, data payload",
        "Refused to load “data:;base64,c2NyaXB0” and run 'javascript:;void(0)'.",
        "Refused to load “data: text/plain , trace payload”.",
        "Refused to load “blob:https://example.test/trace-id” and blob:null/trace-id.",
        "Refused to load about:!trace-payload.",
        "The diagnostic “data: see https://example.test/?token=trace-token” was recorded."
      ]
      const exceptions = [...prose, ...scripts].map((message) => ({ name: "Error", message }))
      const { local, strict } = yield* exportedPageErrors(exceptions)
      assert.deepStrictEqual(local, exceptions)
      assert.deepStrictEqual(
        strict,
        [
          ...prose,
          "Refused to run REDACTED",
          "Refused to run REDACTED",
          "Refused to load data:REDACTED",
          "Refused to load “data:REDACTED” and run 'REDACTED'.",
          "Refused to load “data:REDACTED”.",
          "Refused to load “REDACTED” and REDACTED.",
          "Refused to load REDACTED.",
          "The diagnostic “data: see https://example.test/?token=REDACTED” was recorded."
        ].map((message) => ({ name: "Error", message }))
      )
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("applies the export preset to a URL in a page error's name", () =>
    Effect.gen(function*() {
      // Firefox sends `The resource from “…” was blocked due to MIME type (“text/html”) mismatch
      // (X-Content-Type-Options: nosniff).` as an uncaught exception, whose name is the text before its first `: `
      const name = (url: string) =>
        `The resource from “${url}” was blocked due to MIME type (“text/html”) mismatch (X-Content-Type-Options`
      const exceptions = [
        { name: name("https://reader:trace-password@example.test/script.js?token=trace-token"), message: "nosniff)." }
      ]
      const { local, strict } = yield* exportedPageErrors(exceptions)
      assert.deepStrictEqual(local, exceptions)
      assert.deepStrictEqual(strict, [
        { name: name("https://example.test/script.js?token=REDACTED"), message: "nosniff)." }
      ])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("keeps a Content Security Policy's scheme sources in strict browser console diagnostics", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const trace = yield* Trace.record(page)
      // Chromium logs a violation with the directive it broke, whose last source is often a bare scheme
      const violation = (url: string, sources: string) =>
        `Refused to load the script '${url}' because it violates the following Content Security Policy directive: "script-src 'self' ${sources}". Note that 'script-src-elem' was not explicitly set, so 'script-src' is used as a fallback.`
      const texts = [
        violation("https://example.test/script.js?token=trace-token", "data:"),
        violation("https://example.test/script.js?token=trace-token", "data: blob:")
      ]
      for (const text of texts) {
        Events.publish(
          Handles.page(page).entry.events.console,
          new ConsoleMessage.ConsoleMessage({
            level: "error",
            text,
            location: Option.none(),
            stackTrace: [],
            origin: { _tag: "Page", page: page.id },
            frame: Option.none(),
            source: { _tag: "Browser", category: "security" },
            timestamp: DateTime.makeUnsafe(0),
            at: Adapter.now()
          })
        )
      }
      yield* TestClock.adjust("1 millis")
      const read = Effect.fnUntraced(function*(preset: Diagnostics.Preset) {
        const archive = yield* trace.exportTrace(`${directory}/${preset}.zip`).pipe(Diagnostics.withPreset(preset))
        return (yield* readTraceEvents(fs, archive)).filter((event) => event.type === "console").map((event) =>
          event.text
        )
      })
      assert.deepStrictEqual(yield* read("local"), texts)
      assert.deepStrictEqual(yield* read("strict"), [
        violation("https://example.test/script.js?token=REDACTED", "data:"),
        violation("https://example.test/script.js?token=REDACTED", "data: blob:")
      ])
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("keeps scheme sources inside a quoted policy in strict browser console diagnostics", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const page = yield* Browser.newPage()
      const trace = yield* Trace.record(page)
      // Chromium quotes a whole report-only policy that has nowhere to report, so a scheme source can end a directive
      const text =
        "The Content Security Policy 'img-src 'self' data:; script-src 'self' blob:' was delivered in report-only mode, but does not specify a 'report-uri'; the policy will have no effect. Please either add a 'report-uri' directive, or deliver the policy via the 'Content-Security-Policy' header."
      Events.publish(
        Handles.page(page).entry.events.console,
        new ConsoleMessage.ConsoleMessage({
          level: "warning",
          text,
          location: Option.none(),
          stackTrace: [],
          origin: { _tag: "Page", page: page.id },
          frame: Option.none(),
          source: { _tag: "Browser", category: "security" },
          timestamp: DateTime.makeUnsafe(0),
          at: Adapter.now()
        })
      )
      yield* TestClock.adjust("1 millis")
      for (const preset of ["local", "strict"] as const) {
        const archive = yield* trace.exportTrace(`${directory}/${preset}.zip`).pipe(Diagnostics.withPreset(preset))
        const texts = (yield* readTraceEvents(fs, archive)).filter((event) => event.type === "console")
          .map((event) => event.text)
        assert.deepStrictEqual(texts, [text], preset)
      }
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))

  it.effect("redacts unquoted data URLs whose media type has a spaced or quoted parameter", () =>
    Effect.gen(function*() {
      // A parameter may follow `; ` and its value may be quoted.
      const exceptions = [
        "data:text/html; charset=utf-8,<b>trace payload</b>",
        "data:text/plain;charset=\"utf-8\",trace payload",
        "data:; charset = utf-8; base64,dHJhY2U=",
        "data:text/plain; note=\"before, after\"; charset=utf-8,trace payload",
        "data:text/plain; charset=utf-8; ,trace payload"
      ].map((url) => ({ name: "Error", message: `Refused to load ${url}` }))
      const { local, strict } = yield* exportedPageErrors(exceptions)
      assert.deepStrictEqual(local, exceptions)
      assert.deepStrictEqual(
        strict,
        exceptions.map(() => ({
          name: "Error",
          message: "Refused to load data:REDACTED"
        }))
      )
    }).pipe(Effect.scoped, Effect.provide(Browser.layerTest("").pipe(Layer.provideMerge(NodeServices.layer)))))
})

describe("Recordings.writeStream", () => {
  it.effect("writes each piece before producing the next one", () =>
    Effect.gen(function*() {
      let produced = 0
      let written = 0
      let pending = 0
      const fs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        open: () =>
          Effect.succeed(
            {
              writeAll: () =>
                Effect.sync(() => {
                  written++
                })
            } as unknown as FileSystem.File
          )
      })
      function* pieces() {
        for (let index = 0; index < 30; index++) {
          produced++
          pending = Math.max(pending, produced - written)
          yield new Uint8Array([index])
        }
      }
      yield* Recordings.writeStream(
        runtime(fs),
        "/recording.har" as FilePath.Local,
        Stream.fromIterable(pieces(), { chunkSize: 1 })
      )
      assert.strictEqual(written, 30)
      assert.strictEqual(pending, 1)
    }))

  it.effect("removes the file when interrupted during acquisition", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      const opened = yield* Deferred.make<void>()
      const finishOpen = yield* Deferred.make<void>()
      const delayed = {
        ...fs,
        open: (...args: Parameters<typeof fs.open>) =>
          fs.open(...args).pipe(
            Effect.tap(() => Deferred.succeed(opened, undefined)),
            Effect.tap(() => Deferred.await(finishOpen)),
            Effect.uninterruptible
          )
      }
      const fiber = yield* Recordings.writeStream(runtime(delayed), path, Stream.make(new Uint8Array([120]))).pipe(
        Effect.forkScoped
      )
      yield* Deferred.await(opened)
      fiber.interruptUnsafe()
      yield* Deferred.succeed(finishOpen, undefined)
      yield* Fiber.await(fiber)
      assert.isFalse(yield* fs.exists(path))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("removes the partial file when interrupted while pulling", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      const waiting = yield* Deferred.make<void>()
      const pieces = Stream.concat(
        Stream.make(new Uint8Array([120])),
        Stream.fromEffect(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)))
      )
      const fiber = yield* Recordings.writeStream(runtime(fs), path, pieces).pipe(Effect.forkScoped)
      yield* Deferred.await(waiting)
      assert.strictEqual(yield* fs.readFileString(path), "x")
      yield* Fiber.interrupt(fiber)
      assert.isFalse(yield* fs.exists(path))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("fills an empty failure path and preserves an explicit source path and cause", () =>
    Effect.gen(function*() {
      const path = "/recording.har" as FilePath.Local
      const fs = FileSystem.makeNoop({
        makeDirectory: () => Effect.void,
        open: () => Effect.succeed({ writeAll: () => Effect.void } as unknown as FileSystem.File),
        remove: () => Effect.void
      })
      const cause = new Error("source failed")
      for (const sourcePath of ["", "/source.body"]) {
        const failure = { path: sourcePath, hint: "encoding failed", cause }
        const result = yield* Effect.flip(Recordings.writeStream(runtime(fs), path, Stream.fail(failure)))
        assert.deepStrictEqual(result, { ...failure, path: sourcePath || path })
        assert.strictEqual(result.cause, cause)
      }
    }))

  it.effect("truncates an existing longer file", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording with a longer tail")
      yield* Recordings.writeStream(runtime(fs), path, Stream.make(new TextEncoder().encode("{}")))
      assert.strictEqual(yield* fs.readFileString(path), "{}")
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("removes the partial file when producing later pieces fails", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording with a longer tail")
      // Past the stream's default batch, so a prefix reaches the file before the failure
      const pieces = Stream.concat(
        Stream.fromIterable(Array.from({ length: 4096 }, () => new Uint8Array([120]))),
        Stream.fail<Recordings.WriteFailure>({ path: "", hint: "encoding failed" })
      )
      const result = yield* Effect.exit(Recordings.writeStream(runtime(fs), path, pieces))
      assert.deepStrictEqual(result, Exit.fail({ path, hint: "encoding failed" }))
      assert.isFalse(yield* fs.exists(path))
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))

  it.effect("leaves an existing file when it can't be opened", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/recording.har` as FilePath.Local
      yield* fs.writeFileString(path, "old recording")
      yield* fs.chmod(path, 0o444)
      const result = yield* Effect.flip(Recordings.writeStream(runtime(fs), path, Stream.make(new Uint8Array([120]))))
      assert.strictEqual(result.path, path)
      assert.isString(result.hint)
      assert.isDefined(result.cause)
      assert.strictEqual(yield* fs.readFileString(path), "old recording")
    }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)))
})

describe("Recordings.resolve", () => {
  it.effect("keeps the same Windows drive when a fully qualified path spells its letter in lower case", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const win32 = yield* Path.Path
      const path = { ...win32, resolve: (...parts: Array<string>) => win32.resolve("C:\\work", ...parts) }
      const host = { ...runtime(fs), path: Option.some(path) }
      const rules = Paths.hostRules(host.path)
      const relative = []
      for (const [file, directory] of [
        ["c:\\work\\cart.har", "\\work\\bodies"],
        ["\\work\\cart.har", "c:\\work\\bodies"]
      ] as const) {
        const har = yield* Recordings.resolve(host, file)
        const resources = yield* Recordings.resolve(host, directory)
        relative.push(Paths.within(Paths.dirname(har, rules), resources, rules))
      }
      assert.deepStrictEqual(relative, ["bodies", "bodies"])
    }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layerWin32))))

  it.effect("keeps a current-drive resourcesDir beside a relative Windows HAR", () =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const win32 = yield* Path.Path
      const path = { ...win32, resolve: (...parts: Array<string>) => win32.resolve("C:\\work", ...parts) }
      const host = { ...runtime(fs), path: Option.some(path) }
      const har = yield* Recordings.resolve(host, "cart.har")
      const resources = yield* Recordings.resolve(host, "\\work\\bodies")
      const rules = Paths.hostRules(host.path)
      assert.strictEqual(Paths.within(Paths.dirname(har, rules), resources, rules), "bodies")
    }).pipe(Effect.provide(Layer.merge(NodeFileSystem.layer, NodePath.layerWin32))))

  it.effect.skipIf(process.platform === "win32")(
    "resolves a drive-looking POSIX filename against the host directory",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const name = "C:\\trace.zip"
        const resolved = yield* Recordings.resolve({ ...runtime(fs), path: Option.some(path) }, name)
        assert.strictEqual(resolved, path.resolve(name))
      }).pipe(Effect.provide(NodeServices.layer))
  )
})

describe("Recordings.write", () => {
  // On POSIX a backslash is an ordinary filename character, not a separator
  it.effect.skipIf(process.platform === "win32")(
    "writes a POSIX path with a literal backslash into the directory before its last slash",
    () =>
      Effect.gen(function*() {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()
        // An ordinary file whose name is the part before the backslash, so it can't be made a directory
        yield* fs.writeFileString(`${directory}/existing-file`, "")
        const path = `${directory}/existing-file\\trace.zip` as FilePath.Local
        assert.strictEqual(yield* Recordings.write(runtime(fs), path, new Uint8Array([120])), path)
        assert.deepStrictEqual((yield* fs.readDirectory(directory)).sort(), [
          "existing-file",
          "existing-file\\trace.zip"
        ])
        assert.strictEqual(yield* fs.readFileString(path), "x")
      }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer))
  )
})
