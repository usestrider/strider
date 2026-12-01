/**
 * Replays recorded Chromium traffic through the CDP adapter: a page created in a new context, whose initial
 * about:blank reports its lifecycle before the page's setup replies come, then navigated with
 * `goto({ waitUntil: "load" })`. The recording (`fixtures/cdp-goto-load-replay.ts`) is the client's side of the
 * connection, in order, with the milliseconds since its first message: `sent` marks a command the client wrote,
 * `message` what the browser sent, and `reply` the command a reply answers.
 */
import { assert, describe, it } from "@effect/vitest"
import { Browser } from "@usestrider/browser"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as BrowserImpl from "../src/internal/browser.ts"
import * as CdpAdapter from "../src/internal/cdpAdapter.ts"
import recorded from "./fixtures/cdp-goto-load-replay.ts"
import { makeBrowser, type Sent } from "./utils/FakeBrowser.ts"

interface Message {
  readonly id?: number
  readonly method?: string
  readonly params?: { readonly name?: string; readonly loaderId?: string; readonly url?: string }
  readonly sessionId?: string
}

interface Entry {
  readonly at: number
  readonly sent?: string
  readonly reply?: string
  readonly message?: Message
}

const entries = recorded as ReadonlyArray<Entry>

// The commands the recording answers; the client's others get the empty reply a quiet browser gives
const answered = new Set(entries.flatMap((entry) => entry.reply === undefined ? [] : [entry.reply]))

const url = entries.find((entry) => entry.message?.method === "Page.frameStartedNavigating")!.message!.params!.url!

const isLoad = (message: Message) =>
  message.method === "Page.lifecycleEvent" && message.params?.name === "load" &&
  message.params.loaderId === "20475888D00C12ADC1B2FF62D7EAB4BF"

describe("CdpAdapter replaying a recorded goto", () => {
  it.live("settles goto with waitUntil load at the document's load event, after a new page's held setup", () =>
    Effect.gen(function*() {
      const browser = yield* makeBrowser
      // Until the page is asked for, the client's own setup gets a quiet browser's replies
      let replaying = false
      const waiting = new Map<string, Queue.Queue<Sent>>()
      for (const method of answered) waiting.set(method, yield* Queue.unbounded<Sent>())
      yield* Effect.gen(function*() {
        while (true) {
          const command = yield* browser.next
          const queue = waiting.get(command.method)
          if (replaying && queue !== undefined) {
            yield* Queue.offer(queue, command)
            continue
          }
          const result = command.method === "Browser.getVersion"
            ? {
              protocolVersion: "1.3",
              product: "Chrome/155.0.8059.79",
              revision: "test",
              userAgent: "HeadlessChrome",
              jsVersion: "test"
            }
            : command.method === "Target.getBrowserContexts"
            ? { browserContextIds: [] }
            : {}
          yield* browser.receive({ id: command.id, sessionId: command.sessionId, result })
        }
      }).pipe(Effect.forkScoped)
      const services = yield* Layer.build(
        BrowserImpl.layer((sink) => CdpAdapter.connect(browser.transport, { ownership: "attached", sink }))
      )
      replaying = true
      const opening = yield* Context.get(services, Browser.Browser).newPage().pipe(Effect.forkScoped)
      let goto: Fiber.Fiber<unknown, unknown> | undefined
      let previous = 0
      for (const entry of entries) {
        if (entry.at > previous) yield* Effect.sleep(entry.at - previous)
        previous = entry.at
        if (entry.sent === "Page.navigate") {
          const page = yield* Fiber.join(opening)
          goto = yield* page.goto(url, { waitUntil: "load" }).pipe(Effect.forkScoped)
          continue
        }
        const message = entry.message
        if (message === undefined) continue
        if (isLoad(message)) {
          yield* browser.delivered
          yield* Effect.sleep(20)
          assert.isUndefined(goto?.pollUnsafe(), "goto must not settle before the document's load event")
        }
        if (entry.reply !== undefined) {
          // A reply goes to the client's command of that method; one the client didn't send is skipped
          const command = yield* Queue.take(waiting.get(entry.reply)!).pipe(Effect.timeoutOption(200))
          if (command._tag === "Some") {
            yield* browser.receive({ ...message, id: command.value.id, sessionId: command.value.sessionId })
          }
          continue
        }
        yield* browser.receive(message)
      }
      assert.isDefined(goto, "the recording navigates")
      const navigation = yield* Fiber.join(goto!).pipe(Effect.timeout(1000))
      assert.include(JSON.stringify(navigation), "Committed")
      yield* browser.lose("the recording ends")
    }).pipe(Effect.scoped))
})
