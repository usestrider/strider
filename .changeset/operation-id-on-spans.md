---
"@usestrider/browser": patch
---

A failure's `diagnostics.operationId` now leads to its operation: the operation's span carries it as
`browser.operation.id`, and so does its step in a trace. Failed launches and connects, which all had the id `launch`,
now have ids of their own, and a dialog or file chooser handler's decision uses one id throughout. Recordings and
traces gain that attribute on every operation.
