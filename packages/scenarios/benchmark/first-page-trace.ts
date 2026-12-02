// Diagnostic: lists the protocol commands each library sends from browser availability until its first configured
// page is returned. Run with first-page-trace-loader.mjs; writes JSON to the path given.
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser, LaunchProfile } from "@usestrider/browser"
import { Chromium } from "@usestrider/browser/chromium"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Scope from "effect/Scope"
import * as fs from "node:fs"
import { chromium } from "playwright-core"
import { viewport } from "../src/benchmarks/cases.ts"

const trace = (globalThis as any)[Symbol.for("strider.firstPageTrace")]
const executablePath = process.env["STRIDER_CHROMIUM"]!
const [output, runsText = "5", ...extra] = process.argv.slice(2)
const runs = Number(runsText)
const attempts: Array<unknown> = []
const window = async (library: string, launch: () => Promise<unknown>, first: () => Promise<unknown>, close: () => Promise<unknown>) => {
  trace.events = []
  const l0 = performance.now()
  await launch()
  const t1 = performance.now()
  await first()
  const t2 = performance.now()
  // Let a startup page's load finish so its late messages are visible after the window
  await new Promise((resolve) => setTimeout(resolve, 300))
  attempts.push({ library, launchStart: l0, start: t1, end: t2, events: trace.events })
  await close()
}
for (let i = 0; i < runs; i++) {
  const runtime = ManagedRuntime.make(
    Chromium.layer({ executablePath, headless: true, profile: LaunchProfile.automation, args: extra }).pipe(
      Layer.provideMerge(NodeServices.layer)
    )
  )
  const scope = Scope.makeUnsafe()
  await window(
    "strider",
    () => runtime.runPromise(Browser.Browser),
    () => runtime.runPromise(Browser.newPage({ emulation: { viewport } }).pipe(Scope.provide(scope))),
    () => runtime.dispose()
  )
  let browser: Awaited<ReturnType<typeof chromium.launch>>
  await window(
    "playwright",
    async () => (browser = await chromium.launch({ executablePath, headless: true })),
    () => browser.newPage({ viewport }),
    () => browser.close()
  )
}
fs.writeFileSync(output!, JSON.stringify(attempts))
