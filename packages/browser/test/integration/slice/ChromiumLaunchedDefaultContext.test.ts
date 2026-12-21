/** A Chromium launch's `defaultContext` options (`launchedDefaultContext.ts`), from one launch with its startup window. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Chromium } from "@usestrider/browser/chromium"
import * as Layer from "effect/Layer"
import { chromium } from "../browsers.ts"
import { launchedDefaultContext } from "./launchedDefaultContext.ts"

launchedDefaultContext(
  "Chromium",
  (defaultContext, process) =>
    Chromium.layer({ executablePath: chromium.executable, startupWindow: true, defaultContext, ...process }).pipe(
      Layer.provide(NodeServices.layer)
    ),
  ["bypassCSP", "interception.auth", "downloads", "acceptInsecureCerts", "userContexts.proxy.credentials"]
)
