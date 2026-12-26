import * as NodeServices from "@effect/platform-node/NodeServices"
import type * as Strider from "@usestrider/browser"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import { pipeArguments } from "effect/Pipeable"
import { expect, it, vi } from "vitest"
import * as RouteDecision from "../../browser/src/internal/routeDecision.ts"
import { type Files, scenarios } from "../src/scenarios.ts"

// The HAR scenario's own program, on a browser where `/api/report` has put its text on the page but hasn't been
// reported finished, and finishes only for a recording that waits for it. The HAR is replayed by `Route.fromHar`
// itself.
vi.mock("@usestrider/browser", async (original) => {
  const actual = await original<typeof Strider>()
  const api = "https://report.test/api/report"
  let route: Effect.Success<ReturnType<typeof actual.Route.fromHar>> | undefined

  const entry = (finished: boolean) => ({
    startedDateTime: "2026-01-01T00:00:00.000Z",
    time: 1,
    request: {
      method: "GET",
      url: api,
      httpVersion: "HTTP/1.1",
      cookies: [],
      headers: [],
      queryString: [],
      headersSize: -1,
      bodySize: 0
    },
    response: {
      status: 200,
      statusText: "OK",
      httpVersion: "HTTP/1.1",
      cookies: [],
      headers: [{ name: "content-type", value: "application/json" }],
      content: finished
        ? { size: 12, mimeType: "application/json", text: "{\"total\":42}" }
        : { size: -1, mimeType: "application/json" },
      redirectURL: "",
      headersSize: -1,
      bodySize: -1
    },
    cache: {},
    timings: { send: 0, wait: 1, receive: -1 },
    ...(finished ? {} : { _incomplete: true })
  })

  const record = (_page: unknown, options?: { readonly inFlightAtStop?: "wait" | "markIncomplete" }) =>
    Effect.succeed({
      // Entries are counted as requests start: the page's and the report's
      entries: { waitFor: () => Effect.succeed(2) },
      exportHar: Effect.fnUntraced(function*(path: string) {
        const fs = yield* FileSystem.FileSystem
        const log = {
          version: "1.2",
          creator: { name: "test", version: "1" },
          entries: [entry(options?.inFlightAtStop === "wait")]
        }
        yield* fs.writeFileString(path, JSON.stringify({ log }))
      })
    })

  const newPage = () => {
    let out = "loading"
    const locator = {
      pipe() {
        return pipeArguments(this, arguments)
      },
      get readText() {
        return Effect.succeed(out)
      }
    }
    return Effect.succeed({
      route: (_pattern: string, handler: NonNullable<typeof route>) => Effect.sync(() => void (route = handler)),
      goto: Effect.fnUntraced(function*() {
        if (route === undefined) {
          out = "42 sold"
          return
        }
        const decision = yield* route({ request: { method: "GET", url: api, headers: {} } } as never)
        const decided = RouteDecision.data(decision)
        if (decided?._tag !== "Fulfill") return
        const text = new TextDecoder().decode((decided.response.body as { readonly body?: Uint8Array }).body)
        if (text !== "") out = `${JSON.parse(text).total} sold`
      }),
      getByText: (text: string) => Object.assign(Object.create(locator), { text }),
      locator: () => locator
    })
  }

  class NotVisible extends Data.TaggedError("NotVisible")<{ readonly message: string }> {}
  const toBeVisible = (locator: { readonly text: string; readonly readText: Effect.Effect<string> }) =>
    Effect.flatMap(locator.readText, (shown) =>
      shown === locator.text
        ? Effect.void
        : Effect.fail(new NotVisible({ message: `Expected page.getByText("${locator.text}") to be visible` })))

  return { ...actual, Browser: { newPage }, Har: { record }, Expect: { toBeVisible } }
})

it("replays the report from a HAR exported before the report's request finished", async () => {
  const scenario = scenarios.find((scenario) => scenario.name === "har")!
  const run = scenario.strider("https://report.test", {} as Files).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer)
  )

  await expect(Effect.runPromise(run as Effect.Effect<string, unknown>)).resolves.toBe(scenario.expected)
})
