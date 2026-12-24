---
"@usestrider/browser": patch
---

A failure's `diagnostics.operationId` now leads to its operation: the operation's span carries it as
`browser.operation.id`, and so does its step in a trace. Failed launches and connects, which all had the id `launch`,
now have ids of their own, and a dialog or file chooser handler decision's own failures share its id, while an
operation the handler runs keeps its own. Traces gain the attribute on the operations they record.
