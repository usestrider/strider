/** An interrupted `newPage` on an attached Chromium (`interruptedNewPage.ts`). */
import { Chromium } from "@usestrider/browser/chromium"
import { chromiumStartable } from "./connectionState.ts"
import { attachedInterruptedNewPage } from "./interruptedNewPage.ts"

attachedInterruptedNewPage("Chromium", chromiumStartable((endpoint) => Chromium.layerConnect(endpoint)))
