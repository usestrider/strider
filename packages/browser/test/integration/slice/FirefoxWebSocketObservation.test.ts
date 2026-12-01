/** Watching WebSockets through a page script on Firefox (`webSocketObservation.ts`). */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as NodeSocket from "@effect/platform-node/NodeSocket"
import { Firefox } from "@usestrider/browser/firefox"
import * as Layer from "effect/Layer"
import { firefox } from "../browsers.ts"
import { webSocketObservation } from "./webSocketObservation.ts"

webSocketObservation(
  "Firefox",
  Firefox.layer({ executablePath: firefox.executable }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))
  )
)
