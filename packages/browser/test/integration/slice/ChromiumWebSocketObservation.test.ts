/** Watching WebSockets through a page script on Chromium (`webSocketObservation.ts`). */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { Chromium } from "@usestrider/browser/chromium"
import * as Layer from "effect/Layer"
import { chromium } from "../browsers.ts"
import { webSocketObservation } from "./webSocketObservation.ts"

webSocketObservation(
  "Chromium",
  Chromium.layer({ executablePath: chromium.executable }).pipe(Layer.provide(NodeServices.layer))
)
