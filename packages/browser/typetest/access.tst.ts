/**
 * Rules the types must enforce. Each is a failing expression or an exact type, so a loosened rule fails
 * `pnpm test-types`.
 */
import {
  Capability,
  ConsoleMessage,
  Deadline,
  Download,
  Expect,
  JSHandle,
  Locator,
  NetworkRequest,
  NetworkResponse,
  Page,
  Snapshot,
  Subscription,
  Target,
  UserContext
} from "@usestrider/browser"
import { Context, Effect, Schema, Scope } from "effect"
import { HttpIncomingMessage } from "effect/http"
import { describe, expect, it } from "tstyche"

class RequestDecoderService extends Context.Service<RequestDecoderService, {}>()("RequestDecoderService") {}
class RequestPredicateService extends Context.Service<RequestPredicateService, {}>()("RequestPredicateService") {}
declare const requestDecoder: NetworkRequest.BodyDecoder<string, "decoder-error", RequestDecoderService>
declare const requestPredicate: Subscription.Where<
  NetworkRequest.CapturedRequest<string>,
  "predicate-error",
  RequestPredicateService
>

declare const observed: Page.ObservedPage
declare const reader: Page.ReadonlyPage
declare const page: Page.Page
declare const ref: Snapshot.RefId
declare const observedContext: UserContext.ObservedUserContext
declare const context: UserContext.UserContext

describe("access is typed", () => {
  it("locator pages, normalized locators and composed locators preserve access", () => {
    expect(reader.locator("button").page).type.toBe<Page.ReadonlyPage>()
    expect(page.locator("button").page).type.toBe<Page.Page>()
    expect(reader.locator("button").within(page.locator("div")).page).type.toBe<Page.ReadonlyPage>()
    expect<Effect.Success<ReturnType<typeof reader.locator>["normalize"]>>().type.toBe<Locator.ReadonlyLocator>()
    expect((null! as Snapshot.Snapshot<Locator.ReadonlyLocator>).ref(ref).page).type.toBe<Page.ReadonlyPage>()
    expect((null! as Snapshot.Snapshot<Locator.Locator>).ref(ref).page).type.toBe<Page.Page>()
    expect(reader.locator("button").page.locator("button").click()).type.toRaiseError()
  })

  it("screenshot settings that change the page need control", () => {
    expect(page.screenshot({ animations: "disabled" })).type.not.toRaiseError()
    expect(page.screenshot({ area: { element: page.locator("main") }, animations: "allow" })).type.not.toRaiseError()
    expect(reader.screenshot({ animations: "disabled" })).type.toRaiseError()
    expect(reader.screenshot({ area: "fullPage" })).type.not.toRaiseError()
  })

  it("console calls give handles that evaluate in the main world, so they need control", () => {
    expect(ConsoleMessage.nextCall(page)).type.not.toRaiseError()
    expect(ConsoleMessage.streamCalls(context)).type.not.toRaiseError()
    expect(ConsoleMessage.nextCall(observed)).type.toRaiseError()
    expect(ConsoleMessage.streamCalls(observed)).type.toRaiseError()
    expect(ConsoleMessage.nextCall(reader)).type.toRaiseError()
    expect(ConsoleMessage.streamCalls(observedContext)).type.toRaiseError()
    expect(ConsoleMessage.next(observed)).type.not.toRaiseError()
  })

  it("a masked screenshot draws over the page, so masking needs control", () => {
    expect(page.screenshot({ mask: [page.locator("#card")], maskColor: "black" })).type.not.toRaiseError()
    expect(page.screenshot({ mask: [reader.locator("#card")] })).type.not.toRaiseError()
    expect(reader.screenshot({ mask: [reader.locator("#card")] })).type.toRaiseError()
    expect(reader.screenshot({ maskColor: "black" })).type.toRaiseError()
    expect(page.screenshot({ caret: "initial", style: "#clock { visibility: hidden }" })).type.not.toRaiseError()
    expect(reader.screenshot({ caret: "initial" })).type.toRaiseError()
    expect(reader.screenshot({ style: "#clock { visibility: hidden }" })).type.toRaiseError()
    expect(reader.screenshot({ area: "fullPage" })).type.not.toRaiseError()
  })

  it("configured viewport requires only inspect access", () => {
    expect(reader.viewportSize).type.not.toRaiseError()
    expect(observed.viewportSize).type.toRaiseError()
  })

  it("a JavaScript property is read among the page's scripts, so it needs a full locator", () => {
    expect(page.locator("div").pipe(Expect.toHaveJSProperty("value", "x"))).type.not.toRaiseError()
    expect(Expect.toHaveJSProperty(page.locator("div"), "value", "x")).type.not.toRaiseError()
    expect(Expect.toHaveJSProperty(reader.locator("div"), "value", "x")).type.toRaiseError()
    expect(reader.locator("div").pipe(Expect.toHaveJSProperty("value", "x"))).type.toRaiseError()
  })

  it("a page you may only inspect offers no actions", () => {
    expect(reader.locator("div").boundingBox).type.not.toRaiseError()
    expect(reader.getByRole("button").click()).type.toRaiseError("Property 'click' does not exist")
    expect(reader.locator("input").selectText()).type.toRaiseError("Property 'selectText' does not exist")
    expect(page.locator("input").selectText()).type.not.toRaiseError()
    expect(reader.getByRole("button").dispatchEvent("change")).type.toRaiseError(
      "Property 'dispatchEvent' does not exist"
    )
    expect(reader.getByRole("button").blur()).type.toRaiseError("Property 'blur' does not exist")
    expect(page.getByRole("button").blur()).type.not.toRaiseError()
  })

  it("selected-value expectations need only inspect access and preserve typed failures", () => {
    expect(reader.locator("select").pipe(Expect.toHaveValues(["red", /green/] as const))).type.toBe<
      Effect.Effect<void, Expect.ExpectationFailed | Target.TargetGone | Deadline.Timeout>
    >()
    expect(Expect.toHaveValues(reader.locator("select"), [])).type.not.toRaiseError()
    expect(observed.locator("select").pipe(Expect.toHaveValues([]))).type.toRaiseError()
  })

  it("editability needs only inspect access and preserves read failures", () => {
    const read = reader.getByRole("textbox").isEditable
    expect(read).type.toBe<Effect.Effect<boolean, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>>()
    expect(observed.locator("input").isEditable).type.toRaiseError()
  })

  it("a snapshot carries its page's access, so its refs can't act either", () => {
    expect<Effect.Success<ReturnType<typeof reader.snapshot>>>().type.toBe<Snapshot.Snapshot<Locator.ReadonlyLocator>>()
    expect<Effect.Success<ReturnType<typeof page.snapshot>>>().type.toBe<Snapshot.Snapshot<Locator.Locator>>()
    expect((null! as Snapshot.Snapshot<Locator.ReadonlyLocator>).ref(ref).click()).type.toRaiseError(
      "Property 'click' does not exist"
    )
  })

  it("native authenticators require control while read capabilities retain inspect access", () => {
    expect(reader.capability(Capability.VirtualAuthenticator)).type.toRaiseError()
    expect(page.capability(Capability.VirtualAuthenticator)).type.not.toRaiseError()
    expect(reader.capability(Capability.AxTree)).type.not.toRaiseError()
  })

  it("a capability guard preserves the access discriminator", () => {
    const input: unknown = Capability.AxTree
    if (Capability.isCapability(input) && input.access === "inspect") {
      expect(reader.capability(input)).type.not.toRaiseError()
    }
  })

  it("the main world needs control", () => {
    expect(reader.evaluateInMainWorld(() => 1)).type.toRaiseError("Property 'evaluateInMainWorld' does not exist")
  })

  it("replacing HTML needs control and returns a bounded typed effect", () => {
    expect(reader.setContent("<p>Hello</p>")).type.toRaiseError("Property 'setContent' does not exist")
    expect(observed.setContent("<p>Hello</p>")).type.toRaiseError("Property 'setContent' does not exist")
    expect(page.setContent("<p>Hello</p>")).type.toBe<
      Effect.Effect<void, Page.PageError | Target.TargetGone | Deadline.Timeout>
    >()
  })

  it("downloads need control", () => {
    expect(Download.next(observed)).type.toRaiseError()
  })

  it("collecting bodies needs inspect", () => {
    expect(
      NetworkResponse.next(observed, {
        url: "https://example.com/**",
        body: HttpIncomingMessage.schemaBodyJson(Schema.String)
      })
    ).type.toRaiseError()
  })

  it("request body collection needs inspect access, including filters stored in variables", () => {
    const filter = {
      url: "https://example.com/**",
      body: (message: Parameters<NetworkRequest.BodyDecoder<string, never, never>>[0]) => message.text
    }
    expect(NetworkRequest.next(observed, filter)).type.toRaiseError()
    expect(NetworkRequest.stream(observed, filter)).type.toRaiseError()
    expect(NetworkRequest.next(reader, filter)).type.toBe<
      Effect.Effect<
        Effect.Effect<
          NetworkRequest.CapturedRequest<string>,
          NetworkRequest.RequestError | Target.TargetGone | Deadline.Timeout
        >,
        Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
        Scope.Scope
      >
    >()
  })

  it("request body subscriptions preserve decoder and predicate requirements and errors", () => {
    expect(NetworkRequest.next(reader, { url: "**/submit", body: requestDecoder }, requestPredicate)).type.toBe<
      Effect.Effect<
        Effect.Effect<
          NetworkRequest.CapturedRequest<string>,
          "decoder-error" | "predicate-error" | NetworkRequest.RequestError | Target.TargetGone | Deadline.Timeout
        >,
        Subscription.SubscriptionError | Target.TargetGone | Deadline.Timeout,
        Scope.Scope | RequestDecoderService | RequestPredicateService
      >
    >()
  })

  it("kind guards never narrow access", () => {
    const u: unknown = page
    if (Page.isPage(u)) expect(u).type.toBe<Page.ObservedPage>()
    if (Locator.isLocator(u)) expect(u).type.toBe<Locator.ReadonlyLocator>()
  })
})

describe("inputs say what they mean", () => {
  it("\"any request\" as a first match is a footgun: next requires a url", () => {
    expect(NetworkRequest.next(page, {})).type.toRaiseError()
  })

  it("a file path must say whose machine it is on", () => {
    expect(page.getByLabel("Avatar").setInputFiles("./avatar.png")).type.toRaiseError()
  })

  it("filter({ has }) takes only a relative locator", () => {
    expect(page.getByRole("row").filter({ has: page.getByRole("button") })).type.toRaiseError()
    expect(page.getByRole("row").filter({ has: Locator.relative.getByRole("button") })).type.toBe<Locator.Locator>()
  })
})

describe("a wait is an effect", () => {
  it("next's value is the wait, which fails only with the end of its target or its deadline", () => {
    const downloads = Download.next(page)
    expect<Effect.Success<Effect.Success<typeof downloads>>>().type.toBe<Download.Download>()
    expect<Effect.Error<Effect.Success<typeof downloads>>>().type.toBe<Target.TargetGone | Deadline.Timeout>()
    expect<Effect.Services<Effect.Success<typeof downloads>>>().type.toBe<never>()
  })
})

describe("evaluation results are what arrives", () => {
  it("evaluateAll is available with inspect access and preserves result and error types", () => {
    expect(reader.locator("p").evaluateAll((elements) => elements.length)).type.toBe<
      Effect.Effect<number, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
    >()
    expect(reader.locator("p").evaluateAll(async () => new Date(0))).type.toBe<
      Effect.Effect<Date, Locator.LocatorError | Target.TargetGone | Deadline.Timeout>
    >()
  })

  it("a Date survives the crossing", () => {
    expect<Effect.Success<ReturnType<typeof page.evaluate<[], Date>>>>().type.toBe<Date>()
  })

  it("a class instance arrives as its data", () => {
    class Point {
      constructor(readonly x: number) {}
      norm() {
        return Math.abs(this.x)
      }
    }
    expect<JSHandle.Serialized<Point>>().type.toBe<{ readonly x: number }>()
  })

  it("DOM nodes don't cross by value", () => {
    expect<JSHandle.Serialized<HTMLElement>>().type.toBe<
      JSHandle.NotSerializable<"DOM nodes don't cross by value; use evaluateHandle">
    >()
  })

  it("Errors don't cross by value, alone, nested, or as a subclass", () => {
    type Refused = JSHandle.NotSerializable<
      "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
    >
    expect<JSHandle.Serialized<Error>>().type.toBe<Refused>()
    expect<JSHandle.Serialized<TypeError>>().type.toBe<Refused>()
    expect<JSHandle.Serialized<{ readonly e: Error }>>().type.toBe<{ readonly e: Refused }>()
    expect<JSHandle.Serialized<Array<Error>>>().type.toBe<Array<Refused>>()
    class AppError extends Error {
      readonly code = 42
    }
    expect<JSHandle.Serialized<AppError>>().type.toBe<Refused>()
    expect<JSHandle.Serialized<EvalError | RangeError | ReferenceError | SyntaxError | URIError | AggregateError>>()
      .type.toBe<Refused>()
    expect<JSHandle.Serialized<Error | string>>().type.toBe<Refused | string>()
    expect<JSHandle.Serialized<Error | { value: number }>>().type.toBe<Refused | { value: number }>()
    expect<JSHandle.Serialized<ReadonlyMap<Error, Error>>>().type.toBe<Map<Refused, Refused>>()
    expect<JSHandle.Serialized<ReadonlySet<Error>>>().type.toBe<Set<Refused>>()
  })

  it("data with an Error's fields still arrives as data", () => {
    expect<JSHandle.Serialized<{ name: string; message: string }>>().type.toBe<{ name: string; message: string }>()
    expect<JSHandle.Serialized<{ name: string; message: string; stack: string }>>().type.toBe<
      { name: string; message: string; stack: string }
    >()
    const fields = () => {
      const e = new Error("x")
      return { name: e.name, message: e.message, stack: e.stack }
    }
    expect<JSHandle.Serialized<ReturnType<typeof fields>>>().type.toBe<
      { name: string; message: string; stack: string | undefined }
    >()
  })

  it("plain data with a cause still arrives as data", () => {
    const record = { name: "status", message: "offline", cause: "maintenance" }
    expect<JSHandle.Serialized<typeof record>>().type.toBe<typeof record>()
  })

  it("an Error subclass with a required cause does not cross by value", () => {
    class AppError extends Error {
      override readonly cause = "maintenance"
    }
    expect<JSHandle.Serialized<AppError>>().type.toBe<
      JSHandle.NotSerializable<
        "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
      >
    >()
  })

  it("data with an optional stack beside name and message is taken for an Error; an optional cause is not", () => {
    expect<JSHandle.Serialized<{ name: string; message: string; cause?: unknown }>>().type.toBe<
      { name: string; message: string; cause?: JSHandle.Serialized<unknown> }
    >()
    expect<JSHandle.Serialized<{ name: string; message: string; stack?: string }>>().type.toBe<
      JSHandle.NotSerializable<
        "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
      >
    >()
  })

  it("an Error returned from evaluate is typed NotSerializable, so reading its fields is a compile error", () => {
    type Refused = JSHandle.NotSerializable<
      "Errors don't cross by value; return { name, message, stack } yourself, or use evaluateHandle"
    >
    const isolated = page.evaluate(() => new Error("x"))
    const main = page.evaluateInMainWorld(() => new Error("x"))
    expect<Effect.Success<typeof isolated>>().type.toBe<Refused>()
    expect<Effect.Success<typeof main>>().type.toBe<Refused>()
    expect(isolated.pipe(Effect.map((error) => error.message))).type.toRaiseError()
  })
})
