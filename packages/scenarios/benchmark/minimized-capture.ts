// Minimized-window freshness and fractional-scale geometry diagnostic.
// Launches headed Chromium directly via Strider's ChromiumLauncher under private Xvfb + Openbox,
// using Strider's own CDP transport for window bounds control (no Playwright controller, no flag wrapper).
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Browser, Deadline, Pixels } from "@usestrider/browser"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Stream from "effect/Stream"
import * as assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { parseArgs } from "node:util"
import * as BrowserImpl from "../../browser/src/internal/browser.ts"
import * as CdpAdapter from "../../browser/src/internal/cdpAdapter.ts"
import * as ChromiumLauncher from "../../browser/src/internal/chromiumLauncher.ts"
import { chromiumArgs } from "../../browser/src/internal/profiles.ts"
import type * as Transport from "../../browser/src/protocol/Transport.ts"
import browsers from "../../browser/test/integration/browsers.json" with { type: "json" }
import {
  type CaptureKind,
  type CaptureVerificationResult,
  CLIP_RECT,
  cssRgb,
  FIXTURE_STATES,
  fixtureHtml,
  type FixtureState,
  type NativeMinimizedProof,
  type RuntimeViewportMetrics,
  verifyCaptureGeometryAndPixels,
  verifyMinimizedProof,
  verifyVisibleProof
} from "./minimized-capture-model.ts"

const DEFAULT_OPENBOX = "/nix/store/z62fkrxby0wqcisgxy9y78216lfxll5f-openbox-3.6.1/bin/openbox"
const DEFAULT_XPROP = "/nix/store/y24jll2rxc2ahvkxnq4bvcdaypvdb8lr-xprop-1.2.8/bin/xprop"

const parseCli = (argv: ReadonlyArray<string>) => {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      profile: { type: "string", default: "automation" },
      "screenshot-surface": { type: "string", default: "default" },
      arg: { type: "string", multiple: true, default: [] },
      openbox: { type: "string", default: DEFAULT_OPENBOX },
      xprop: { type: "string", default: DEFAULT_XPROP },
      "png-dir": { type: "string" },
      output: { type: "string", default: ".data/benchmarks/minimized-capture.json" },
      "continue-on-error": { type: "boolean", default: false },
      help: { type: "boolean", default: false }
    }
  })

  if (values.help) {
    process.stdout.write(`Usage: node packages/scenarios/benchmark/minimized-capture.ts [options]
  --profile NAME             automation (default) or concurrent
  --screenshot-surface MODE  default (default) | off | on
  --arg ARG                  extra Chromium launch arg (repeatable)
  --openbox PATH             Openbox executable (default pinned /nix/store openbox-3.6.1)
  --xprop PATH               xprop executable (default pinned /nix/store xprop-1.2.8)
  --png-dir DIR              optional directory to retain raw PNG captures
  --output PATH              JSON report path (default .data/benchmarks/minimized-capture.json)
  --continue-on-error        record individual capture errors visibly in report instead of aborting early
`)
    process.exit(0)
  }

  if (!["automation", "concurrent"].includes(values.profile)) {
    throw new Error(`--profile must be automation or concurrent (got ${values.profile})`)
  }
  const profile = values.profile as "automation" | "concurrent"
  if (!["default", "off", "on"].includes(values["screenshot-surface"])) {
    throw new Error("--screenshot-surface must be default, off, or on")
  }
  const screenshotSurface = values["screenshot-surface"] as "default" | "off" | "on"
  const disabled = chromiumArgs[profile]
    .filter((arg) => arg.startsWith("--disable-features="))
    .map((arg) => arg.slice("--disable-features=".length))
    .join(",")
  const surfaceArgs = screenshotSurface === "default"
    ? []
    : [
      screenshotSurface === "on"
        ? "--enable-features=CDPScreenshotNewSurface"
        : `--disable-features=${disabled ? `${disabled},` : ""}CDPScreenshotNewSurface`
    ]

  return {
    profile,
    screenshotSurface,
    extraArgs: [...surfaceArgs, ...values.arg],
    openbox: values.openbox,
    xprop: values.xprop,
    pngDir: values["png-dir"] === undefined ? undefined : path.resolve(values["png-dir"]),
    output: path.resolve(values.output),
    continueOnError: values["continue-on-error"]
  }
}

const config = parseCli(process.argv.slice(2))
const executablePath = process.env["STRIDER_CHROMIUM"]
const xvfbPath = process.env["STRIDER_XVFB"]
if (
  process.env["STRIDER_ENVIRONMENT"] !== "nix-integration" || executablePath === undefined || xvfbPath === undefined
) {
  throw new Error("Run `minimized-capture.ts` inside the pinned Nix integration environment")
}
assert.ok(fs.existsSync(config.openbox), `Openbox executable not found: ${config.openbox}`)
assert.ok(fs.existsSync(config.xprop), `xprop executable not found: ${config.xprop}`)

const withTimeout = <A>(promise: Promise<A>, label: string, ms = 15_000): Promise<A> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })

const captureChromiumArguments = () => {
  const processes: Array<{ pid: number; parent: number; argv: Array<string> }> = []
  const visit = (pid: number, parent: number) => {
    try {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean)
      if (path.basename(fs.readlinkSync(`/proc/${pid}/exe`)).includes("chromium")) {
        processes.push({ pid, parent, argv })
      }
      const children = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim()
      for (const child of children.split(/\s+/).filter(Boolean)) visit(Number(child), pid)
    } catch {
      // Child may exit between /proc reads.
    }
  }
  visit(process.pid, 0)
  const main = processes.filter((entry) =>
    entry.argv.includes("--remote-debugging-pipe") &&
    !entry.argv.some((arg) => arg.startsWith("--type="))
  )
  assert.equal(main.length, 1, `Expected 1 launched Chromium browser process, found ${main.length}`)
  const browser = main[0]!
  const descendants = new Set([browser.pid])
  for (const entry of processes) if (descendants.has(entry.parent)) descendants.add(entry.pid)
  return {
    pid: browser.pid,
    argv: browser.argv,
    renderers: processes
      .filter((entry) => descendants.has(entry.pid) && entry.argv.includes("--type=renderer"))
      .map((entry) => entry.argv)
  }
}

const startFixtureServer = async () => {
  const html = fixtureHtml(FIXTURE_STATES.initial)
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" })
    res.end(html)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert.ok(address !== null && typeof address === "object")
  return {
    url: `http://127.0.0.1:${address.port}/fixture`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
  }
}

const extractReplyId = (message: string): number | null => {
  const match = /^\{"id":(\d+)[,}]/.exec(message.slice(0, 64))
  return match === null ? null : Number(match[1])
}

// Start private Xvfb + Openbox
const xvfb = spawn(xvfbPath, ["-displayfd", "1", "-screen", "0", "1280x800x24", "-nolisten", "tcp"])
const display = await withTimeout(
  new Promise<string>((resolve, reject) => {
    xvfb.stdout.once("data", (d) => resolve(`:${String(d).trim()}`))
    xvfb.once("error", reject)
    xvfb.once("exit", (code) => reject(new Error(`Xvfb exited early with code ${code}`)))
  }),
  "Xvfb startup"
)

const displayEnv = { ...process.env, DISPLAY: display }
const xprop = (args: ReadonlyArray<string>): string =>
  execFileSync(config.xprop, [...args], { env: displayEnv, encoding: "utf8", timeout: 10_000 })

let wmStdout = ""
let wmStderr = ""
const wm = spawn(config.openbox, ["--sm-disable", "--startup", `${config.xprop} -root _NET_SUPPORTING_WM_CHECK`], {
  env: displayEnv
})
wm.stderr.on("data", (d) => {
  wmStderr += String(d)
})

const wmReady = await withTimeout(
  new Promise<string>((resolve, reject) => {
    wm.stdout.on("data", (d) => {
      wmStdout += String(d)
      if (/window id # 0x[1-9a-f]/i.test(wmStdout)) resolve(wmStdout.trim())
    })
    wm.once("error", reject)
    wm.once("exit", (code) => reject(new Error(`Openbox exited ${code}: ${wmStderr}`)))
  }),
  "Openbox startup acknowledgement"
)

const server = await startFixtureServer()

interface StepRecord {
  readonly label: string
  readonly stateId: FixtureState["id"]
  readonly kind: CaptureKind
  readonly minimized: boolean
  readonly captureMs: number
  readonly pngBytes?: number | undefined
  readonly pngSha256?: string | undefined
  readonly pngFile?: string | undefined
  readonly proofBefore: NativeMinimizedProof
  readonly proofAfter?: NativeMinimizedProof | undefined
  readonly verification?: CaptureVerificationResult | undefined
  readonly error?: string | undefined
}

const report: Record<string, unknown> = {
  schemaVersion: 1,
  kind: "minimized-capture-diagnostic",
  startedAt: new Date().toISOString(),
  chromium: browsers.chromium.version,
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    kernel: os.release(),
    display,
    openbox: config.openbox,
    xprop: config.xprop,
    wmReady
  },
  config: {
    profile: config.profile,
    screenshotSurface: config.screenshotSurface,
    extraArgs: config.extraArgs
  },
  steps: [] as Array<StepRecord>,
  status: "running"
}

const saveReport = () => {
  fs.mkdirSync(path.dirname(config.output), { recursive: true })
  fs.writeFileSync(config.output, `${JSON.stringify(report, null, 2)}\n`)
}

if (config.pngDir !== undefined) fs.mkdirSync(config.pngDir, { recursive: true })

try {
  let rawSend: Transport.Transport["send"] | undefined
  let nextSidecarId = 900_000_000
  const sidecarPending = new Map<
    number,
    { readonly resolve: (result: unknown) => void; readonly reject: (error: Error) => void }
  >()

  const sidecarSend = <A = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<A> =>
    new Promise<A>((resolve, reject) => {
      assert.ok(rawSend !== undefined, "Transport not connected")
      const id = nextSidecarId++
      sidecarPending.set(id, {
        resolve: (result) => resolve(result as A),
        reject
      })
      const payload = sessionId === undefined ? { id, method, params } : { id, method, params, sessionId }
      Effect.runPromise(rawSend(JSON.stringify(payload))).catch((error) => {
        sidecarPending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })

  const wrapTransport = (transport: Transport.Transport): Transport.Transport => {
    rawSend = transport.send
    return {
      closed: transport.closed,
      send: transport.send,
      messages: transport.messages.pipe(
        Stream.filter((message) => {
          const id = extractReplyId(message)
          if (id !== null) {
            const pending = sidecarPending.get(id)
            if (pending !== undefined) {
              sidecarPending.delete(id)
              const parsed = JSON.parse(message) as { result?: unknown; error?: unknown }
              if (parsed.error !== undefined) pending.reject(new Error(JSON.stringify(parsed.error)))
              else pending.resolve(parsed.result)
              return false
            }
          }
          return true
        })
      )
    }
  }

  const layer = BrowserImpl.layer(
    Effect.fnUntraced(function*(sink) {
      const { launched, transport } = yield* ChromiumLauncher.launch({
        executablePath,
        headless: false,
        startupWindow: true,
        profile: config.profile,
        args: config.extraArgs,
        env: displayEnv
      })
      return yield* CdpAdapter.connect(wrapTransport(transport), {
        sink,
        ownership: "launched",
        exited: launched.handle.exitCode
      })
    })
  ).pipe(Layer.provideMerge(NodeServices.layer))

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const browser = yield* Browser.Browser
        assert.equal(browser.info.version, browsers.chromium.version)

        // Use the headed startup window's page with NO emulation override so runtime DPR comes from
        // the real Xvfb Chromium window and minimizing drives real DOM document.visibilityState="hidden".
        const context = yield* browser.defaultContext.control
        const [page] = yield* context.pages.waitFor((pages) => pages.length > 0)
        assert.ok(page !== undefined, "Expected startup window page")
        yield* page.goto(server.url, { waitUntil: "load" })

        const launchArgs = captureChromiumArguments()
        report["launchArguments"] = launchArgs
        const browserPid = launchArgs.pid

        // Discover the native X11 window owned by our launched Chromium PID.
        const findXid = (): string | undefined => {
          const listing = xprop(["-root", "_NET_CLIENT_LIST"])
          const ids = listing.match(/0x[0-9a-f]+/gi) ?? []
          return ids.find((id) => {
            try {
              return new RegExp(`=\\s*${browserPid}\\b`).test(xprop(["-id", id, "_NET_WM_PID"]))
            } catch {
              return false
            }
          })
        }

        let xid: string | undefined
        const xidDeadline = performance.now() + 10_000
        while (xid === undefined && performance.now() < xidDeadline) {
          xid = findXid()
          if (xid === undefined) yield* Effect.promise(() => new Promise((r) => setTimeout(r, 25)))
        }
        assert.ok(xid !== undefined, `Openbox did not list a native X11 window for Chromium pid ${browserPid}`)
        const windowXid = xid

        // Discover CDP targetId and windowId through Strider's own transport.
        const { targetInfos } = yield* Effect.promise(() =>
          sidecarSend<{ targetInfos: ReadonlyArray<{ targetId: string; type: string; url: string; title: string }> }>(
            "Target.getTargets",
            { filter: [{ type: "page" }] }
          )
        )
        const pageTarget = targetInfos.find((t) => t.type === "page" && t.url === server.url) ??
          targetInfos.find((t) => t.type === "page" && t.title === "Minimized Capture Fixture")
        assert.ok(
          pageTarget !== undefined,
          `Could not find CDP page target for ${server.url}; targets=${JSON.stringify(targetInfos)}`
        )
        const { windowId } = yield* Effect.promise(() =>
          sidecarSend<{ windowId: number }>("Browser.getWindowForTarget", { targetId: pageTarget.targetId })
        )
        const { sessionId: sidecarPageSession } = yield* Effect.promise(() =>
          sidecarSend<{ sessionId: string }>("Target.attachToTarget", {
            targetId: pageTarget.targetId,
            flatten: true
          })
        )

        const readProof = Effect.fnUntraced(function*() {
          const { bounds } = yield* Effect.promise(() =>
            sidecarSend<{ bounds: NativeMinimizedProof["cdpBounds"] }>("Browser.getWindowBounds", { windowId })
          )
          const xpropNetWmState = xprop(["-id", windowXid, "_NET_WM_STATE"]).trim()
          const xpropWmState = xprop(["-id", windowXid, "WM_STATE"]).trim()
          const xpropPid = xprop(["-id", windowXid, "_NET_WM_PID"]).trim()
          const dom = yield* page.evaluateInMainWorld(() => ({
            visibilityState: document.visibilityState,
            documentHidden: document.hidden
          }))
          return {
            windowId,
            xid: windowXid,
            browserPid,
            cdpBounds: bounds,
            xpropNetWmState,
            xpropWmState,
            xpropPid,
            visibilityState: dom.visibilityState,
            documentHidden: dom.documentHidden
          } satisfies NativeMinimizedProof
        })

        const readMetrics = Effect.fnUntraced(function*() {
          const dom = yield* page.evaluateInMainWorld(() => {
            const el = document.getElementById("target-element")!
            const r = el.getBoundingClientRect()
            return {
              innerWidth: window.innerWidth,
              innerHeight: window.innerHeight,
              dpr: window.devicePixelRatio,
              elementRect: { x: r.x, y: r.y, width: r.width, height: r.height }
            }
          })
          const layout = yield* Effect.promise(() =>
            sidecarSend<{
              cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number }
            }>("Page.getLayoutMetrics", {}, sidecarPageSession)
          )
          return {
            ...dom,
            cssVisualViewport: layout.cssVisualViewport
          } satisfies RuntimeViewportMetrics
        })

        const mutateFixture = (state: FixtureState) =>
          page.evaluateInMainWorld(
            (payload: {
              bg: string
              tl: string
              tr: string
              bl: string
              el: string
              badge: string
            }) => {
              document.body.style.background = payload.bg
              document.getElementById("block-tl")!.style.background = payload.tl
              document.getElementById("block-tr")!.style.background = payload.tr
              document.getElementById("block-bl")!.style.background = payload.bl
              document.getElementById("target-element")!.style.background = payload.el
              document.getElementById("target-badge")!.style.background = payload.badge
            },
            {
              bg: cssRgb(state.background),
              tl: cssRgb(state.topLeft.rgb),
              tr: cssRgb(state.topRight.rgb),
              bl: cssRgb(state.bottomLeft.rgb),
              el: cssRgb(state.element.rgb),
              badge: cssRgb(state.badge.rgb)
            }
          )

        const captureFor = (kind: CaptureKind) => {
          const clip = {
            x: Pixels.Css.make(CLIP_RECT.x),
            y: Pixels.Css.make(CLIP_RECT.y),
            width: Pixels.Css.make(CLIP_RECT.width),
            height: Pixels.Css.make(CLIP_RECT.height)
          }
          switch (kind) {
            case "viewport-device":
              return page.screenshot()
            case "viewport-css":
              return page.screenshot({ scale: "css" })
            case "clip-device":
              return page.screenshot({ area: { clip } })
            case "clip-css":
              return page.screenshot({ area: { clip }, scale: "css" })
            case "element-device":
              // Disable rAF stability check because hidden windows pause requestAnimationFrame.
              return page.screenshot({
                area: { element: page.locator("#target-element") },
                checks: { visible: true, stable: false }
              })
            case "element-css":
              return page.screenshot({
                area: { element: page.locator("#target-element") },
                scale: "css",
                checks: { visible: true, stable: false }
              })
          }
        }

        const runStep = Effect.fnUntraced(function*(
          label: string,
          state: FixtureState,
          kind: CaptureKind,
          expectMinimized: boolean
        ) {
          const proofBefore = yield* readProof()
          if (expectMinimized) verifyMinimizedProof(proofBefore, `${label} (before)`)
          else verifyVisibleProof(proofBefore, `${label} (before)`)
          const metrics = yield* readMetrics()
          const t0 = performance.now()
          const capture = yield* Effect.exit(captureFor(kind).pipe(Deadline.within("15 seconds")))
          const captureMs = performance.now() - t0
          const png = Exit.isSuccess(capture) ? capture.value : undefined
          let pngFile: string | undefined
          if (png !== undefined && config.pngDir !== undefined) {
            pngFile = path.join(config.pngDir, `${label}.png`)
            fs.writeFileSync(pngFile, png)
          }

          const verified = Exit.isFailure(capture)
            ? Exit.failCause(capture.cause)
            : yield* Effect.exit(
              Effect.sync(() => verifyCaptureGeometryAndPixels(capture.value, kind, state, metrics, CLIP_RECT))
            )
          const verification = Exit.isSuccess(verified) ? verified.value : undefined
          const after = yield* Effect.exit(readProof())
          const proofAfter = Exit.isSuccess(after) ? after.value : undefined
          const checkedProof = Exit.isFailure(after)
            ? Exit.failCause(after.cause)
            : yield* Effect.exit(Effect.sync(() => {
              if (expectMinimized) verifyMinimizedProof(after.value, `${label} (after)`)
              else verifyVisibleProof(after.value, `${label} (after)`)
            }))
          const failures = [
            ...(Exit.isFailure(verified) ? [Cause.pretty(verified.cause)] : []),
            ...(Exit.isFailure(checkedProof) ? [`After capture: ${Cause.pretty(checkedProof.cause)}`] : [])
          ]
          const failure = failures.length === 0 ? undefined : failures.join("\n")
          const stepRecord: StepRecord = {
            label,
            stateId: state.id,
            kind,
            minimized: expectMinimized,
            captureMs,
            pngBytes: png?.byteLength,
            pngSha256: png === undefined ? undefined : createHash("sha256").update(png).digest("hex"),
            pngFile,
            proofBefore,
            proofAfter,
            verification,
            error: failure
          }
          ;(report["steps"] as Array<StepRecord>).push(stepRecord)
          saveReport()
          process.stdout.write(
            `[${config.profile}/${config.screenshotSurface}] ${label} (${kind}, ${state.id}, min=${expectMinimized}): ${
              failure === undefined
                ? `OK ${verification!.actualWidth}x${verification!.actualHeight} (dpr=${metrics.dpr}, ${
                  verification!.totalVerifiedPixels
                } px, ${captureMs.toFixed(1)} ms)`
                : `FAIL ${failure.split("\n")[0]}`
            }\n`
          )
          if (!config.continueOnError) {
            if (Exit.isFailure(verified)) return yield* verified
            if (Exit.isFailure(checkedProof)) return yield* checkedProof
          }
        })

        // 1. Bring page to front and verify visible baseline before minimizing
        yield* Effect.promise(() => sidecarSend("Page.bringToFront", {}, sidecarPageSession))
        const visibleMetrics = yield* readMetrics()
        report["visibleMetrics"] = visibleMetrics
        yield* runStep("01-visible-initial-viewport-device", FIXTURE_STATES.initial, "viewport-device", false)

        // 2. Minimize native window via Strider's own CDP transport
        yield* Effect.promise(() =>
          sidecarSend("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } })
        )

        // Wait for Chromium + Openbox to complete the native minimize transition (CDP + X11 + ICCCM + DOM hidden).
        const wmMinDeadline = performance.now() + 10_000
        while (true) {
          const proof = yield* readProof()
          try {
            verifyMinimizedProof(proof, "minimize-transition")
            break
          } catch (error) {
            if (performance.now() >= wmMinDeadline) {
              report["minimizeTransitionLastProof"] = proof
              throw error
            }
            yield* Effect.promise(() => new Promise((r) => setTimeout(r, 25)))
          }
        }

        // 3. Mutate fixture to mutated-1 WHILE MINIMIZED (zero retries, zero settling waits)
        yield* mutateFixture(FIXTURE_STATES["mutated-1"])
        const minimizedMetrics = yield* readMetrics()
        report["minimizedMetrics"] = minimizedMetrics

        // 4. Full geometry & scale matrix on mutated-1 while minimized
        yield* runStep("02-minimized-mutated1-viewport-device", FIXTURE_STATES["mutated-1"], "viewport-device", true)
        yield* runStep("03-minimized-mutated1-viewport-css", FIXTURE_STATES["mutated-1"], "viewport-css", true)
        yield* runStep("04-minimized-mutated1-clip-device", FIXTURE_STATES["mutated-1"], "clip-device", true)
        yield* runStep("05-minimized-mutated1-clip-css", FIXTURE_STATES["mutated-1"], "clip-css", true)
        yield* runStep("06-minimized-mutated1-element-device", FIXTURE_STATES["mutated-1"], "element-device", true)
        yield* runStep("07-minimized-mutated1-element-css", FIXTURE_STATES["mutated-1"], "element-css", true)

        // 5. Second mutation WHILE STILL MINIMIZED to verify consecutive freshness
        yield* mutateFixture(FIXTURE_STATES["mutated-2"])
        yield* runStep("08-minimized-mutated2-viewport-device", FIXTURE_STATES["mutated-2"], "viewport-device", true)
        yield* runStep("09-minimized-mutated2-clip-css", FIXTURE_STATES["mutated-2"], "clip-css", true)
        yield* runStep("10-minimized-mutated2-element-device", FIXTURE_STATES["mutated-2"], "element-device", true)
      })
    ).pipe(Deadline.within("120 seconds"), Effect.provide(layer))
  )

  const failedSteps = (report["steps"] as Array<StepRecord>).filter((step) => step.error !== undefined)
  report["status"] = failedSteps.length === 0 ? "passed" : "failed"
  if (failedSteps.length > 0) process.exitCode = 1
} catch (error) {
  report["status"] = "error"
  report["error"] = error instanceof Error ? error.stack ?? error.message : String(error)
  process.stderr.write(`${String(report["error"])}\n`)
  process.exitCode = 1
} finally {
  await server.close().catch(() => {})
  wm.kill("SIGTERM")
  xvfb.kill("SIGTERM")
  report["wmStdout"] = wmStdout
  report["wmStderr"] = wmStderr
  saveReport()
  process.stdout.write(`Report: ${config.output}\n`)
}
