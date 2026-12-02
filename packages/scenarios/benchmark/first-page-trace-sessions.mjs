// Diagnostic: summarizes first-page-trace.ts output per page session: when each attached and the commands it got.
import * as fs from "node:fs"
const attempts = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
for (const a of attempts.filter((a) => a.library === "strider")) {
  const sessions = new Map()
  const attachedAt = new Map()
  for (const e of a.events) {
    const m = e.message
    if (e.dir === "recv" && m.method === "Target.attachedToTarget") attachedAt.set(m.params.sessionId, { url: m.params.targetInfo.url, waiting: m.params.waitingForDebugger, at: (e.at - a.launchStart).toFixed(1) })
    if (e.dir === "send" && m.sessionId) {
      if (!sessions.has(m.sessionId)) sessions.set(m.sessionId, [])
      sessions.get(m.sessionId).push(`${m.method}@${(e.at - a.launchStart).toFixed(0)}`)
    }
  }
  console.log("run: browser ready at", (a.start - a.launchStart).toFixed(0), "first page at", (a.end - a.launchStart).toFixed(0))
  for (const [s, cmds] of sessions) console.log(" ", JSON.stringify(attachedAt.get(s)), cmds.join(" "))
}
