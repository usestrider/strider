/**
 * Temporary comparison, never merged: popups on Chromium with
 * `EventTimingIgnorePresentationTimeFromUnexpectedFrameSource` turned off (the `automation` profile) and left on.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert, describe, it } from "@effect/vitest"
import { Browser, Deadline, Expect, LaunchProfile, type Page, Popup } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { site } from "../adapter/harness.ts"
import { chromium } from "../browsers.ts"

const feature = "EventTimingIgnorePresentationTimeFromUnexpectedFrameSource"
const maxPopups = 1000
const batchSize = 50
const maxMs = 12 * 60_000

const on = new LaunchProfile.LaunchProfile({
  name: "automation",
  prefs: LaunchProfile.automation.prefs,
  args: LaunchProfile.automation.args.map((arg) =>
    arg.startsWith("--disable-features=")
      ? `--disable-features=${arg.slice(arg.indexOf("=") + 1).split(",").filter((name) => name !== feature).join(",")}`
      : arg
  )
})

const arms = [
  { name: "off", profile: LaunchProfile.automation },
  { name: "on", profile: on }
].map((arm) => ({
  ...arm,
  popups: 0,
  crashes: 0,
  failures: 0,
  browsers: 0,
  ms: 0,
  argv: undefined as ReadonlyArray<string> | undefined
}))

type Arm = typeof arms[number]

/** The arguments of the browser this process launched, as the system has them; none if it can't be read. */
const browserArgs = (): ReadonlyArray<string> => {
  try {
    const args = process.platform === "linux"
      ? readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).flatMap((pid) => {
        try {
          const parent = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[1]
          return parent === `${process.pid}` ? [readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")] : []
        } catch {
          return []
        }
      }).find((args) => args.some((arg) => arg.startsWith("--remote-debugging-")))
      : execFileSync("ps", ["-axww", "-o", "ppid=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith(`${process.pid} `) && line.includes("--remote-debugging-"))
        ?.split(/ (?=--)/)
    return (args ?? []).filter((arg) => arg.startsWith("--") && !arg.startsWith("--user-data-dir"))
  } catch (error) {
    console.log(`POPUPS can't list the browser's arguments: ${String(error)}`)
    return []
  }
}

const report = (label: string) =>
  console.log(
    `POPUPS ${label} ${
      JSON.stringify(
        arms.map(({ argv: _, profile: _p, ms, ...arm }) => ({ ...arm, minutes: +(ms / 60_000).toFixed(2) }))
      )
    }`
  )

const crashed = (page: Page.ObservedPage) =>
  page.status.waitFor((status) => status._tag === "Closed").pipe(
    Deadline.within("2 seconds"),
    Effect.map((status) => status._tag === "Closed" && status.reason._tag === "PageCrashed"),
    Effect.orElseSucceed(() => false)
  )

/** One browser's popups, until the batch or the arm's caps end, or something fails. */
const batch = (arm: Arm, origin: string) =>
  Effect.gen(function*() {
    const started = Date.now()
    const before = arm.ms
    const target = `${origin}/fixture?html=${encodeURIComponent("<title>Popup</title><p>Popup</p>")}`
    const opener = `<button onclick="window.open(${JSON.stringify(target).replaceAll(`"`, "&quot;")})">Open</button>`
    arm.browsers++
    let current: Page.ObservedPage | undefined
    yield* Effect.scoped(Effect.gen(function*() {
      const page = yield* Browser.newPage()
      if (arm.argv === undefined) arm.argv = browserArgs()
      yield* Effect.gen(function*() {
        yield* page.goto(`${origin}/fixture?html=${encodeURIComponent(opener)}`)
        for (let i = 0; i < batchSize && arm.popups < maxPopups && before + Date.now() - started < maxMs; i++) {
          current = undefined
          yield* Effect.scoped(Effect.gen(function*() {
            const next = yield* Popup.next(page)
            yield* page.getByRole("button", { name: "Open" }).click()
            const popup = yield* next
            current = popup
            arm.popups++
            const status = yield* popup.status.waitFor((status) =>
              status._tag === "Closed" || (status.url === target && status.document.readiness === "complete")
            )
            if (status._tag === "Closed") return yield* Effect.die(`popup closed: ${status.reason._tag}`)
            yield* popup.close()
          }))
        }
        // A crash that follows the last popup still counts.
        yield* Effect.sleep("1 second")
        yield* page.getByRole("button", { name: "Open" }).pipe(Expect.toBeVisible)
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function*() {
            const lost = (yield* crashed(page)) || (current !== undefined && (yield* crashed(current)))
            if (lost) arm.crashes++
            else arm.failures++
            console.log(
              `POPUPS ${lost ? "PageCrashed" : "other failure"} arm=${arm.name} popup=${arm.popups} at=${
                new Date().toISOString()
              }\n${Cause.pretty(cause).slice(0, 2000)}`
            )
          })
        )
      )
    }))
  }).pipe(
    Effect.provide(Layer.fresh(
      Chromium.layer({ executablePath: chromium.executable, profile: arm.profile }).pipe(
        Layer.provide(NodeServices.layer)
      )
    )),
    Effect.exit,
    Effect.flatMap((exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) {
          arm.failures++
          console.log(`POPUPS browser failure arm=${arm.name}\n${Cause.pretty(exit.cause).slice(0, 2000)}`)
        }
      })
    ),
    (run) =>
      Effect.suspend(() => {
        const started = Date.now()
        return run.pipe(Effect.ensuring(Effect.sync(() => arm.ms += Date.now() - started)))
      })
  )

describe("Chromium popups with and without the event timing feature", () => {
  it.live("counts crashes", () =>
    Effect.gen(function*() {
      const { origin } = yield* site
      const open = (arm: Arm) => arm.popups < maxPopups && arm.ms < maxMs && arm.browsers < 200
      while (arms.some(open)) {
        for (const arm of arms.filter(open)) {
          yield* batch(arm, origin)
          report("progress")
        }
      }
      const [off, onArm] = arms.map((arm) => arm.argv ?? [])
      console.log(`POPUPS args only off: ${JSON.stringify(off!.filter((arg) => !onArm!.includes(arg)))}`)
      console.log(`POPUPS args only on: ${JSON.stringify(onArm!.filter((arg) => !off!.includes(arg)))}`)
      console.log(`POPUPS args counts: off ${off!.length}, on ${onArm!.length}`)
      assert.isAbove(arms[0]!.popups + arms[1]!.popups, 0)
    }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(() => report("totals")))), { timeout: 35 * 60_000 })
})
