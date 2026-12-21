/**
 * The schema of a stack frame, which `ConsoleMessage` exports and `NetworkRequest`'s causes use. It's declared in a
 * module of its own, which imports nothing of Strider's but `Url`, since `ConsoleMessage` reaches `NetworkRequest`
 * as it loads.
 */
import * as Schema from "effect/Schema"
import * as Url from "../Url.ts"

/** One frame of a stack trace: `ConsoleMessage.StackFrame`. */
export const StackFrame = Schema.Struct({
  functionName: Schema.String,
  url: Schema.Option(Url.Url),
  line: Schema.Int,
  column: Schema.Int,
  scriptId: Schema.Option(Schema.String)
})
