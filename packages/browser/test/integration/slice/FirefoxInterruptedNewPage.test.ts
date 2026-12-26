/** An interrupted `newPage` on an attached Firefox (`interruptedNewPage.ts`). */
import { Firefox } from "@usestrider/browser/firefox"
import { firefoxStartable } from "./connectionState.ts"
import { attachedInterruptedNewPage } from "./interruptedNewPage.ts"

attachedInterruptedNewPage("Firefox", firefoxStartable((endpoint) => Firefox.layerConnect(endpoint)))
