import { type Deadline, Dialog, FileChooser, type Page, Route, type Target } from "@usestrider/browser"
import { Effect } from "effect"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Redacted from "effect/Redacted"
import { describe, expect, it } from "tstyche"

declare const page: Page.Page
declare const dialog: Dialog.Pending
declare const chooser: FileChooser.Pending
declare const plainRoute: Route.Decision<"request">
declare const plainDialog: Dialog.Decision
declare const plainChooser: FileChooser.Decision

describe("decision Effects", () => {
  it("accepts caller-built pending choosers with select and cancel", () => {
    const single = {
      _tag: "Single" as const,
      select: (_file: Parameters<Extract<FileChooser.Pending, { _tag: "Single" }>["select"]>[0]) =>
        Effect.succeed(plainChooser),
      cancel: Effect.succeed(plainChooser)
    }
    const multiple = {
      _tag: "Multiple" as const,
      select: (_files: Parameters<Extract<FileChooser.Pending, { _tag: "Multiple" }>["select"]>[0]) =>
        Effect.succeed(plainChooser),
      cancel: Effect.succeed(plainChooser)
    }
    expect(single).type.toBeAssignableTo<FileChooser.Pending>()
    expect(multiple).type.toBeAssignableTo<FileChooser.Pending>()
  })
  it("preserves Route phases", () => {
    expect(Route.continue).type.toBe<Effect.Effect<Route.Decision<Route.Phase>>>()
    expect(Route.fallthrough).type.toBe<Effect.Effect<Route.Decision<Route.Phase>>>()
    expect(Route.abort()).type.toBe<Effect.Effect<Route.Decision<"request" | "response">>>()
    expect(Route.fulfill(HttpServerResponse.text("ok"))).type.toBe<
      Effect.Effect<Route.Decision<"request" | "response">>
    >()
    expect(Route.continueWith(HttpClientRequest.setHeader("x", "y"))).type.toBe<
      Effect.Effect<Route.Decision<"request">>
    >()
    expect(Route.continueWith({ status: 201 })).type.toBe<Effect.Effect<Route.Decision<"response">>>()
    const auth = Route.provideCredentials({ username: "u", password: Redacted.make("p") })
    expect(auth).type.toBe<Effect.Effect<Route.Decision<"auth">>>()
    expect<() => typeof auth>().type.not.toBeAssignableTo<Route.Handler<never, never, "request">>()
    expect<() => ReturnType<typeof Route.abort>>().type.not.toBeAssignableTo<Route.Handler<never, never, "auth">>()
    expect<() => ReturnType<typeof Route.continueWith>>().type.not.toBeAssignableTo<
      Route.Handler<never, never, "request">
    >()
  })
  it("exposes Effects for every pending decision", () => {
    if (dialog._tag === "BeforeUnload") {
      expect(dialog.leave).type.toBe<Effect.Effect<Dialog.Decision>>()
      expect(dialog.stay).type.toBe<Effect.Effect<Dialog.Decision>>()
    } else {
      expect(dialog.accept).type.toBe<Effect.Effect<Dialog.Decision>>()
      if (dialog._tag !== "Alert") expect(dialog.dismiss).type.toBe<Effect.Effect<Dialog.Decision>>()
      if (dialog._tag === "Prompt" || dialog._tag === "Unknown") {
        expect(dialog.respond("text")).type.toBe<Effect.Effect<Dialog.Decision>>()
      }
    }
    expect(chooser.cancel).type.toBe<Effect.Effect<FileChooser.Decision>>()
    expect<ReturnType<typeof chooser.select>>().type.toBe<
      Effect.Effect<FileChooser.Decision, FileChooser.FileChooserError | Target.TargetGone | Deadline.Timeout>
    >()
  })
  it("limits chooser reasons to failures of selection validation and its input read", () => {
    expect<FileChooser.FileChooserErrorReason["_tag"]>().type.toBe<
      "InvalidInput" | "Unsupported" | "EvaluationThrown" | "BackendFailure" | "PromptBlocking"
    >()
  })
  it("requires Effect-only handler returns", () => {
    expect(page.route("**", () => plainRoute)).type.toRaiseError()
    expect(Dialog.handle(page, () => plainDialog)).type.toRaiseError()
    expect(FileChooser.handle(page, () => plainChooser)).type.toRaiseError()
    expect(page.route("**", () => Route.abort())).type.not.toRaiseError()
    expect(Dialog.handle(page, Dialog.acceptAll)).type.not.toRaiseError()
    expect(FileChooser.handle(page, (pending) => pending.cancel)).type.not.toRaiseError()
  })
})
