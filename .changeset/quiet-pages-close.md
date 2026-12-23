---
"@usestrider/browser": patch
---

A call on a page or element that the browser refuses or drops while Strider knows the page is closing, or after it has ended, now fails as `TargetGone` with the page's reason, rather than as a protocol `BackendFailure`. This covers screenshots, PDFs, the accessibility tree, activating a page, collecting garbage, setting input files, element geometry, and finding an iframe's frame.
