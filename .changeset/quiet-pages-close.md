---
"@usestrider/browser": patch
---

A call on a page or element whose page closes while the browser is still answering it now fails as `TargetGone` with the page's reason, rather than as a protocol `BackendFailure`. This covers screenshots, PDFs, the accessibility tree, activating a page, collecting garbage, setting input files, element geometry, and finding an iframe's frame.
