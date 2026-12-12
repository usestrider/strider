---
"@usestrider/browser": patch
---

A trace with `network: true` no longer writes the bodies of the scripts a page loads, such as a `<script src>`'s,
which the trace viewer never runs; their entries stay, with headers and sizes. JavaScript fetched with `fetch` or
`XMLHttpRequest` keeps its body. The new `includeScriptBodies: true` option keeps script bodies. On Firefox, the
trace no longer keeps them in the browser either. `Har.record` is unchanged and records every body.
