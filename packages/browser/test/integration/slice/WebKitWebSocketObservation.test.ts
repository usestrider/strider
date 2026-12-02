/** Watching WebSockets through a page script on stock WebKit (`webSocketObservation.ts`). */
import * as NodeServices from "@effect/platform-node/NodeServices"
import { WebKit } from "@usestrider/browser/webkit"
import * as Layer from "effect/Layer"
import { webkitgtk } from "../browsers.ts"
import { socketConnector } from "../sockets.ts"
import { useXvfb } from "../stockWebKit.ts"
import { webSocketObservation } from "./webSocketObservation.ts"

const display = Layer.effectDiscard(useXvfb()).pipe(Layer.provide(NodeServices.layer))

webSocketObservation(
  "WebKit",
  WebKit.layer({ executablePath: webkitgtk.executable }).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, socketConnector, display))
  )
)
