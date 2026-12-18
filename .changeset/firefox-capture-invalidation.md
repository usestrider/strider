---
"@usestrider/browser": minor
---

On Firefox, a `page.screenshot` whose page commits a new main document before Firefox replies now fails with `Page.CaptureInvalidated`, naming both documents, as on Chromium, instead of passing Firefox's own rejection through as a `BackendFailure`. An image Firefox returns after such a replacement is refused the same way, since nothing says which document it painted. To skip such a capture, catch `Page.PageError` with reason `CaptureInvalidated`, as in `Effect.catchReason("PageError", "CaptureInvalidated", () => Effect.succeedNone)`; nothing retries it.

On Firefox, each navigation a page makes to its own URL, such as `location.href = location.href`, is now recorded as a new document, with its own `DocumentCommitted` and realms, instead of being taken for a repeat of the current one.
