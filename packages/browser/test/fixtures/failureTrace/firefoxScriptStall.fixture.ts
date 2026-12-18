import { beforeAll, it } from "vitest"
import { connection } from "../../integration/failureTrace.ts"

let shared: ReturnType<typeof connection>
beforeAll(() => {
  shared = connection("shared-firefox-script-stall")
})

it("retains firefox-script-stall diagnostics on pass when passing retention is enabled", () => {
  const own = connection("firefox-script-stall")
  own("send", "RAW_TRAFFIC_DROPPED")
  own("firefox-script-stall-start", { call: { method: "script.callFunction" }, unansweredMs: 10_000 })
  own("firefox-script-stall", { artifact: "firefox-script-stall-1-1.json" })
  shared("firefox-script-stall", { artifact: "firefox-script-stall-1-2.json" })
})
