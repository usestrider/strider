---
"@usestrider/browser": patch
---

On Firefox, a screenshot taller than 65535 pixels now fails with `InvalidInput` naming `area`, with Firefox's message,
instead of reporting `browsingContext.captureScreenshot` as unsupported. An `Unsupported` failure that comes from the
browser now keeps the browser's message in its hint.
