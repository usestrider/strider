/**
 * The agent toolkit on every backend's layer, called as a model calls it: pages by name, refs from the
 * latest snapshot and locator strings, secrets substituted and never echoed, the digest of what happened since
 * the previous call, waits across calls, declared routes and dialog decisions, and failures returned as data.
 */
import { assert, describe, layer } from "@effect/vitest"
import { Browser, Condition, Deadline, Expect, type Locator, Snapshot } from "@usestrider/browser"
import { BrowserToolkit, CapturePolicy } from "@usestrider/browser/ai"
import type * as Toolkit from "effect/ai/Toolkit"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as ExportTest from "../../../src/internal/cli/exportTest.ts"
import * as Handles from "../../../src/internal/handles.ts"
import * as Runtime from "../../../src/internal/runtime.ts"
import { site } from "../adapter/harness.ts"
import { supports } from "./capabilities.ts"
import * as SharedContext from "./sharedContext.ts"

const timeout = 60_000

// A sign-in form, a console error, a missing resource, a popup, a dialog and a fetch a route can answer. The
// fields are in a form and name their autocomplete, or Chromium writes hints about them to the console.
const app = `<title>shop</title>
<form>
<label>Email <input id="email" autocomplete="username"></label>
<label>Password <input id="password" type="password" autocomplete="current-password"></label>
<button id="go" type="button">Sign in</button>
</form>
<p id="out">signed out</p>
<button onclick="window.open('/child')">Open</button>
<button onclick="document.getElementById('asked').textContent = String(confirm('Sure?'))">Ask</button>
<p id="asked">not asked</p>
<button onclick="fetch('/api/status').then((r) => r.text()).then((t) => { document.getElementById('api').textContent = t })">Status</button>
<p id="api">no status</p>
<script>
  document.getElementById("go").onclick = () => {
    const password = document.getElementById("password").value
    document.getElementById("out").textContent = password === "hunter2"
      ? "Welcome " + document.getElementById("email").value
      : "wrong password"
    console.error("signed in, with a warning")
    fetch("/missing")
  }
</script>`

type Tools = Toolkit.WithHandler<BrowserToolkit.Tools>

/** Calls a tool as a model does, and returns its final result: the outcome and digest, or the failure. */
const call = (tools: Tools, name: BrowserToolkit.ToolName, params: Record<string, unknown>) =>
  Effect.flatMap(tools.handle(name, params as never), Stream.runLast).pipe(
    Effect.map((last) => {
      const result = Option.getOrThrow(last)
      return { failed: result.isFailure, value: result.result as any }
    })
  )

export const toolkit = (name: string, backend: Layer.Layer<Browser.Browser, unknown>) =>
  describe(`${name} toolkit`, () => {
    layer(SharedContext.layer(backend), { excludeTestServices: true, timeout })((suite) => {
      const it = SharedContext.guard(suite)
      it.effect(
        "fills password refs and diffs password designation changes",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              `${served.origin}/fixture?html=${
                encodeURIComponent(
                  "<span>Nearby label</span><input type=\"password\"><input type=\"password\" disabled><input type=\"password\" readonly>"
                )
              }`,
              { waitUntil: "load" }
            )
            const before = yield* page.snapshot()
            const fields = [...before.refs.values()].filter((node) =>
              node.role._tag === "Inferred" && node.role.evidence.includes("password")
            )
            assert.lengthOf(fields, 3)
            assert.deepEqual(fields.map((node) => node.name), [
              { _tag: "None" },
              { _tag: "None" },
              { _tag: "None" }
            ])
            assert.isTrue(fields[1]!.states.has("disabled"))
            const id = Option.getOrThrow(fields[0]!.ref)
            assert.strictEqual(ExportTest.queryOf(id, before), "locator(\"input[type=password]\")")
            yield* before.ref(id).fill("private-filled")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() => document.querySelector("input")!.value),
              "private-filled"
            )
            const filled = yield* page.snapshot()
            assert.notInclude(JSON.stringify(filled.root), "private-filled")
            assert.notInclude(filled.text, "private-filled")
            yield* page.evaluateInMainWorld(() => {
              document.querySelector("input")!.type = "text"
            })
            const after = yield* page.snapshot()
            const diff = yield* after.diff(filled)
            assert.isTrue(diff.changed.some((node) => Option.isSome(node.ref) && node.ref.value === id))
          })),
        timeout
      )

      it.effect(
        "keeps a password input's value out of names when it has an explicit role",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              `${served.origin}/fixture?html=${
                encodeURIComponent(
                  "<label>Code <input id=\"code\" type=\"password\" role=\"textbox\" value=\"private-explicit\"></label>" +
                    "<button aria-labelledby=\"code\">Show</button>" +
                    "<input id=\"plain\" role=\"textbox\" value=\"ordinary-embedded\"><button aria-labelledby=\"plain\">Plain</button>"
                )
              }`,
              { waitUntil: "load" }
            )
            const snapshot = yield* page.snapshot()
            assert.include(snapshot.text, "button \"ordinary-embedded\"")
            assert.strictEqual(yield* page.getByRole("textbox", { name: "Code", exact: true }).count, 1)
            assert.notInclude(snapshot.text, "private-explicit")
            assert.notInclude(JSON.stringify(snapshot.root), "private-explicit")
          })),
        timeout
      )

      for (
        const [source, attributes] of [
          ["placeholder", "placeholder=\"Secret hint\""],
          ["title", "title=\"Secret hint\""],
          ["aria-label", "aria-label=\"Secret hint\""],
          ["label", "id=\"labeled-secret\""]
        ] as const
      ) {
        it.effect(
          `exports a query that finds a password input named by ${source}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(
                `${served.origin}/fixture?html=${
                  encodeURIComponent(
                    `<input type="password" ${attributes}>` +
                      (source === "label" ? "<label for=\"labeled-secret\">Secret hint</label>" : "")
                  )
                }`,
                { waitUntil: "load" }
              )
              const snapshot = yield* page.snapshot()
              const field = [...snapshot.refs.values()].find((node) =>
                node.role._tag === "Inferred" && node.role.evidence.includes("password")
              )
              assert.deepEqual(field!.name, { _tag: "Accessible", value: "Secret hint" })
              const query = ExportTest.locatorOf("page", Option.getOrThrow(field!.ref), snapshot)
              // The exported test puts the page's variable before the query
              const locator = yield* new Function(
                "page",
                "Effect",
                "Expect",
                "Condition",
                `return Effect.gen(function*() { return ${query} })`
              )(page, Effect, Expect, Condition) as Effect.Effect<Locator.Locator>
              assert.strictEqual(yield* locator.count, 1, query)
            })),
          timeout
        )
      }

      for (
        const [source, fixture] of [
          [
            "labels",
            "<label>New secret<input type=\"password\"></label><label>Confirm secret<input type=\"password\"></label>"
          ],
          [
            "placeholders",
            "<input type=\"password\" placeholder=\"New secret\"><input type=\"password\" placeholder=\"Confirm secret\">"
          ],
          [
            "titles",
            "<input type=\"password\" title=\"New secret\"><input type=\"password\" title=\"Confirm secret\">"
          ],
          [
            "aria-labels",
            "<input type=\"password\" aria-label=\"New secret\"><input type=\"password\" aria-label=\"Confirm secret\">"
          ],
          [
            "aria-label over hints",
            "<input type=\"password\" aria-label=\"New secret\"><input type=\"password\" aria-label=\"Confirm secret\" title=\"New secret\" placeholder=\"New secret\">"
          ],
          [
            "title over placeholder",
            "<input type=\"password\" placeholder=\"New secret\"><input type=\"password\" title=\"Confirm secret\" placeholder=\"New secret\">"
          ],
          [
            "label over title",
            "<input type=\"password\" title=\"New secret\"><label>Confirm secret<input type=\"password\" title=\"New secret\"></label>"
          ],
          [
            "aria-labelledby over aria-label",
            "<span id=\"confirm\">Confirm secret</span><input type=\"password\" aria-label=\"New secret\"><input type=\"password\" aria-labelledby=\"confirm\" aria-label=\"New secret\">"
          ],
          [
            "aria-label over native label",
            "<input type=\"password\" aria-label=\"New secret\"><label>New secret<input type=\"password\" aria-label=\"Confirm secret\"></label>"
          ]
        ] as const
      ) {
        it.effect(
          `exports a query for each of two password inputs named by ${source}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(fixture)}`, { waitUntil: "load" })
              const snapshot = yield* page.snapshot()
              const fields = [...snapshot.refs.values()].filter((node) =>
                node.role._tag === "Inferred" && node.role.evidence.includes("password")
              )
              assert.lengthOf(fields, 2)
              for (const field of fields) {
                const query = ExportTest.locatorOf("page", Option.getOrThrow(field.ref), snapshot)
                // The exported test puts the page's variable before the query
                const locator = yield* new Function(
                  "page",
                  "Effect",
                  "Expect",
                  "Condition",
                  `return Effect.gen(function*() { return ${query} })`
                )(page, Effect, Expect, Condition) as Effect.Effect<Locator.Locator>
                assert.strictEqual(yield* locator.count, 1, query)
                assert.deepEqual((yield* locator.snapshot()).root.name, field.name, query)
              }
              // A lower-priority hint on the other field must not become a replacement target.
              const first = fields[0]!
              const query = ExportTest.locatorOf("page", Option.getOrThrow(first.ref), snapshot)
              yield* page.evaluateInMainWorld(() => document.querySelector("input[type=\"password\"]")!.remove())
              const missing = exportedLocator(query, page)
              const failure = yield* missing.pipe(Deadline.within("200 millis"), Effect.flip)
              assert.isTrue(Expect.isExpectationFailed(failure), query)
            })),
          timeout
        )
      }

      for (const attribute of ["placeholder=\"Same secret\"", ""]) {
        it.effect(
          `keeps duplicate or absent password export names ambiguous (${attribute})`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(
                `${served.origin}/fixture?html=${
                  encodeURIComponent(
                    `<input type="password" ${attribute}><input type="password" ${attribute}>`
                  )
                }`,
                { waitUntil: "load" }
              )
              const snapshot = yield* page.snapshot()
              for (const [ref, node] of snapshot.refs) {
                if (node.role._tag !== "Inferred" || !node.role.evidence.includes("password")) continue
                const query = ExportTest.locatorOf("page", ref, snapshot)
                const locator = yield* new Function(
                  "page",
                  "Effect",
                  "Expect",
                  "Condition",
                  `return Effect.gen(function*() { return ${query} })`
                )(page, Effect, Expect, Condition) as Effect.Effect<Locator.Locator>
                assert.strictEqual(yield* locator.count, 2, query)
                const error = yield* locator.fill("must-not-fill").pipe(Effect.flip)
                assert(error._tag === "LocatorError")
                assert.strictEqual(error.reason._tag, "StrictViolation")
              }
            })),
          timeout
        )
      }

      const exportedLocator = (query: string, page: unknown) =>
        new Function("page", "Effect", "Expect", "Condition", `return Effect.gen(function*() { return ${query} })`)(
          page,
          Effect,
          Expect,
          Condition
        ) as Effect.Effect<Locator.Locator>

      for (const layout of ["top-level document plus a frame", "two sibling frames"]) {
        it.effect(
          `exports a named password query with an intentional ambiguity failure across ${layout}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              const field = "<label>Shared secret<input type=password></label>"
              const frame = `<iframe srcdoc='${field}'></iframe>`
              const html = layout === "two sibling frames" ? frame + frame : field + frame
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              if (layout === "top-level document plus a frame") {
                yield* Expect.toHaveCount(page.getByLabel("Shared secret"), 1)
              }
              const frameCount = layout === "two sibling frames" ? 2 : 1
              for (let index = 0; index < frameCount; index++) {
                yield* Expect.toHaveCount(
                  page.frame(page.locator("iframe").nth(index)).getByLabel("Shared secret"),
                  1
                )
              }
              const snapshot = yield* page.snapshot()
              const nodes = [...snapshot.refs.values()].filter((each) =>
                each.role._tag === "Inferred" && each.role.evidence.includes("password") &&
                each.name._tag !== "None" && each.name.value === "Shared secret"
              )
              assert.lengthOf(nodes, 2)
              const query = ExportTest.locatorOf("page", Option.getOrThrow(nodes[0]!.ref), snapshot)
              // Generation must fail intentionally, without dispatching input or choosing either document.
              const failure: unknown = yield* exportedLocator(query, page).pipe(
                Deadline.within("1 second"),
                Effect.flip
              )
              assert.instanceOf(failure, Error, query)
              assert.match(String(failure), /ambiguous/i, query)
              assert.match(String(failure), /password/i, query)
              assert.match(String(failure), /frame|document/i, query)
              assert.match(String(failure), /narrow.*manually/i, query)
            })),
          timeout
        )
      }

      for (const count of [1, 2]) {
        it.effect(
          `exports a named framed password query preserving ${count === 1 ? "frame context" : "same-frame ambiguity"}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              const fields = "<label>Shared secret<input data-target=secret type=password></label>".repeat(count)
              yield* page.goto(
                `${served.origin}/fixture?html=${encodeURIComponent(`<iframe srcdoc='${fields}'></iframe>`)}`
              )
              yield* Expect.toHaveCount(page.frame(page.locator("iframe")).getByLabel("Shared secret"), count)
              const snapshot = yield* page.snapshot()
              const nodes = [...snapshot.refs.values()].filter((each) =>
                each.role._tag === "Inferred" && each.role.evidence.includes("password") &&
                each.name._tag !== "None" && each.name.value === "Shared secret"
              )
              assert.lengthOf(nodes, count)
              const query = ExportTest.locatorOf("page", Option.getOrThrow(nodes[0]!.ref), snapshot)
              const locator = yield* exportedLocator(query, page)
              assert.strictEqual(yield* locator.count, count, query)
              if (count === 1) {
                assert.deepEqual(yield* locator.readAttribute("data-target"), Option.some("secret"), query)
              } else {
                const error = yield* locator.readAttribute("data-target").pipe(Effect.flip)
                assert(error._tag === "LocatorError", query)
                assert.strictEqual(error.reason._tag, "StrictViolation", query)
              }
            })),
          timeout
        )
      }

      for (const count of [1, 2]) {
        it.effect(
          `exports an unnamed framed password query preserving ${
            count === 1 ? "frame context" : "same-frame ambiguity"
          }`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              const fields = "<input data-target=secret type=password>".repeat(count)
              yield* page.goto(`${served.origin}/fixture?html=${
                encodeURIComponent(
                  `<input type=password aria-label=Decoy><iframe srcdoc='${fields}'></iframe>`
                )
              }`)
              const framed = page.frame(page.locator("iframe")).locator("input[type=password]")
              yield* Expect.toHaveCount(framed, count)
              const snapshot = yield* page.snapshot()
              const nodes = [...snapshot.refs.values()].filter((each) =>
                each.role._tag === "Inferred" && each.role.evidence.includes("password") && each.name._tag === "None"
              )
              assert.lengthOf(nodes, count)
              const query = ExportTest.locatorOf("page", Option.getOrThrow(nodes[0]!.ref), snapshot)
              const locator = yield* exportedLocator(query, page)
              // Read the replayed target without dispatching frame input events.
              const matched = yield* locator.count.pipe(
                Effect.catch((error) => Effect.sync(() => assert.fail(`${query}: ${JSON.stringify(error)}`)))
              )
              assert.strictEqual(matched, count, query)
              if (count === 1) {
                assert.deepEqual(yield* locator.readAttribute("data-target"), Option.some("secret"), query)
              } else {
                const error = yield* locator.readAttribute("data-target").pipe(Effect.flip)
                assert(error._tag === "LocatorError", query)
                assert.strictEqual(error.reason._tag, "StrictViolation", query)
              }
            })),
          timeout
        )
      }

      it.effect(
        "exports an unnamed framed password query that keeps its recorded frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const frames = (first: string, second: string) =>
              `${served.origin}/fixture?html=${
                encodeURIComponent(`<iframe srcdoc='${first}'></iframe><iframe srcdoc='${second}'></iframe>`)
              }`
            yield* page.goto(frames("<input data-frame=first type=password>", "<p>second</p>"))
            yield* Expect.toHaveCount(page.frame(page.locator("iframe").nth(0)).locator("input"), 1)
            const snapshot = yield* page.snapshot()
            const nodes = [...snapshot.refs.values()].filter((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password") && each.name._tag === "None"
            )
            assert.lengthOf(nodes, 1)
            const query = ExportTest.locatorOf("page", Option.getOrThrow(nodes[0]!.ref), snapshot)
            // Replay where the recorded frame has no password and another frame does.
            yield* page.goto(frames("<p>first</p>", "<input data-frame=second type=password>"))
            yield* Expect.toHaveCount(page.frame(page.locator("iframe").nth(1)).locator("input"), 1)
            const failure: unknown = yield* exportedLocator(query, page).pipe(
              Effect.flatMap((locator) => locator.readAttribute("data-frame")),
              Deadline.within("1 second"),
              Effect.flip
            )
            assert(Expect.isExpectationFailed(failure), query)
            assert.include(failure.condition, "unnamed password control")
          })),
        timeout
      )

      it.effect(
        "exports unnamed password queries scoped to each recorded frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const frame = (index: number) => `<iframe srcdoc='<input data-frame=${index} type=password>'></iframe>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(frame(0) + frame(1))}`)
            for (const index of [0, 1]) {
              yield* Expect.toHaveCount(page.frame(page.locator("iframe").nth(index)).locator("input"), 1)
            }
            const snapshot = yield* page.snapshot()
            const nodes = [...snapshot.refs.values()].filter((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password") && each.name._tag === "None"
            )
            assert.lengthOf(nodes, 2)
            for (const [index, node] of nodes.entries()) {
              const query = ExportTest.locatorOf("page", Option.getOrThrow(node.ref), snapshot)
              const locator = yield* exportedLocator(query, page)
              assert.strictEqual(yield* locator.count, 1, query)
              assert.deepEqual(yield* locator.readAttribute("data-frame"), Option.some(String(index)), query)
            }
          })),
        timeout
      )

      it.effect(
        "exports a framed password query independently of earlier snapshots",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const html = "<iframe srcdoc='<input type=password>'></iframe>"
            const url = `${served.origin}/fixture?html=${encodeURIComponent(html)}`
            const recorded = yield* SharedContext.newPage
            yield* recorded.goto(url)
            yield* Expect.toHaveCount(recorded.frame(recorded.locator("iframe")).locator("input"), 1)
            yield* recorded.snapshot()
            yield* recorded.goto(url)
            yield* Expect.toHaveCount(recorded.frame(recorded.locator("iframe")).locator("input"), 1)
            const snapshot = yield* recorded.snapshot()
            const node = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password")
            )!
            const query = ExportTest.locatorOf("page", Option.getOrThrow(node.ref), snapshot)
            const replay = yield* SharedContext.newPage
            yield* replay.goto(url)
            yield* Expect.toHaveCount(replay.frame(replay.locator("iframe")).locator("input"), 1)
            const locator = yield* exportedLocator(query, replay)
            assert.strictEqual(yield* locator.count, 1, query)
          })),
        timeout
      )

      it.effect(
        "exported frame places include frames whose controls were hidden",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const html = "<iframe srcdoc='<input type=password data-frame=other hidden>'></iframe>" +
              "<iframe srcdoc='<input type=password data-frame=target>'></iframe>"
            const recorded = yield* SharedContext.newPage
            yield* recorded.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.toHaveCount(recorded.frame(recorded.locator("iframe").nth(0)).locator("input"), 1)
            yield* Expect.toHaveCount(recorded.frame(recorded.locator("iframe").nth(1)).locator("input"), 1)
            const snapshot = yield* recorded.snapshot()
            const node = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password")
            )!
            const query = ExportTest.locatorOf("page", Option.getOrThrow(node.ref), snapshot)
            const replay = yield* SharedContext.newPage
            yield* replay.goto(`${served.origin}/fixture?html=${encodeURIComponent(html.replace(" hidden", ""))}`)
            yield* Expect.toHaveCount(replay.frame(replay.locator("iframe").nth(0)).locator("input"), 1)
            yield* Expect.toHaveCount(replay.frame(replay.locator("iframe").nth(1)).locator("input"), 1)
            const locator = yield* exportedLocator(query, replay)
            assert.deepEqual(yield* locator.readAttribute("data-frame"), Option.some("target"), query)
          })),
        timeout
      )

      it.effect(
        "exports an unnamed password query selecting a nested recorded frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const inner = "<input data-frame=nested type=password>"
            const outer = `<input data-frame=outer type=password><iframe srcdoc="${inner}"></iframe>`
            const html = `<iframe srcdoc='${outer}'></iframe>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            const outerFrame = page.frame(page.locator("iframe"))
            const nested = outerFrame.frame(outerFrame.locator("iframe"))
            yield* Expect.toHaveCount(nested.locator("input"), 1)
            const snapshot = yield* page.snapshot()
            const nodes = [...snapshot.refs.values()].filter((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password") && each.name._tag === "None"
            )
            assert.lengthOf(nodes, 2)
            const ref = Option.getOrThrow(nodes[1]!.ref)
            assert.match(ref, /^f2e/)
            const query = ExportTest.locatorOf("page", ref, snapshot)
            const locator = yield* exportedLocator(query, page)
            assert.deepEqual(yield* locator.readAttribute("data-frame"), Option.some("nested"), query)
          })),
        timeout
      )

      it.effect(
        "exports an unnamed framed password query that waits for delayed appearance",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const html = "<iframe srcdoc='<input type=password>'></iframe>"
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            yield* Expect.toHaveCount(page.frame(page.locator("iframe")).locator("input"), 1)
            const snapshot = yield* page.snapshot()
            const node = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password")
            )!
            const query = ExportTest.locatorOf("page", Option.getOrThrow(node.ref), snapshot)
            yield* page.evaluateInMainWorld(() =>
              document.querySelector("iframe")!.contentDocument!.body.innerHTML = "<p>Waiting</p>"
            )
            let observedMissing = false
            const replay = {
              pipe: (resolve: (page: unknown) => unknown) =>
                resolve({
                  locator: page.locator.bind(page),
                  snapshot: () =>
                    page.snapshot().pipe(Effect.tap((current) => {
                      if (observedMissing) return Effect.void
                      observedMissing = true
                      assert.isFalse([...current.refs.values()].some((each) =>
                        each.role._tag === "Inferred" && each.role.evidence.includes("password")
                      ))
                      return page.evaluateInMainWorld(() => {
                        document.querySelector("iframe")!.contentDocument!.body.innerHTML =
                          "<input data-frame=late type=password>"
                      })
                    }))
                })
            }
            const locator = yield* exportedLocator(query, replay)
            assert.isTrue(observedMissing)
            assert.deepEqual(yield* locator.readAttribute("data-frame"), Option.some("late"), query)
          })),
        timeout
      )

      it.effect(
        "exports a named password query that still finds a field appearing after it runs",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const field = "<label>Late secret<input type=\"password\"></label>"
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(field)}`, { waitUntil: "load" })
            const snapshot = yield* page.snapshot()
            const node = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password")
            )
            const query = ExportTest.locatorOf("page", Option.getOrThrow(node!.ref), snapshot)
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<main>Next step</main>")}`, {
              waitUntil: "load"
            })
            let first = true
            const replay = {
              pipe: (resolve: (page: unknown) => unknown) =>
                resolve({
                  locator: page.locator.bind(page),
                  snapshot: () =>
                    page.snapshot().pipe(Effect.tap((current) => {
                      if (!first) return Effect.void
                      first = false
                      assert.isFalse([...current.refs.values()].some((each) =>
                        each.role._tag === "Inferred" && each.role.evidence.includes("password")
                      ))
                      // Reveal only after the generated target has observed the field's absence.
                      return page.evaluateInMainWorld((html) =>
                        document.body.insertAdjacentHTML("beforeend", html), field)
                    }))
                })
            }
            const locator = yield* exportedLocator(query, replay)
            yield* locator.fill("private-late")
            assert.strictEqual(
              yield* page.evaluateInMainWorld(() =>
                document.querySelector("input")!.value
              ),
              "private-late"
            )
          })),
        timeout
      )

      it.effect(
        "exports a named password query that finds a field inside a frame",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              `${served.origin}/fixture?html=${
                encodeURIComponent("<iframe srcdoc='<label>Framed secret<input type=password></label>'></iframe>")
              }`
            )
            yield* Expect.toHaveCount(page.frame(page.locator("iframe")).getByLabel("Framed secret"), 1)
            const snapshot = yield* page.snapshot()
            const node = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Inferred" && each.role.evidence.includes("password")
            )
            const query = ExportTest.locatorOf("page", Option.getOrThrow(node!.ref), snapshot)
            const locator = yield* exportedLocator(query, page)
            assert.strictEqual(yield* locator.count, 1, query)
          })),
        timeout
      )

      it.effect(
        "redacted capture omits field text from an inert click failure",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const html =
              "<div id=\"app\" inert><textarea>private-field-value</textarea><button id=\"go\">Pay</button></div>"
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            const tools = yield* BrowserToolkit.make({
              context: page.context,
              secrets: {},
              capture: CapturePolicy.strict
            })
            const result = yield* call(tools, "click", { page: "p1", target: "css=#go" }).pipe(
              Deadline.within("1 second")
            )
            assert.isTrue(result.failed)
            assert.include(result.value.message!, "inert")
            assert.notInclude(result.value.message!, "private-field-value")
          })),
        timeout
      )

      it.effect(
        "a Radix checkbox: the button, its label and its role click; its hidden input's failure names its own pointer-events",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const html =
              `<div style="position:relative"><label for="ack">I understand</label><button type="button" role="checkbox" aria-checked="false" id="ack" onclick="this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true'))"></button><input type="checkbox" aria-hidden="true" tabindex="-1" style="position:absolute;pointer-events:none;opacity:0;margin:0;transform:translateX(-100%)"></div>`
            const url = `${served.origin}/fixture?html=${encodeURIComponent(html)}`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              yield* call(tools, "newPage", { name: "shop", url })
              const seen: Record<string, unknown> = {}
              for (const target of ["css=#ack", "label=I understand", "role=checkbox", "css=input"]) {
                const clicked = yield* call(tools, "click", { page: "shop", target }).pipe(Deadline.within("1 second"))
                seen[target] = clicked.failed ? clicked.value.message : clicked.value.outcome
              }
              const json = JSON.stringify(seen)
              for (const target of ["css=#ack", "label=I understand", "role=checkbox"]) {
                assert.notInclude(String(seen[target]), "timed out", json)
              }
              const input = String(seen["css=input"])
              assert.include(input, "timed out", json)
              assert.include(input, "pointer-events", json)
            }))
          }),
        timeout
      )

      it.effect(
        "a click that timed out on an inert page names the inert element and the open dialog",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const html =
              `<div id="app" inert><button>Pay</button></div><div role="dialog" aria-modal="true" aria-label="Choose a hospital"><p>Pick one</p></div>`
            const url = `${served.origin}/fixture?html=${encodeURIComponent(html)}`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              yield* call(tools, "newPage", { name: "shop", url })
              const clicked = yield* call(tools, "click", { page: "shop", target: "css=#app button" }).pipe(
                Deadline.within("1 second")
              )
              assert.isTrue(clicked.failed, JSON.stringify(clicked.value))
              const message = String(clicked.value.message)
              assert.include(message, "inert")
              assert.include(message, "div#app")
              assert.include(message, `a modal dialog, div "Pick one", is open`)
            }))
          }),
        timeout
      )

      it.effect(
        "drives a page as a model would: names, refs, secrets, the digest and waits",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const url = `${served.origin}/fixture?html=${encodeURIComponent(app)}`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: { password: Redacted.make("hunter2") },
                capture: CapturePolicy.local
              })
              // The page opened before the toolkit is named when first listed
              const listed = yield* call(tools, "pages", {})
              assert.deepStrictEqual(listed.value.outcome.map((each: { page: string }) => each.page), ["p1"])
              const opened = yield* call(tools, "newPage", { name: "shop", url })
              assert.strictEqual(opened.value.outcome.page, "shop")
              const snapshot = yield* call(tools, "snapshot", { page: "shop" })
              const ref = /button "Sign in" \[ref=(e\d+)\]/.exec(snapshot.value.outcome)?.[1]
              assert.isDefined(ref, snapshot.value.outcome)
              yield* call(tools, "fill", { page: "shop", target: "label=Email", value: "ada@example.com" })
              const secret = yield* call(tools, "fill", { page: "shop", target: "label=Password", value: "%password%" })
              assert.isFalse(secret.failed)
              assert.notInclude(JSON.stringify(secret.value), "hunter2")
              const clicked = yield* call(tools, "click", { page: "shop", target: ref })
              const welcomed = yield* call(tools, "expect", {
                page: "shop",
                target: "css=#out",
                state: "visible",
                text: "Welcome ada@example.com"
              })
              assert.isFalse(welcomed.failed, JSON.stringify(welcomed.value))
              // What happened since: the console error and the missing resource, reported once
              // The digest has it once the browser reports it: polled here, as a model's next calls would
              const seen = [...clicked.value.sinceLast, ...welcomed.value.sinceLast]
              for (
                let attempt = 0;
                attempt < 50 && !seen.some((line) => line.includes("/missing answered 404"));
                attempt++
              ) {
                yield* Effect.sleep("100 millis")
                seen.push(...(yield* call(tools, "pages", {})).value.sinceLast)
              }
              const sinceLast = seen.join("\n")
              assert.include(sinceLast, "console error on shop: signed in, with a warning")
              assert.include(sinceLast, `/missing answered 404`)
              const again = yield* call(tools, "pages", {})
              assert.notInclude(again.value.sinceLast.join("\n"), "/missing answered 404")
              // A wait across calls, collected later
              const wait = yield* call(tools, "next", { page: "shop", event: "popup", within: "20 seconds" })
              if (yield* supports("popups.opener")) {
                assert.strictEqual(wait.value.outcome.wait, "w1")
                yield* call(tools, "click", { page: "shop", target: `role=button[name="Open"]` })
                const popup = yield* call(tools, "await", { wait: "w1" })
                assert.match(popup.value.outcome, /^popup p\d+, at .* so far$/)
              } else {
                // A backend that can't say which page opened a page refuses the wait, as data (QUIRKS.md, Q212)
                assert.isTrue(wait.failed, JSON.stringify(wait.value))
                assert.include(JSON.stringify(wait.value), "popups.opener")
              }
              // A dialog decided by a declared handler, and a route that answers a fetch
              const handler = yield* call(tools, "dialog", { page: "shop", decision: "dismiss" })
              assert.strictEqual(handler.value.outcome.registration, "r1")
              const asked = yield* call(tools, "click", { page: "shop", target: `text="Ask"` })
              const answered = yield* call(tools, "expect", {
                page: "shop",
                target: "css=#asked",
                state: "visible",
                text: "false"
              })
              // One decision line, naming the registration; an earlier result may have brought the dialog's open
              // line first, and a later one its decision
              const dialogLines: Array<string> = [...asked.value.sinceLast, ...answered.value.sinceLast]
                .filter((line: string) => line.startsWith("dialog"))
              for (let turn = 0; turn < 50 && !dialogLines.some((line) => line.includes(" by ")); turn++) {
                yield* Effect.sleep("20 millis")
                const read = yield* call(tools, "pages", {})
                dialogLines.push(...read.value.sinceLast.filter((line: string) => line.startsWith("dialog")))
              }
              const decided = dialogLines.filter((line) => line.includes(" by "))
              assert.lengthOf(decided, 1, dialogLines.join("\n"))
              assert.match(decided[0]!, /^dialog \w+( "Sure\?")? on shop dismissed by r1$/)
              const openLines = dialogLines.filter((line) => !line.includes(" by "))
              assert.isAtMost(openLines.length, 1, dialogLines.join("\n"))
              if (openLines.length === 1) {
                assert.match(openLines[0]!, /^dialog \w+( "Sure\?")? on shop, open$/)
                assert.isBelow(dialogLines.indexOf(openLines[0]!), dialogLines.indexOf(decided[0]!))
              }
              yield* call(tools, "route", {
                page: "shop",
                pattern: "**/api/status",
                action: "fulfill",
                body: "all good",
                contentType: "text/plain"
              })
              yield* call(tools, "click", { page: "shop", target: `role=button[name="Status"]` })
              const status = yield* call(tools, "expect", {
                page: "shop",
                target: "css=#api",
                state: "visible",
                text: "all good"
              })
              assert.isFalse(status.failed, JSON.stringify(status.value))
              // Failures are data, with what to do
              const bad = yield* call(tools, "click", { page: "shop", target: "button" })
              assert.isTrue(bad.failed)
              assert.strictEqual(bad.value.error, "InvalidInput")
              const stale = yield* call(tools, "click", { page: "p1", target: ref! })
              assert.isTrue(stale.failed)
              assert.include(stale.value.message, `the ref is from shop's snapshot`)
              const nowhere = yield* call(tools, "goto", { page: "nowhere", url })
              assert.strictEqual(nowhere.value.error, "PageNotFound")
              // A %…% that names no secret, such as a mistyped name, is filled as written
              const typo = yield* call(tools, "fill", { page: "shop", target: "label=Email", value: "%token%" })
              assert.isFalse(typo.failed, JSON.stringify(typo.value))
            }))
          }),
        timeout
      )

      it.effect(
        "clicks a framed element by the ref its snapshot gives it",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const framed = `<button data-next="Pressed" onclick="this.textContent = this.dataset.next">Press</button>`
            const url = `${served.origin}/fixture?html=${encodeURIComponent(`<iframe srcdoc='${framed}'></iframe>`)}`
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              yield* call(tools, "newPage", { name: "framed", url })
              const snapshot = yield* call(tools, "snapshot", { page: "framed" })
              const ref = /button "Press" \[ref=(f\d+e\d+)\]/.exec(snapshot.value.outcome)?.[1]
              assert.isDefined(ref, snapshot.value.outcome)
              const clicked = yield* call(tools, "click", { page: "framed", target: ref })
              assert.isFalse(clicked.failed, JSON.stringify(clicked.value))
              const after = yield* call(tools, "snapshot", { page: "framed" })
              assert.match(after.value.outcome, /button "Pressed" (\[\w+\] )*\[ref=f\d+e\d+\]/, after.value.outcome)
            }))
          }),
        timeout
      )

      it.effect(
        "exports a nested framed ref as a query that clicks its element through the iframes' places",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            // The button's frame is the second iframe of the page's second iframe; the first iframe holds an iframe
            // of its own, which the snapshot walks before them but which isn't in either document they're counted in
            const iframe = (html: string, title = "") =>
              `<iframe title="${title}" srcdoc="${html.replaceAll("&", "&amp;").replaceAll("\"", "&quot;")}"></iframe>`
            const button = `<button onclick="this.textContent = 'Pressed'">Press</button>`
            const html = iframe(iframe("<p>Nested</p>")) + iframe(iframe("<p>Other</p>") + iframe(button, "Checkout"))
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
            const outer = page.frame(page.locator("iframe").nth(1))
            const frame = outer.frame(outer.locator("iframe").nth(1))
            yield* Expect.toHaveCount(frame.getByRole("button", { name: "Press" }), 1)
            const snapshot = yield* page.snapshot()
            const node = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Aria" && each.role.role === "button"
            )!
            const ref = Option.getOrThrow(node.ref)
            assert.match(ref, /^f\d+e\d+$/)
            const query = ExportTest.locatorOf("page", ref, snapshot)
            const locator = yield* exportedLocator(query, page)
            yield* locator.click()
            yield* Expect.toHaveText(frame.getByRole("button"), "Pressed")
            const inner = [...snapshot.refs.values()].find((each) =>
              each.role._tag === "Aria" && each.role.role === "iframe" &&
              each.name._tag === "Accessible" && each.name.value === "Checkout"
            )!
            const frameQuery = ExportTest.locatorOf("page", Option.getOrThrow(inner.ref), snapshot)
            assert.strictEqual(yield* (yield* exportedLocator(frameQuery, page)).count, 1, frameQuery)
          })),
        timeout
      )

      const targetFrame = `<iframe id="target" srcdoc="<button>Press</button>"></iframe>`
      for (
        const [layout, html] of [
          ["an earlier hidden iframe", `<iframe hidden></iframe>${targetFrame}`],
          [
            "a slot before a shadow iframe",
            `<div><template shadowrootmode="open"><slot></slot>${targetFrame}</template><iframe></iframe></div>`
          ],
          [
            "a frameset",
            `<frameset><frame id="target" src="/fixture?html=%3Cbutton%3EPress%3C/button%3E"></frameset>`
          ]
        ] as const
      ) {
        it.effect(
          `replays a framed ref on an unchanged page with ${layout}`,
          () =>
            Effect.scoped(Effect.gen(function*() {
              const served = yield* site
              const page = yield* SharedContext.newPage
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              const button = page.frame(page.locator("#target")).getByRole("button", { name: "Press" })
              yield* Expect.toHaveCount(button, 1)
              const snapshot = yield* page.snapshot()
              const node = [...snapshot.refs.values()].find((each) =>
                each.role._tag === "Aria" && each.role.role === "button"
              )!
              const ref = Option.getOrThrow(node.ref)
              assert.match(ref, /^f\d+e\d+$/)
              const query = ExportTest.locatorOf("page", ref, snapshot)
              const locator = yield* exportedLocator(query, page)
              assert.strictEqual(yield* locator.count, 1, query)
            })),
          timeout
        )
      }

      it.effect(
        "finds refs by text, filters history, and takes the browser's own tab with control",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            const url = `${served.origin}/fixture?html=${encodeURIComponent(app)}`
            const browser = yield* Browser.Browser
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local,
                browser
              })
              const opened = yield* call(tools, "newPage", { name: "shop", url })
              assert.strictEqual(opened.value.outcome.page, "shop")
              // find takes a snapshot when there is none, and returns targets
              const found = yield* call(tools, "find", { page: "shop", query: "Sign in", role: "button" })
              assert.isFalse(found.failed, JSON.stringify(found.value))
              assert.strictEqual(found.value.outcome.length, 1)
              assert.match(found.value.outcome[0].ref, /^e\d+$/)
              const clicked = yield* call(tools, "click", { page: "shop", target: found.value.outcome[0].ref })
              assert.isFalse(clicked.failed, JSON.stringify(clicked.value))
              // The click logs a console error and fetches a missing resource: history narrows to them
              yield* call(tools, "expect", {
                page: "shop",
                target: "css=#out",
                state: "visible",
                text: "wrong password"
              })
              // Chromium and stock WebKit write the failed load to the console too; Firefox doesn't
              const expected = [
                "console error on shop: signed in, with a warning",
                ...(name === "Firefox"
                  ? []
                  : [
                    "console error on shop: Failed to load resource: the server responded with a status of 404 (Not Found)"
                  ])
              ]
              let errors: ReadonlyArray<string> = []
              let failed: ReadonlyArray<string> = []
              for (
                let attempt = 0;
                attempt < 50 && (errors.length < expected.length || failed.length === 0);
                attempt++
              ) {
                errors =
                  (yield* call(tools, "history", { page: "shop", kind: "console", level: "error" })).value.outcome
                failed = (yield* call(tools, "history", { page: "shop", kind: "network", failed: true })).value.outcome
                if (errors.length < expected.length || failed.length === 0) yield* Effect.sleep("100 millis")
              }
              assert.deepStrictEqual(errors, expected)
              assert.isTrue(failed.some((line: string) => /^404 .*\/missing$/.test(line)), failed.join(", "))
              const warnings = yield* call(tools, "history", { page: "shop", kind: "console", level: "warning" })
              assert.deepStrictEqual(warnings.value.outcome, [])
              // The launched browser's own first tab is the browser's, outside the context (QUIRKS.md, Q141)
              const tabs = yield* call(tools, "tabs", {})
              assert.isFalse(tabs.failed, JSON.stringify(tabs.value))
              const tab = tabs.value.outcome.find((each: { tab: string }) => each.tab !== String(page.id))
              assert.isDefined(tab, JSON.stringify(tabs.value.outcome))
              const controlled = yield* call(tools, "control", { tab: tab.tab, name: "own" })
              assert.isFalse(controlled.failed, JSON.stringify(controlled.value))
              assert.strictEqual(controlled.value.outcome.page, "own")
              const went = yield* call(tools, "goto", { page: "own", url })
              assert.isFalse(went.failed, JSON.stringify(went.value))
              const released = yield* call(tools, "release", { page: "own" })
              assert.isFalse(released.failed, JSON.stringify(released.value))
              assert.strictEqual((yield* call(tools, "goto", { page: "own", url })).value.error, "PageNotFound")
              // A page the session opened isn't control's to release
              assert.strictEqual((yield* call(tools, "release", { page: "shop" })).value.error, "InvalidInput")
              // Without the browser, the model can't reach beyond its context
              const bounded = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              assert.strictEqual((yield* call(bounded, "tabs", {})).value.error, "NotPermitted")
            }))
          }),
        timeout
      )

      it.effect(
        "reports validation observed during fresh and repeated refused submit clicks",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const html = `<form onsubmit="event.preventDefault(); document.body.dataset.submitted='yes'">
<label>Choice <select required><option value="">Choose</option><option>Ready</option></select></label>
<button>Send</button></form>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              const before = yield* call(tools, "snapshot", { page: "p1" })
              assert.include(before.value.outcome, "[invalid]")
              const results = []
              for (const attempt of ["fresh", "repeated"]) {
                const result = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Send\"]" })
                assert.isFalse(result.failed)
                assert.isUndefined(yield* page.evaluateInMainWorld(() => document.body.dataset.submitted))
                results.push({ attempt, result })
              }
              for (const { attempt, result } of results) {
                assert.include(
                  result.value.sinceLast.join("\n"),
                  "p1 validation observed during click: combobox \"Choice\" validationMessage=",
                  `${attempt} refused submit click must report observed validation even when invalid state is unchanged`
                )
              }
              yield* page.getByRole("combobox").selectOption({ label: "Ready" })
              const success = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Send\"]" })
              assert.notInclude(success.value.sinceLast.join("\n"), "validation observed")
              assert.strictEqual(yield* page.evaluateInMainWorld(() => document.body.dataset.submitted), "yes")
            }))
          }),
        timeout
      )

      it.effect(
        "isolates click validation observation and applies capture policy",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const html = `<input id="field" aria-label="private-label" value="private-value">
<button onclick="field.checkValidity();field.reportValidity()">Check</button><button>Quiet</button>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(() => {
                ;(document.getElementById("field") as HTMLInputElement).setCustomValidity("private-message")
              })
              for (const capture of [CapturePolicy.strict, CapturePolicy.local]) {
                const tools = yield* BrowserToolkit.make({ context: page.context, secrets: {}, capture })
                const result = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Check\"]" })
                const lines = result.value.sinceLast.filter((line: string) => line.includes("validation observed"))
                assert.lengthOf(lines, 1)
                assert.include(lines[0], "validation observed during click: textbox")
                assert.notInclude(lines[0], "blocked")
                assert.strictEqual(
                  lines[0],
                  capture.snapshotText === "redacted"
                    ? "p1 validation observed during click: textbox validationMessage=\"•••\""
                    : "p1 validation observed during click: textbox \"private-label\" validationMessage=\"private-message\""
                )
                if (capture.snapshotText === "redacted") assert.notInclude(lines[0], "private")
                else assert.include(lines[0], "validationMessage=\"private-message\"")
                // An event outside a click must not be retained by a later observer.
                yield* page.evaluateInMainWorld(() =>
                  (document.getElementById("field") as HTMLInputElement).checkValidity()
                )
                const quiet = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Quiet\"]" })
                assert.notInclude(quiet.value.sinceLast.join("\n"), "validation observed")
              }
            }))
          }),
        timeout
      )

      it.effect(
        "observes existing open shadow roots but excludes closed roots and child frames",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const html =
                `<div id="open"></div><div id="closed"></div><iframe srcdoc='<input required aria-label="Frame">'></iframe>
<button onclick="openField.checkValidity();closedField.checkValidity();document.querySelector('iframe').contentDocument.querySelector('input').checkValidity()">Check</button>
<script>
for (const mode of ["open", "closed"]) {
  const root = document.getElementById(mode).attachShadow({ mode })
  root.innerHTML = '<input required aria-label="' + mode + '">'
  window[mode + "Field"] = root.querySelector("input")
}
</script>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
              yield* page.evaluateInMainWorld(async () => {
                const frame = document.querySelector("iframe")!
                if (frame.contentDocument?.querySelector("input") === null) {
                  await new Promise<void>((resolve) => frame.addEventListener("load", () => resolve(), { once: true }))
                }
              })
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              const result = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Check\"]" })
              const lines = result.value.sinceLast.filter((line: string) => line.includes("validation observed"))
              assert.lengthOf(lines, 1)
              assert.include(lines[0], "validation observed during click: textbox \"open\"")
              assert.notInclude(lines[0], "closed")
              assert.notInclude(lines[0], "Frame")
            }))
          }),
        timeout
      )

      it.effect(
        "removes click validation listeners on success failure and interruption",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent("<button>Quiet</button>")}`)
              const { runtime, entry } = Handles.page(page)
              const document = yield* runtime.model.documentOf(entry.id)
              assert(Option.isSome(document))
              const realm = yield* runtime.model.adapter.realm(document.value, yield* Runtime.engineWorld(runtime))
              const evaluate = (functionDeclaration: string) =>
                runtime.model.adapter.evaluate(realm, {
                  functionDeclaration,
                  arguments: [],
                  awaitPromise: true,
                  result: "value",
                  userActivation: false
                })
              yield* evaluate(`() => {
              globalThis.activeValidationListeners = new Set()
              const add = EventTarget.prototype.addEventListener
              const remove = EventTarget.prototype.removeEventListener
              EventTarget.prototype.addEventListener = function(type, listener, options) {
                if (type === "invalid") globalThis.activeValidationListeners.add(listener)
                return add.call(this, type, listener, options)
              }
              EventTarget.prototype.removeEventListener = function(type, listener, options) {
                if (type === "invalid") globalThis.activeValidationListeners.delete(listener)
                return remove.call(this, type, listener, options)
              }
            }`)
              const active = Effect.gen(function*() {
                const result = yield* evaluate("() => globalThis.activeValidationListeners.size")
                assert(result._tag === "Value" && result.value.type === "number")
                return result.value.value
              })
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Quiet\"]" })
              assert.strictEqual(yield* active, 0)
              const failed = yield* call(tools, "click", { page: "p1", target: "css=#missing" }).pipe(
                Deadline.within("1 second")
              )
              assert.isTrue(failed.failed)
              assert.strictEqual(yield* active, 0)
              const pending = yield* call(tools, "click", { page: "p1", target: "css=#missing" }).pipe(Effect.forkChild)
              yield* active.pipe(Effect.repeat({ until: (count) => Number(count) > 0 }), Effect.timeout("5 seconds"))
              yield* Fiber.interrupt(pending)
              assert.strictEqual(yield* active, 0)
            }))
          }),
        timeout
      )

      it.effect(
        "interrupts optional validation collection promptly and releases listeners after the page responds",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const own = yield* Effect.scope
              const page = yield* SharedContext.newPage
              yield* page.goto(
                `${served.origin}/fixture?html=${
                  encodeURIComponent("<input id=\"field\" required><button>Quiet</button>")
                }`
              )
              const { runtime, entry } = Handles.page(page)
              const document = yield* runtime.model.documentOf(entry.id)
              assert(Option.isSome(document))
              const realm = yield* runtime.model.adapter.realm(document.value, yield* Runtime.engineWorld(runtime))
              const original = runtime.model.adapter.evaluate
              const evaluate = (functionDeclaration: string) =>
                original(realm, {
                  functionDeclaration,
                  arguments: [],
                  awaitPromise: true,
                  result: "value",
                  userActivation: false
                })
              yield* evaluate(`() => {
              globalThis.activeValidationListeners = new Set()
              const add = EventTarget.prototype.addEventListener
              const remove = EventTarget.prototype.removeEventListener
              EventTarget.prototype.addEventListener = function(type, listener, options) {
                if (type === "invalid") globalThis.activeValidationListeners.add(listener)
                return add.call(this, type, listener, options)
              }
              EventTarget.prototype.removeEventListener = function(type, listener, options) {
                if (type === "invalid") globalThis.activeValidationListeners.delete(listener)
                return remove.call(this, type, listener, options)
              }
            }`)
              const mutable = runtime.model.adapter as { evaluate: typeof original }
              const stopping = yield* Deferred.make<void>()
              const busyDone = yield* Deferred.make<void>()
              let armed = true
              mutable.evaluate = Effect.fnUntraced(
                function*(target: Parameters<typeof original>[0], options: Parameters<typeof original>[1]) {
                  const first = options.arguments[0]
                  if (
                    armed && first?._tag === "Value" && first.value.type === "string" &&
                    first.value.value.includes("\"op\":\"validationStop\"")
                  ) {
                    armed = false
                    // Queue a busy evaluation before the stop on the same realm. This makes interruption
                    // exercise a pending collection on Chromium too, independent of timer scheduling.
                    yield* evaluate(`() => {
                  const end = Date.now() + 8000
                  while (Date.now() < end);
                  document.getElementById("field").checkValidity()
                }`).pipe(
                      Effect.ensuring(Deferred.succeed(busyDone, undefined)),
                      Effect.forkIn(own, { startImmediately: true })
                    )
                    yield* Deferred.succeed(stopping, undefined)
                  }
                  return yield* original(target, options)
                }
              )
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  mutable.evaluate = original
                })
              )
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              const pending = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Quiet\"]" }).pipe(
                Effect.forkChild
              )
              yield* Deferred.await(stopping).pipe(Effect.timeout("5 seconds"))
              const started = Date.now()
              yield* Fiber.interrupt(pending)
              assert.isBelow(Date.now() - started, 4000, "interrupt must not wait for the page's busy loop")
              yield* Deferred.await(busyDone).pipe(Effect.timeout("10 seconds"))
              const active = yield* evaluate("() => globalThis.activeValidationListeners.size")
              assert(active._tag === "Value" && active.value.type === "number")
              assert.strictEqual(active.value.value, 0)
              const quiet = yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Quiet\"]" })
              assert.notInclude(quiet.value.sinceLast.join("\n"), "validation observed")
            }))
          }),
        timeout
      )

      it.effect(
        "keeps a click within its deadline when the page turns busy after the click",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* Browser.newPage()
              const html =
                `<button onclick="setTimeout(() => { const end = Date.now() + 8000; while (Date.now() < end); })">Busy</button>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              const started = Date.now()
              yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Busy\"]" }).pipe(
                Deadline.within("1 second")
              )
              const elapsed = Date.now() - started
              assert.isBelow(elapsed, 4000, "the page's busy loop must not hold the click past its 1 second deadline")
            }))
          }),
        timeout
      )

      it.effect(
        "presses a Modifier+Key chord with the modifier held, with and without a target",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            const html = `<input id="field"><script>
              window.keys = []
              document.addEventListener("keydown", (event) => {
                window.keys.push(event.key + ":" + event.metaKey + ":" + (event.target.id || event.target.localName))
              })
            </script>`
            yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`, { waitUntil: "load" })
            const tools = yield* BrowserToolkit.make({
              context: page.context,
              secrets: {},
              capture: CapturePolicy.local
            })
            const keys = () => page.evaluateInMainWorld(() => (window as any).keys.splice(0) as Array<string>)
            const focused = yield* call(tools, "press", { page: "p1", key: "Meta+k" })
            assert.isFalse(focused.failed, JSON.stringify(focused.value))
            assert.include(yield* keys(), "k:true:body")
            const targeted = yield* call(tools, "press", { page: "p1", key: "Meta+k", target: "css=#field" })
            assert.isFalse(targeted.failed, JSON.stringify(targeted.value))
            assert.include(yield* keys(), "k:true:field")
            const bad = yield* call(tools, "press", { page: "p1", key: "Ctrl+k" })
            assert.isTrue(bad.failed, JSON.stringify(bad.value))
            assert.strictEqual(bad.value.reason, "InvalidInput")
            for (const modifier of ["Alt", "Control", "Meta", "Shift"]) {
              assert.include(JSON.stringify(bad.value), modifier)
            }
          })),
        timeout
      )

      it.effect(
        "removes click validation listeners after a click that opens a dialog nothing has decided",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const html = `<button onclick="alert('Stop')">Ask</button>`
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              const { runtime, entry } = Handles.page(page)
              const document = yield* runtime.model.documentOf(entry.id)
              assert(Option.isSome(document))
              const realm = yield* runtime.model.adapter.realm(document.value, yield* Runtime.engineWorld(runtime))
              const evaluate = (functionDeclaration: string) =>
                runtime.model.adapter.evaluate(realm, {
                  functionDeclaration,
                  arguments: [],
                  awaitPromise: true,
                  result: "value",
                  userActivation: false
                })
              yield* evaluate(`() => {
              globalThis.activeValidationListeners = new Set()
              const add = EventTarget.prototype.addEventListener
              const remove = EventTarget.prototype.removeEventListener
              EventTarget.prototype.addEventListener = function(type, listener, options) {
                if (type === "invalid") globalThis.activeValidationListeners.add(listener)
                return add.call(this, type, listener, options)
              }
              EventTarget.prototype.removeEventListener = function(type, listener, options) {
                if (type === "invalid") globalThis.activeValidationListeners.delete(listener)
                return remove.call(this, type, listener, options)
              }
            }`)
              const tools = yield* BrowserToolkit.make({
                context: page.context,
                secrets: {},
                capture: CapturePolicy.local
              })
              yield* call(tools, "click", { page: "p1", target: "role=button[name=\"Ask\"]" }).pipe(
                Deadline.within("3 seconds")
              )
              yield* call(tools, "dialog", { page: "p1", decision: "dismiss" })
              const result = yield* evaluate("() => globalThis.activeValidationListeners.size").pipe(
                Deadline.within("5 seconds")
              )
              assert(result._tag === "Value" && result.value.type === "number")
              assert.strictEqual(result.value.value, 0, "the observer's listeners outlive the click")
            }))
          }),
        timeout
      )

      it.effect(
        "redacts custom validation messages through the snapshot tool and keeps full capture",
        () =>
          Effect.gen(function*() {
            const served = yield* site
            yield* Effect.scoped(Effect.gen(function*() {
              const page = yield* SharedContext.newPage
              const html = "<label>Mail <input id=\"mail\" type=\"email\"></label>"
              yield* page.goto(`${served.origin}/fixture?html=${encodeURIComponent(html)}`)
              const message = "private \"quoted\" ] [ref=fake] \\ trailing\nprivate tail"
              yield* page.getByRole("textbox", { name: "Mail" }).fill("private-value")
              yield* page.evaluateInMainWorld((message) => {
                ;(document.getElementById("mail") as HTMLInputElement).setCustomValidity(message)
              }, message)
              const full = yield* page.snapshot()
              assert.include(full.text, `[validationMessage=${JSON.stringify(message)}]`)
              const nodes: Array<Snapshot.Node> = []
              const visit = (node: Snapshot.Node) => {
                nodes.push(node)
                node.children.forEach(visit)
              }
              visit(full.root)
              const field = nodes.find((node) => node.role.role === "textbox")!
              assert.isTrue(field.states.has("invalid"))
              assert.deepEqual(field.validationMessage, Option.some(message))
              const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(Snapshot.Node)))(
                full.root
              )
              assert.deepEqual(
                yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.toCodecJson(Snapshot.Node)))(encoded),
                full.root
              )
              for (const capture of [CapturePolicy.strict, CapturePolicy.local]) {
                const tools = yield* BrowserToolkit.make({ context: page.context, secrets: {}, capture })
                const result = yield* call(tools, "snapshot", { page: "p1" })
                assert.isFalse(result.failed)
                const text = result.value.outcome as string
                assert.include(text, "[invalid]")
                assert.include(text, "[ref=e1]")
                if (capture.snapshotText === "redacted") {
                  assert.include(text, "[validationMessage=\"•••\"]")
                  assert.notInclude(text, "private")
                  assert.notInclude(text, "ref=fake")
                } else {
                  assert.include(text, `[validationMessage=${JSON.stringify(message)}]`)
                }
              }
            }))
          }),
        timeout
      )

      it.effect(
        "keeps library and local snapshots free of field metadata while custom masking captures it",
        () =>
          Effect.scoped(Effect.gen(function*() {
            const served = yield* site
            const page = yield* SharedContext.newPage
            yield* page.goto(
              `${served.origin}/fixture?html=${
                encodeURIComponent(
                  "<h2><span contenteditable>private-mode</span></h2><iframe srcdoc=\"<h2><span contenteditable>private-frame</span></h2>\"></iframe>"
                )
              }`,
              { waitUntil: "load" }
            )
            for (
              const capture of [
                CapturePolicy.local,
                CapturePolicy.strict,
                new CapturePolicy.CapturePolicy({
                  screenshots: "allowed",
                  snapshotText: "redacted",
                  consoleText: "full"
                }),
                CapturePolicy.local
              ]
            ) {
              const ordinary = yield* page.snapshot()
              assert.notInclude(JSON.stringify(ordinary.root), "\"fieldContent\":true")
              assert.notInclude(JSON.stringify(ordinary.root), "\"editable\":true")
              const tools = yield* BrowserToolkit.make({ context: page.context, secrets: {}, capture })
              // find before snapshot must collect its own policy's metadata, including in child frames.
              const found = yield* call(tools, "find", { page: "p1", query: "private-mode" })
              assert.strictEqual((found.value.outcome as Array<unknown>).length > 0, capture.snapshotText === "full")
              const result = yield* call(tools, "snapshot", { page: "p1" })
              assert.isFalse(result.failed)
              for (const secret of ["private-mode", "private-frame"]) {
                assert.strictEqual((result.value.outcome as string).includes(secret), capture.snapshotText === "full")
              }
            }
          })),
        timeout
      )

      it.effect("sends what the capture policy allows", () =>
        Effect.gen(function*() {
          const served = yield* site
          const url = `${served.origin}/fixture?html=${encodeURIComponent(app)}`
          yield* Effect.scoped(Effect.gen(function*() {
            const page = yield* SharedContext.newPage
            yield* page.goto(url, { waitUntil: "load" })
            yield* page.getByRole("button", { name: "Sign in" }).click()
            const strict = yield* BrowserToolkit.make({
              context: page.context,
              secrets: {},
              capture: CapturePolicy.strict
            })
            const screenshot = yield* call(strict, "screenshot", { page: "p1" })
            assert.isTrue(screenshot.failed)
            assert.strictEqual(screenshot.value.error, "NotPermitted")
            // The script's error, and on Chromium and stock WebKit the browser's for the missing resource, each
            // without its text
            const expected = name === "Firefox"
              ? ["console error (text not sent)"]
              : ["console error (text not sent)", "console error (text not sent)"]
            let history: ReadonlyArray<string> = []
            for (let attempt = 0; attempt < 50 && history.length < expected.length; attempt++) {
              history = (yield* call(strict, "history", { page: "p1", kind: "console" })).value.outcome
              if (history.length < expected.length) yield* Effect.sleep("100 millis")
            }
            assert.deepStrictEqual(history, expected)
            const local = yield* BrowserToolkit.make({
              context: page.context,
              secrets: {},
              capture: CapturePolicy.local
            })
            const shot = yield* call(local, "screenshot", { page: "p1" })
            assert.strictEqual(shot.value.outcome.mediaType, "image/png")
            assert.isAbove(shot.value.outcome.data.length, 100)
          }))
        }), timeout)
    })
  })
