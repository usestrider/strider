import { assert, describe, it } from "@effect/vitest"
import { Browser, type Page } from "@usestrider/browser"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as CapturePolicy from "../src/ai/CapturePolicy.ts"
import * as SnapshotImpl from "../src/internal/snapshot.ts"
import * as Toolkit from "../src/internal/toolkit.ts"
import * as MonotonicInstant from "../src/MonotonicInstant.ts"
import * as Snapshot from "../src/Snapshot.ts"
import * as Target from "../src/Target.ts"
import * as UncaughtException from "../src/UncaughtException.ts"

it.effect("rejects an unknown screenshot format before asking for WebP quality", () =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const error = yield* page.screenshot({ format: "gif" } as unknown as Page.ScreenshotOptions).pipe(Effect.flip)
    assert.strictEqual(error._tag, "PageError")
    if (error._tag === "PageError") {
      assert.strictEqual(error.reason._tag, "InvalidInput")
      if (error.reason._tag === "InvalidInput") {
        assert.strictEqual(error.reason.input, "format")
      }
    }
  })).pipe(Effect.provide(Browser.layerTest(""))))

it.effect("refuses screenshot checks on an area that isn't an element", () =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    for (const area of ["viewport", "fullPage", undefined] as const) {
      const error = yield* page.screenshot({ area, checks: { visible: false } }).pipe(Effect.flip)
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") {
        assert.strictEqual(error.reason._tag, "InvalidInput")
        if (error.reason._tag === "InvalidInput") assert.strictEqual(error.reason.input, "checks")
      }
    }
  })).pipe(Effect.provide(Browser.layerTest(""))))

it.effect("refuses a PDF outline without tags, printed whole or streamed", () =>
  Effect.scoped(Effect.gen(function*() {
    const page = yield* Browser.newPage()
    const printed = yield* page.pdf({ outline: true }).pipe(Effect.flip)
    const streamed = yield* Stream.runDrain(page.pdfStream({ outline: true, tagged: false })).pipe(Effect.flip)
    for (const error of [printed, streamed]) {
      assert.strictEqual(error._tag, "PageError")
      if (error._tag === "PageError") assert.deepInclude(error.reason, { _tag: "InvalidInput", input: "outline" })
    }
  })).pipe(Effect.provide(Browser.layerTest(""))))

const node = (options: Partial<Snapshot.Node> = {}): Snapshot.Node => ({
  ref: Option.some(Snapshot.RefId.make("e1")),
  role: { _tag: "Aria", role: "article" },
  name: { _tag: "Accessible", value: "Label [name from: text] \"quoted\"" },
  states: new Set(["invalid"]),
  validationMessage: Option.some("private \"message\"\n[ref=fake]"),
  children: [],
  ...options
})

describe("capture tree", () => {
  it("keeps the strict and local capture presets explicit", () => {
    assert.deepStrictEqual(
      CapturePolicy.strict,
      new CapturePolicy.CapturePolicy({
        screenshots: "denied",
        snapshotText: "redacted",
        consoleText: "omitted"
      })
    )
    assert.deepStrictEqual(
      CapturePolicy.local,
      new CapturePolicy.CapturePolicy({
        screenshots: "allowed",
        snapshotText: "full",
        consoleText: "full"
      })
    )
  })

  it("renders quoted labels without treating their text as masking metadata", () => {
    for (const value of ["Label [name from: text]", "x [validationMessage=", "Label \"quoted\" \\ tail\nnext"]) {
      const root = node({ editable: true, name: { _tag: "Accessible", value } })
      const text = SnapshotImpl.render(Toolkit.redacted(root))
      assert.include(text, `article ${JSON.stringify(value)}`)
      assert.include(text, "[validationMessage=\"•••\"]")
      assert.include(text, "[ref=e1]")
      assert.include(text, "[invalid]")
    }
  })

  it("masks editable content independently of role, preserving labels, refs and state", () => {
    const root = node({ editable: true, children: [node({ name: { _tag: "Accessible", value: "private" } })] })
    const redacted = Toolkit.redacted(root)
    assert.deepStrictEqual(redacted.name, root.name)
    assert.deepStrictEqual(redacted.ref, root.ref)
    assert.deepStrictEqual(redacted.states, root.states)
    assert.deepStrictEqual(redacted.validationMessage, Option.some("•••"))
    assert.deepStrictEqual(redacted.children[0]!.name, { _tag: "Accessible", value: "•••" })
    assert.strictEqual(root.children[0]!.name._tag === "Accessible" && root.children[0]!.name.value, "private")
  })

  it("masks text-derived editable names, including semantic roles", () => {
    for (const role of ["article", "paragraph", "editable", "textbox"]) {
      const root = node({
        editable: true,
        role: { _tag: "Aria", role },
        name: { _tag: "Inferred", value: "private", from: "text" }
      })
      assert.deepStrictEqual(Toolkit.redacted(root).name, { _tag: "Inferred", value: "•••", from: "text" })
    }
  })

  it("redacts all exception details, keeping event time and preserving full diagnostics", () => {
    const exception = new UncaughtException.UncaughtException({
      kind: "thrown",
      name: "private-name",
      message: "private-message",
      stack: Option.some("private-stack"),
      stackTrace: [],
      location: Option.none(),
      origin: { _tag: "Page", page: Target.NavigableId.make("private-origin") },
      at: MonotonicInstant.MonotonicInstant.make(123456789)
    })
    assert.strictEqual(Toolkit.exceptionLine(exception, true), "uncaught exception at 123456789")
    assert.strictEqual(Toolkit.exceptionLine(exception, false), "private-name: private-message")
  })

  it("keeps quoted labels and masks validation text on every role", () => {
    for (const role of ["textbox", "combobox", "button"]) {
      const root = node({ role: { _tag: "Aria", role } })
      const redacted = Toolkit.redacted(root)
      assert.deepStrictEqual(redacted.name, root.name)
      assert.deepStrictEqual(redacted.validationMessage, Option.some("•••"))
    }
    const ordinary = node({
      role: { _tag: "Aria", role: "text" },
      name: { _tag: "Accessible", value: "[validationMessage=\"ordinary text\"]" }
    })
    assert.deepStrictEqual(Toolkit.redacted(ordinary).name, ordinary.name)
  })

  it("masks accessible names taken from editable content without masking labels", () => {
    const root = node({ editable: true, name: { _tag: "Accessible", value: "private", from: "text" } })
    assert.deepStrictEqual(Toolkit.redacted(root).name, { _tag: "Accessible", value: "•••", from: "text" })
  })

  it("masks field-content names on other nodes without changing public labels or the source tree", () => {
    for (
      const name of [
        { _tag: "Accessible" as const, value: "private", fieldContent: true },
        { _tag: "Inferred" as const, value: "private", from: "nearbyLabel" as const, fieldContent: true }
      ]
    ) {
      const root = node({ name })
      const decoded = Schema.decodeUnknownSync(Snapshot.Node)(root)
      assert.deepStrictEqual(decoded.name, name)
      assert.deepStrictEqual(Toolkit.redacted(decoded).name, { ...name, value: "•••" })
      assert.deepStrictEqual(root.name, name)
      const publicLabel = node({ name: { ...name, value: "Public", fieldContent: false } })
      assert.deepStrictEqual(Toolkit.redacted(publicLabel).name, publicLabel.name)
    }
  })

  it("decodes old snapshot nodes without editability and preserves the new signal", () => {
    const decode = Schema.decodeUnknownSync(Snapshot.Node)
    assert.isUndefined(decode(node()).editable)
    assert.strictEqual(decode(node({ editable: true })).editable, true)
  })
})
