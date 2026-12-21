---
"@usestrider/browser": patch
---

On Chromium, a document's `NetworkResponse` has the headers and status the network received even when Chromium sends
them after the document's load has finished, which happened now and then on macOS. Before, such a response could be
missing its `Set-Cookie` fields, have a repeated field's values out of order, or say 200 for a revalidated document's
304.

When Chromium reuses a redirect from an observed prefetch, the final network hop keeps its own sent `Cookie` and
received `Set-Cookie` headers, even when both arrive after load completion. When Strider lacks enough evidence to
recognize a reused redirect, the document can still finish at load end with the headers available then.
