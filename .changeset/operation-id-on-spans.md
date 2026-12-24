---
"@usestrider/browser": patch
---

A failure's `diagnostics.operationId` now leads to its operation: the operation's span carries it as
`browser.operation.id`, and so does its step in a trace. Failed launches and connects, which all had the id `launch`,
now have ids of their own, and a dialog or file chooser handler's decision and its own failures share one id, while an
operation the handler runs keeps its own. Traces gain the attribute on the operations they record. A file chooser
decision that fails while its files are being set now reports in `diagnostics.dispatch` that they may have been set,
where it could say nothing was sent.
