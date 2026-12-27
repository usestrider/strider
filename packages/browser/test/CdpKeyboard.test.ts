/**
 * What Chromium's adapter adds to a key event: the editing command it sends with a key on macOS, without which a
 * shortcut there edits nothing, and the `char` event after a key held with the access key modifiers, without which
 * no element's `accesskey` fires.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Adapter from "../src/internal/adapter.ts"
import * as CdpAdapter from "../src/internal/cdpAdapter.ts"
import * as Keys from "../src/internal/keys.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"
import { withProtocolScheduler } from "./utils/ProtocolScheduler.ts"

const macintosh = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) HeadlessChrome/155.0.0.0"
const linux = "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/155.0.0.0"

const stroke = (
  type: "down" | "up",
  { code, key }: Pick<Keys.Definition, "key" | "code">,
  held: ReadonlyArray<"Alt" | "Control" | "Meta" | "Shift"> = []
): Adapter.InputEvent => ({
  _tag: "Key",
  type,
  key,
  code,
  text: Option.none(),
  modifiers: {
    alt: held.includes("Alt"),
    control: held.includes("Control"),
    meta: held.includes("Meta"),
    shift: held.includes("Shift")
  },
  autoRepeat: false
})

/**
 * Sends `events` to a page of a browser with this user agent, and returns each key event's parameters. A key event
 * of type `closesOn` gets no reply: the page closes instead, as one a handler closes does.
 */
const keyEventsSent = (userAgent: string, events: ReadonlyArray<Adapter.InputEvent>, closesOn?: string) =>
  withProtocolScheduler((drain) =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      const sent: Array<Sent> = []
      let page: Extract<Adapter.Fact, { readonly _tag: "PageReady" }> | undefined
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          sent.push(command)
          if (closesOn !== undefined && command.params?.type === closesOn) {
            yield* browser.receive({
              method: "Target.detachedFromTarget",
              params: { sessionId: "S1", targetId: "T1" }
            })
            continue
          }
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent,
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : command.method === "Page.getFrameTree"
            ? {
              frameTree: {
                frame: {
                  id: "T1",
                  loaderId: "initial",
                  url: "about:blank",
                  securityOrigin: "://",
                  mimeType: "text/html"
                }
              }
            }
            : {}
          yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
        }
      }).pipe(Effect.forkScoped)
      const adapter = yield* CdpAdapter.connect(browser.transport, {
        ownership: "attached",
        sink: (fact) =>
          Effect.sync(() => {
            if (fact._tag === "PageReady") page = fact
          })
      })
      yield* browser.receive({
        method: "Target.attachedToTarget",
        params: {
          sessionId: "S1",
          targetInfo: { targetId: "T1", type: "page", title: "", url: "about:blank", attached: true },
          waitingForDebugger: false
        }
      })
      yield* drain
      yield* adapter.dispatchInput(page!.page, events)
      return sent.flatMap((command) => command.method === "Input.dispatchKeyEvent" ? [command.params ?? {}] : [])
    }).pipe(Effect.scoped)
  )

/** Each key event's type, key, and `commands`. */
const commandsSent = (userAgent: string, events: ReadonlyArray<Adapter.InputEvent>) =>
  Effect.map(
    keyEventsSent(userAgent, events),
    (sent) => sent.map((params) => [params.type, params.key, params.commands])
  )

describe("macOS editing commands", () => {
  const a = Keys.definition("a")!
  const meta = Keys.modifier("Meta")

  it.effect("sends a shortcut's command with its key down, and none with the key up", () =>
    Effect.gen(function*() {
      const sent = yield* commandsSent(macintosh, [stroke("down", a, ["Meta"]), stroke("up", a, ["Meta"])])
      assert.deepStrictEqual(sent, [["rawKeyDown", "a", ["selectAll"]], ["keyUp", "a", undefined]])
    }))

  it.effect("sends it for a key pressed while Meta is held", () =>
    Effect.gen(function*() {
      const sent = yield* commandsSent(macintosh, [stroke("down", meta, ["Meta"]), stroke("down", a, ["Meta"])])
      assert.deepStrictEqual(sent, [["rawKeyDown", "Meta", undefined], ["rawKeyDown", "a", ["selectAll"]]])
    }))

  it.effect("matches the character typed, whatever key of the layout typed it", () =>
    Effect.gen(function*() {
      const french = Keys.strokes("a", "fr")![0]!.definition
      assert.strictEqual(french.code, "KeyQ")
      const sent = yield* commandsSent(macintosh, [stroke("down", french, ["Meta"])])
      assert.deepStrictEqual(sent, [["rawKeyDown", "a", ["selectAll"]]])
    }))

  it.effect("matches the modifiers exactly, and a character in either case", () =>
    Effect.gen(function*() {
      const sent = yield* commandsSent(macintosh, [
        stroke("down", { key: "Z", code: "KeyZ" }, ["Shift", "Meta"]),
        stroke("down", a, ["Control", "Meta"]),
        stroke("down", Keys.definition("Home")!)
      ])
      assert.deepStrictEqual(sent, [
        ["rawKeyDown", "Z", ["redo"]],
        ["rawKeyDown", "a", undefined],
        ["rawKeyDown", "Home", undefined]
      ])
    }))

  it.effect("sends none to a browser on another system", () =>
    Effect.gen(function*() {
      const sent = yield* commandsSent(linux, [stroke("down", a, ["Meta"])])
      assert.deepStrictEqual(sent, [["rawKeyDown", "a", undefined]])
    }))
})

describe("access keys", () => {
  const x = Keys.definition("x")!
  const types = (userAgent: string, events: ReadonlyArray<Adapter.InputEvent>) =>
    Effect.map(keyEventsSent(userAgent, events), (sent) => sent.map((params) => params.type))

  it.effect("follows the key down with the character a person's key press sends", () =>
    Effect.gen(function*() {
      const sent = yield* keyEventsSent(linux, [stroke("down", x, ["Alt"]), stroke("up", x, ["Alt"])])
      assert.deepStrictEqual(sent.map((params) => params.type), ["rawKeyDown", "char", "keyUp"])
      assert.deepStrictEqual(sent[1], {
        type: "char",
        modifiers: 1,
        autoRepeat: false,
        text: "x",
        unmodifiedText: "x",
        isSystemKey: true
      })
    }))

  it.effect("sends it with Shift held too, as the character Shift gives", () =>
    Effect.gen(function*() {
      const sent = yield* keyEventsSent(linux, [stroke("down", { key: "X", code: "KeyX" }, ["Alt", "Shift"])])
      assert.deepStrictEqual(sent.map((params) => [params.type, params.text]), [
        ["rawKeyDown", undefined],
        ["char", "X"]
      ])
    }))

  it.effect("sends none for another chord, a named key, or a key up", () =>
    Effect.gen(function*() {
      const sent = yield* types(linux, [
        stroke("down", x),
        stroke("down", x, ["Control"]),
        stroke("down", x, ["Meta"]),
        stroke("down", x, ["Control", "Alt"]),
        stroke("down", x, ["Alt", "Meta"]),
        stroke("down", Keys.definition("ArrowLeft")!, ["Alt"]),
        stroke("down", Keys.modifier("Alt"), ["Alt"]),
        stroke("up", x, ["Alt"])
      ])
      assert.deepStrictEqual(sent, [...Array.from({ length: 7 }, () => "rawKeyDown"), "keyUp"])
    }))

  it.effect("takes Control and Alt together on macOS", () =>
    Effect.gen(function*() {
      const sent = yield* types(macintosh, [
        stroke("down", x, ["Alt"]),
        stroke("down", x, ["Control"]),
        stroke("down", x, ["Control", "Alt", "Meta"]),
        stroke("down", x, ["Control", "Alt"]),
        stroke("down", { key: "X", code: "KeyX" }, ["Shift", "Control", "Alt"])
      ])
      assert.deepStrictEqual(sent, [
        "rawKeyDown",
        "rawKeyDown",
        "rawKeyDown",
        "rawKeyDown",
        "char",
        "rawKeyDown",
        "char"
      ])
    }))

  it.effect("completes a key down whose access key closes the page", () =>
    Effect.gen(function*() {
      const sent = yield* keyEventsSent(linux, [stroke("down", x, ["Alt"])], "char")
      assert.deepStrictEqual(sent.map((params) => params.type), ["rawKeyDown", "char"])
    }))

  it.effect("keeps a macOS editing command on the key down", () =>
    Effect.gen(function*() {
      const sent = yield* commandsSent(macintosh, [stroke("down", Keys.definition("b")!, ["Control", "Alt"])])
      assert.deepStrictEqual(sent, [
        ["rawKeyDown", "b", ["moveWordBackward"]],
        ["char", undefined, undefined]
      ])
    }))
})
