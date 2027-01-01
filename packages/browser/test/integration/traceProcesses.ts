/** Observe Node's owned children without adding a reader, changing stdio, or waiting for exit. */
import { ChildProcess } from "node:child_process"
import type { Readable, Writable } from "node:stream"
import { connection } from "./failureTrace.ts"
import { watch as watchGroup } from "./groupProbe.ts"
import { enabled as nativeEnabled, recordNative } from "./nativeCrash.ts"
import { processCapture } from "./nativeInputProcess.ts"
import { settings as stallProbe, watch as watchStall } from "./stallProbe.ts"
import { pipeObserver } from "./tracePipe.ts"
import { stderrText } from "./traceStderr.ts"
import type { SpawnOptions } from "./traceTransfer.ts"
import { prepareChild } from "./traceTransfer.ts"

const patched = Symbol.for("strider.integration.processObserver")
// Node's spawn, execFile and fork all reach this method; it is absent from @types/node's public surface.
const prototype = ChildProcess.prototype as ChildProcess & {
  [patched]?: boolean
  spawn(options: SpawnOptions): unknown
}
if (!prototype[patched]) {
  prototype[patched] = true
  const spawn = prototype.spawn
  prototype.spawn = function(this: ChildProcess, options: SpawnOptions) {
    // The stall probe's own ps, sample and lsof are not the suite's processes.
    if (stallProbe.spawning) return spawn.call(this, options)
    const trace = connection(`process:${options.file}`)
    prepareChild(options)
    const result = spawn.call(this, options)
    const diagnostic = processCapture(options.args)
    diagnostic?.processStarted(this.pid, options.args)
    if (diagnostic !== undefined) this.once("close", () => diagnostic.stderrEnd(false))
    trace("process-start", { command: options.file, args: options.args, pid: this.pid })
    if (nativeEnabled && options.args?.some((arg) => arg.startsWith("--remote-debugging-"))) {
      recordNative("launches.ndjson", { command: options.file, args: options.args, browserPid: this.pid })
    }
    // Observing emit leaves the existing pipe consumer in charge of flow and draining.
    if (this.stderr !== null) {
      trace("stderr-open", "Observing the existing stderr consumer")
      let observedBytes = 0
      const emit = this.stderr.emit
      this.stderr.emit = function(event: string, ...values: Array<unknown>) {
        if (event === "data") {
          const text = stderrText(values[0])
          observedBytes += Buffer.byteLength(text)
          if (diagnostic === undefined) trace("stderr", text)
          else diagnostic.stderrChunk(values[0])
        }
        if (event === "end") {
          diagnostic?.stderrEnd(true)
          trace("stderr-end", { observedBytes, nativeDiagnostic: diagnostic?.directory })
        }
        return emit.call(this, event, ...values)
      }
    } else trace("stderr-unavailable", "Process stdio configuration provides no readable stderr pipe")
    // Playwright's integration baselines use the same Chromium pipe, outside Strider's transports.
    const pipe = this.stdio?.[3] as Writable | null | undefined
    // The probe's own command goes to the pipe's write as it was, so it doesn't count as a send.
    const unobserved = pipe?.write
    const stall = stallProbe.enabled && options.args?.includes("--remote-debugging-pipe")
      ? watchStall(this, options.args, trace, (message, failed) => {
        if (pipe?.writable !== true) return false
        // The peer may have closed already. Unheard, the write's error would end the test process; once it succeeds,
        // the listener goes, so a later error meets only the transport's own.
        const heard = () => {}
        pipe.on("error", heard)
        Reflect.apply(unobserved!, pipe, [message, (error?: Error | null) => {
          if (error) failed(error)
          else pipe.removeListener("error", heard)
        }])
        return true
      })
      : undefined
    if (options.args?.includes("--remote-debugging-pipe")) {
      const input = this.stdio[3] as Writable | null
      const output = this.stdio[4] as Readable | null
      if (input !== null && input !== undefined) {
        const observe = pipeObserver(trace, "pipe-send")
        const write = input.write
        input.write = function(this: Writable, ...args: Parameters<typeof write>) {
          const chunk = args[0]
          if (typeof chunk === "string" || chunk instanceof Uint8Array) {
            observe(chunk)
            stall?.sent(chunk)
          }
          return write.apply(this, args)
        } as typeof write
      }
      if (output !== null && output !== undefined) {
        const observe = pipeObserver(trace, "pipe-receive")
        const emit = output.emit
        output.emit = function(event: string, ...values: Array<unknown>) {
          const chunk = values[0]
          if (event === "data" && (typeof chunk === "string" || chunk instanceof Uint8Array)) {
            observe(chunk)
            stall?.received(chunk)
          }
          return emit.call(this, event, ...values)
        }
      }
    }
    const emit = this.emit
    this.emit = function(event: string, ...values: Array<unknown>) {
      if (event === "exit") stall?.exited()
      if (event === "exit") trace("process-exit", { code: values[0], signal: values[1] })
      // A detached child, as the launcher spawns a browser, leads a group of its own that closing it must end.
      if (event === "exit") watchGroup(this.pid, trace)
      if (event === "error") trace("process-error", String(values[0]))
      return emit.call(this, event, ...values)
    }
    return result
  }
}
