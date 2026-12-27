import { it } from "vitest"
import { connection } from "../../integration/failureTrace.ts"
import { settings, watch } from "../../integration/stallProbe.ts"

it("retains the stall probe's ping on pass when passing retention is enabled", async () => {
  const trace = connection("stall-probe")
  trace("send", "RAW_TRAFFIC_DROPPED")
  settings.thresholdMs = 50
  await new Promise<void>((pinged) => {
    const watched = watch({ pid: 1, exitCode: null, signalCode: null }, [], trace, () => {
      // Answered once the ping's own entry is written.
      setImmediate(() => {
        watched.received(`{"id":${2 ** 28}}\0`)
        pinged()
      })
      return true
    })
    watched.sent("{\"id\":1}\0")
    watched.received("{\"id\":1}\0")
    watched.sent("{\"id\":2,\"method\":\"Runtime.evaluate\"}\0")
  })
})
