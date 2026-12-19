import assert from "node:assert/strict"
import { registerHooks } from "node:module"

let timing

export const begin = () => {
  assert.equal(timing, undefined)
  timing = {}
}

export const releaseStart = () => {
  timing.releaseStart = performance.now()
}

export const releaseEnd = (value) => {
  timing.releaseEnd = performance.now()
  return value
}

export const outgoing = (message) => {
  if (!timing || !message.includes("\"method\":\"Network.configureDurableMessages\"")) return
  const { id, params } = JSON.parse(message)
  if (params !== undefined && Object.keys(params).length > 0) return
  assert.equal(timing.reset, undefined, "Only one durable-message reset is expected")
  timing.reset = { id, sent: performance.now() }
}

export const incoming = (reply) => {
  if (!timing?.reset || timing.reset.id !== reply.id) return
  assert.equal(reply._tag, "Reply", "The durable-message reset must succeed")
  assert.equal(timing.reset.replied, undefined)
  timing.reset.replied = performance.now()
}

export const finish = () => {
  const { releaseStart, releaseEnd, reset } = timing
  timing = undefined
  assert.ok(releaseStart < releaseEnd, "The response scope must close")
  if (reset) {
    assert.ok(releaseStart <= reset.sent && reset.sent < reset.replied && reset.replied <= releaseEnd)
  }
  return {
    releaseMs: releaseEnd - releaseStart,
    reset: reset
      ? {
        id: reset.id,
        sendOffsetMs: reset.sent - releaseStart,
        replyOffsetMs: reset.replied - releaseStart,
        sendToReplyMs: reset.replied - reset.sent
      }
      : null
  }
}

const replace = (source, before, after) => {
  assert.equal(source.split(before).length, 2, `Transfer timing anchor changed: ${before}`)
  return source.replace(before, after)
}

// Both workers run the same driver and hooks. The wire marks sit at pipe enqueue and decoded reply dispatch.
// The release marks bracket the original scoped effect's finalization, without changing its scope or deadlines.
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context)
    if (!url.startsWith("file:")) return result
    let source
    if (url.endsWith("/benchmarks/cases.ts")) {
      source = result.source.toString()
      const start = source.indexOf("const bodyCase =")
      const end = source.indexOf("const largeBodySize =", start)
      assert.ok(start >= 0 && end > start)
      let body = source.slice(start, end)
      body = replace(
        body,
        "return new Uint8Array(response.body)",
        "const bytes = new Uint8Array(response.body); transferTiming.releaseStart(); return bytes"
      )
      body = replace(body, "})),", "})).pipe(Effect.map(transferTiming.releaseEnd)),")
      source = source.slice(0, start) + body + source.slice(end)
    } else if (url.endsWith("/browser/src/protocol/Transport.ts")) {
      source = replace(
        result.source.toString(),
        "Queue.offerUnsafe(outbox, encoder.encode(message + \"\\0\"))",
        "transferTiming.outgoing(message); Queue.offerUnsafe(outbox, encoder.encode(message + \"\\0\"))"
      )
    } else if (url.endsWith("/browser/src/internal/protocolClient.ts")) {
      source = replace(
        result.source.toString(),
        "case \"ErrorReply\": {",
        "case \"ErrorReply\": { transferTiming.incoming(incoming);"
      )
    } else if (url.endsWith("/benchmarks/remote.ts")) {
      source = replace(
        result.source.toString(),
        "const ms = await run(value.library, value.repetition, value.warmup)",
        "if (value.library === 'strider') transferTiming.begin();\n" +
          "const ms = await run(value.library, value.repetition, value.warmup);\n" +
          "const timing = value.library === 'strider' ? transferTiming.finish() : undefined"
      )
      source = replace(source, "...value, ms", "...value, ms, transferTiming: timing")
    } else return result
    return { ...result, source: `import * as transferTiming from ${JSON.stringify(import.meta.url)};\n${source}` }
  }
})
