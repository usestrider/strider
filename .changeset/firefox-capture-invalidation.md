---
"@usestrider/browser": patch
---

On Firefox, a `page.screenshot` whose page commits a new main document before Firefox replies now fails with `Page.CaptureInvalidated`, naming both documents, as on Chromium, instead of passing Firefox's own rejection through as a `BackendFailure`. An image Firefox returns after such a replacement is refused the same way, since nothing says which document it painted.
