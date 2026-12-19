---
"@usestrider/vitest": patch
---

`VitestBrowser.TraceOptions` takes `includeScriptBodies`, passed to `Trace.record`. Failure traces now leave out
the bodies of the scripts a page loads, as `Trace.record` does by default; `includeScriptBodies: true` keeps them.
