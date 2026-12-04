/** Lightweight test-only process hook; Node preloads do not load the Effect capture implementation. */
export const flags = [
  "--enable-logging=stderr",
  "--v=0",
  "--vmodule=tracing_service_impl=3,producer_client=3,producer_host=3,perfetto_traced_process=3,tracing_controller_impl=3,background_tracing*=1,child_process_launcher*=1,utility_process_host=1,render_process_host_impl=1,service_process_host*=1"
] as const

interface Capture {
  readonly directory: string
  processStarted(pid: number | undefined, args: unknown): void
  stderrChunk(chunk: unknown): void
  stderrEnd(eof: boolean): void
}
const processKey = Symbol.for("strider.integration.nativeInputProcess")
type CaptureGlobal = typeof globalThis & { [processKey]?: Capture }
export const selectProcessCapture = (capture: Capture | undefined) => {
  Object.assign(globalThis, { [processKey]: capture })
}
export const processCapture = (args: ReadonlyArray<string> | undefined): Capture | undefined =>
  args?.includes(flags[0]) ? (globalThis as CaptureGlobal)[processKey] : undefined
