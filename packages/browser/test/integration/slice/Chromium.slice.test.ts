import { bindings } from "./bindings.ts"
import { locatorHandlers } from "./locatorHandlers.ts"
/**
 * The slices against Chromium, through the public layer: the pinned Chromium (`browsers.ts`), in the Nix
 * environment `pnpm test:integration` enters.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Chromium } from "@usestrider/browser/chromium"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { assertPinned, chromium } from "../browsers.ts"
import { anyFrame } from "./anyFrame.ts"
import { attaching, chromiumAttachable } from "./attaching.ts"
import { baseUrl } from "./baseUrl.ts"
import { childFrames } from "./childFrames.ts"
import { clientCertificates } from "./clientCertificates.ts"
import { contents } from "./contents.ts"
import { deadlines } from "./deadlines.ts"
import { declarations } from "./declarations.ts"
import { events } from "./events.ts"
import { fulfilledBodies } from "./fulfilledBodies.ts"
import { interaction } from "./interaction.ts"
import { modules } from "./modules.ts"
import { pendingNavigation } from "./pendingNavigation.ts"
import { recordings } from "./recordings.ts"
import { repeatedHeaders } from "./repeatedHeaders.ts"
import { requestBodies } from "./requestBodies.ts"
import { requestSizes } from "./requestSizes.ts"
import { requestTiming } from "./requestTiming.ts"
import { responseSecurityCases } from "./responseSecurity.ts"
import { responseStreams } from "./responseStreams.ts"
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

const backend = Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))
// For the suites with cases about the launched browser's own first tab, which Chromium opens only when asked
const windowed = Chromium.layer({ executablePath: chromium.executable, startupWindow: true }).pipe(
  Layer.provide(NodeServices.layer)
)

slice("Chromium", backend, (info) => assertPinned("Chromium", info.version, chromium.version))
events("Chromium", backend)
modules("Chromium", backend)
interaction("Chromium", backend)
anyFrame("Chromium", backend)
declarations("Chromium", windowed)
contents("Chromium", backend)
tooling("Chromium", backend)
recordings("Chromium", backend)
toolkit("Chromium", windowed)
deadlines("Chromium", backend)
attaching(
  "Chromium",
  windowed,
  Option.some(chromiumAttachable((endpoint) => Chromium.layerConnect(endpoint))),
  Option.some((userDataDir) =>
    Chromium.layer({ executablePath: chromium.executable, userDataDir, startupWindow: true }).pipe(
      Layer.provide(NodeServices.layer)
    )
  )
)

webauthn("Chromium", backend)

locatorHandlers("Chromium", backend)
requestBodies("Chromium", backend)
requestTiming("Chromium", backend)

storageExport("Chromium", windowed)
storageReplacement("Chromium", windowed)
requestSizes("Chromium", backend)
repeatedHeaders("Chromium", backend)
responseStreams("Chromium", backend)
fulfilledBodies("Chromium", backend)
sharedContextChecks("Chromium", backend)

stalledReadProbes("Chromium", backend)
styleTags("Chromium", backend)

bindings("Chromium", windowed)
clientCertificates("Chromium", backend)
screenshotBaselines("Chromium", backend)
responseSecurityCases("Chromium", backend)
serviceWorkers("Chromium", backend)
serviceWorkerBlocking("Chromium", backend)
baseUrl("Chromium", backend)
stalledNavigation("Chromium", backend)
childFrames("Chromium", backend)
pendingNavigation("Chromium", backend)
