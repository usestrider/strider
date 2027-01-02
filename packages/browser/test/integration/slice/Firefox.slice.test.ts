import { bindings } from "./bindings.ts"
import { locatorHandlers } from "./locatorHandlers.ts"
/**
 * The slices against Firefox, through the public layer: the pinned Firefox (`browsers.ts`), in the Nix
 * environment `pnpm test:integration` enters.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { Firefox } from "@usestrider/browser/firefox"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { afterAll } from "vitest"
import { assertPinned, firefox } from "../browsers.ts"
import * as FirefoxCrashReports from "../firefoxCrashReports.ts"
import { anyFrame } from "./anyFrame.ts"
import { attaching, firefoxAttachable } from "./attaching.ts"
import { baseUrl } from "./baseUrl.ts"
import { childFrames } from "./childFrames.ts"
import { clientCertificates } from "./clientCertificates.ts"
import { contents } from "./contents.ts"
import { deadlines } from "./deadlines.ts"
import { declarations } from "./declarations.ts"
import { events } from "./events.ts"
import { fulfilledBodies } from "./fulfilledBodies.ts"
import { interaction } from "./interaction.ts"
import { interruptedNewPage } from "./interruptedNewPage.ts"
import { modules } from "./modules.ts"
import { pendingNavigation } from "./pendingNavigation.ts"
import { recordings } from "./recordings.ts"
import { recycling } from "./recycledBrowser.ts"
import { repeatedHeaders } from "./repeatedHeaders.ts"
import { requestBodies } from "./requestBodies.ts"
import { requestSizes } from "./requestSizes.ts"
import { requestTiming } from "./requestTiming.ts"
import { responseSecurityCases } from "./responseSecurity.ts"
import { responseStreams } from "./responseStreams.ts"
import { routeRestore } from "./routeRestore.ts"
import { screenshotBaselines } from "./screenshotBaselines.ts"
import { serviceWorkerBlocking } from "./serviceWorkerBlocking.ts"
import { serviceWorkers } from "./serviceWorkers.ts"
import { sharedContextChecks } from "./sharedContextChecks.ts"
import { slice } from "./slice.ts"
import { stalledNavigation } from "./stalledNavigation.ts"
import { stalledReadProbes } from "./stalledReadProbes.ts"
import { storageExport } from "./storageExport.ts"
import { storageReplacement } from "./storageReplacement.ts"
import { styleTags } from "./styleTags.ts"
import { tooling } from "./tooling.ts"
import { toolkit } from "./toolkit.ts"
import { webauthn } from "./webauthn.ts"
import { webSocketHandshake } from "./webSocketHandshake.ts"
import { webSocketRestore } from "./webSocketRestore.ts"

// This file's Firefox writes the crash reports of a content process it kills, kept when a test fails
// (`firefoxCrashReports.ts`); the file undoes it when it ends, so later files launch Firefox as usual
afterAll(FirefoxCrashReports.optIn())

// Firefox keeps about 10 MB per window opened and closed, so a suite's browser is replaced after 100 pages when the shared context settles with nothing live (recycledBrowser.ts); suites that don't settle keep theirs.
// STRIDER_FIREFOX_RECYCLE_PAGES=0 turns the replacement off, to measure the growth it prevents.
const recyclePages = Number(process.env["STRIDER_FIREFOX_RECYCLE_PAGES"] ?? 100)
const backend = recycling(
  Firefox.layer({ executablePath: firefox.executable, prefs: { "remote.log.level": "Warn" } }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
  ),
  recyclePages > 0 ? recyclePages : Number.POSITIVE_INFINITY
)

slice("Firefox", backend, (info) => assertPinned("Firefox", info.version, firefox.version))
events("Firefox", backend)
modules("Firefox", backend)
interaction("Firefox", backend)
anyFrame("Firefox", backend)
declarations("Firefox", backend)
contents("Firefox", backend)
tooling("Firefox", backend)
recordings("Firefox", backend)
toolkit("Firefox", backend)
deadlines("Firefox", backend)
interruptedNewPage("Firefox", backend)
attaching(
  "Firefox",
  backend,
  Option.some(firefoxAttachable((endpoint) => Firefox.layerConnect(endpoint))),
  Option.some((userDataDir) =>
    Firefox.layer({ executablePath: firefox.executable, userDataDir }).pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
    )
  )
)

webauthn("Firefox", backend)

locatorHandlers("Firefox", backend)
requestBodies("Firefox", backend)
requestTiming("Firefox", backend)

storageExport("Firefox", backend)
storageReplacement("Firefox", backend)
requestSizes("Firefox", backend)
repeatedHeaders("Firefox", backend)
responseStreams("Firefox", backend)
fulfilledBodies("Firefox", backend)
sharedContextChecks("Firefox", backend)

stalledReadProbes("Firefox", backend)
styleTags("Firefox", backend)

webSocketHandshake("Firefox", backend)
routeRestore("Firefox", backend)
webSocketRestore("Firefox", backend)
bindings("Firefox", backend)
clientCertificates("Firefox", backend)
screenshotBaselines("Firefox", backend)
responseSecurityCases("Firefox", backend)
serviceWorkers("Firefox", backend)
serviceWorkerBlocking("Firefox", backend)
baseUrl("Firefox", backend)
stalledNavigation("Firefox", backend)
childFrames("Firefox", backend)
pendingNavigation("Firefox", backend)
