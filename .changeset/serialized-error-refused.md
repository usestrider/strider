---
"@usestrider/browser": minor
---

`JSHandle.Serialized` now types an `Error`, including subclasses such as `TypeError` and an Error nested in an
object, array, `Map`, or `Set`, as `NotSerializable`, matching what every backend does: the browser sends an Error
with no name, message, or stack, so evaluating `() => new Error("x")` already failed at run time with
`NotSerializable`. The `evaluate` call still compiles, but code that reads the result's `name`, `message`, or
`stack` no longer does. Return the fields instead,
`() => { const e = new Error("x"); return { name: e.name, message: e.message, stack: e.stack } }`, or use
`evaluateHandle` to keep a handle to the Error in the page. Plain data with `name` and `message` still arrives as
data. The run-time refusal now names the same fix.
