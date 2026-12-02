// Summarizes first-page-trace.ts output: per library, each command sent in the window, its round trip and order.
import * as fs from "node:fs"
const attempts = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const by = {}
for (const a of attempts) {
  const sends = new Map()
  const rows = []
  for (const e of a.events) {
    const m = e.message
    const k = `${m.sessionId ?? ""}:${m.id}`
    if (e.dir === "send") sends.set(k, { at: e.at, method: m.method, params: m.params, session: m.sessionId })
    else if (m.id !== undefined && sends.has(k)) {
      const s = sends.get(k)
      if (s.at >= a.start && s.at <= a.end) rows.push({ method: s.method, sentMs: s.at - a.start, rtt: e.at - s.at, session: !!s.session, params: s.params })
    }
  }
  const late = a.events.filter((e) => e.dir === "recv" && e.message.method && e.at >= a.start && e.at <= a.end).map((e) => e.message.method)
  ;(by[a.library] ??= []).push({ window: a.end - a.start, rows, events: late })
}
for (const [lib, list] of Object.entries(by)) {
  const w = list.map((x) => x.window).sort((p, q) => p - q)
  console.log(`\n## ${lib}: window median ${w[Math.floor(w.length / 2)].toFixed(1)} ms over ${w.length}`)
  const r = list[Math.floor(list.length / 2)] // representative attempt
  for (const x of list[list.length - 1].rows) {
    const extra = x.method === "Page.addScriptToEvaluateOnNewDocument" ? ` world=${x.params?.worldName ?? ""} len=${(x.params?.source ?? "").length}` :
      x.method === "Runtime.evaluate" || x.method === "Runtime.callFunctionOn" ? ` ${(x.params?.expression ?? x.params?.functionDeclaration ?? "").slice(0, 60).replace(/\s+/g, " ")}` : ""
    console.log(`${x.sentMs.toFixed(1).padStart(7)}  rtt ${x.rtt.toFixed(1).padStart(6)}  ${x.session ? "S" : "B"} ${x.method}${extra}`)
  }
  const counts = {}
  for (const a of list) for (const x of a.rows) (counts[x.method] ??= []).push(x.rtt)
  console.log(`-- per method over all attempts: count/attempt, median rtt`)
  for (const [m, v] of Object.entries(counts)) { v.sort((p, q) => p - q); console.log(`  ${m}: ${(v.length / list.length).toFixed(1)} x, ${v[Math.floor(v.length / 2)].toFixed(1)} ms`) }
  console.log(`-- events received in window (last attempt): ${JSON.stringify(Object.entries(list[list.length-1].events.reduce((c, e) => (c[e] = (c[e] ?? 0) + 1, c), {})))}`)
}
