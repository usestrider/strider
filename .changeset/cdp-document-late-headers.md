---
"@usestrider/browser": patch
---

On Chromium, a document's `NetworkResponse` has the headers and status the network received even when Chromium sends
them after the document's load has finished, which happened now and then on macOS. Before, such a response could be
missing its `Set-Cookie` fields, have a repeated field's values out of order, or say 200 for a revalidated document's
304. A document reached through a redirect can still miss headers that come that late.
