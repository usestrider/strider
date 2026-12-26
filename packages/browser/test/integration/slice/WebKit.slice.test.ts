import { bindings } from "./bindings.ts"
import { locatorHandlers } from "./locatorHandlers.ts"
/**
 * The slices against stock WebKit, through the public layer: WebKitGTK's MiniBrowser (`browsers.ts`)
 * launched in automation mode, on an X server of the layer's own (`stockWebKit.ts`), with Node's sockets
 * (`sockets.ts`).
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { assert } from "@effect/vitest"
import { WebKit } from "@usestrider/browser/webkit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { webkitgtk } from "../browsers.ts"
import { socketConnector } from "../sockets.ts"
import { useXvfb } from "../stockWebKit.ts"
import { anyFrame } from "./anyFrame.ts"
import { attaching } from "./attaching.ts"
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
import { storageExport } from "./storageExport.ts"
import { storageReplacement } from "./storageReplacement.ts"
import { styleTags } from "./styleTags.ts"
import { tooling } from "./tooling.ts"
import { toolkit } from "./toolkit.ts"
import { webauthn } from "./webauthn.ts"

// The X server comes up before the browser, and goes after it
const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))

const backend = WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector, display))
)

const name = "WebKit"

slice(name, backend, (info) => {
  assert.strictEqual(info.product, "MiniBrowser (stock WebKit)")
  assert.strictEqual(info.version, webkitgtk.version)
})
events(name, backend)
modules(name, backend)
interaction(name, backend)
anyFrame(name, backend)
declarations(name, backend)
contents(name, backend)
tooling(name, backend)
recordings(name, backend)
toolkit(name, backend)
deadlines(name, backend)
interruptedNewPage(name, backend)
attaching(name, backend, Option.none())

webauthn("WebKit", backend)

locatorHandlers("WebKit", backend)
requestBodies("WebKit", backend)
requestTiming("WebKit", backend)

storageExport("WebKit", backend)
storageReplacement("WebKit", backend)
requestSizes("WebKit", backend)
repeatedHeaders("WebKit", backend)
responseStreams("WebKit", backend)
fulfilledBodies("WebKit", backend)
styleTags("WebKit", backend)

bindings("WebKit", backend)
clientCertificates("WebKit", backend)
screenshotBaselines("WebKit", backend)
sharedContextChecks("WebKit", backend)
responseSecurityCases("WebKit", backend)
serviceWorkers("WebKit", backend)
serviceWorkerBlocking("WebKit", backend)
baseUrl("WebKit", backend)
stalledNavigation("WebKit", backend)
childFrames("WebKit", backend)
pendingNavigation("WebKit", backend)
