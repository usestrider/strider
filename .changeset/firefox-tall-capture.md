---
"@usestrider/browser": patch
---

On Firefox, a screenshot wider or taller than 65535 pixels now fails with `InvalidInput` naming `area`, with
Firefox's message, instead of reporting `browsingContext.captureScreenshot` as unsupported. An `Unsupported` failure
the browser describes now has the browser's message as its hint.
