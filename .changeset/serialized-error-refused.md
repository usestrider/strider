---
"@usestrider/browser": minor
---

`JSHandle.Serialized` now types an `Error`, including subclasses such as `TypeError` and an Error nested in an
object or array, as a compile error, matching what every backend does: the browser sends an Error with no name,
message, or stack, so evaluating `() => new Error("x")` already failed at run time with `NotSerializable`. Code
that returns an Error from `evaluate` no longer compiles. Return its fields instead,
`() => { const e = new Error("x"); return { name: e.name, message: e.message, stack: e.stack } }`, or use
`evaluateHandle` to keep a handle to the Error in the page. The run-time refusal now names the same fix.
