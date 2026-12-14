---
"@usestrider/browser": patch
---

On Chromium, a document's `NetworkResponse` has the headers the network received even when Chromium sends them after
the document's load has finished, which happened now and then on macOS. Before, such a response could be missing its
`Set-Cookie` fields, or have a repeated field's values out of order.
