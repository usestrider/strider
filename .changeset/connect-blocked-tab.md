---
"@usestrider/browser": patch
---

A tab or cross-site iframe that has a dialog open, or a script busy, when Strider connects to a running browser is no longer given up after 30 seconds. On Chromium a tab was lost with `TargetGone` and an iframe stayed at `about:blank`, on stock WebKit the tab never answered again, and on Firefox it never read as loaded. It now works once it is unblocked, and until then a call's `Timeout` says the page hasn't answered since Strider attached.
