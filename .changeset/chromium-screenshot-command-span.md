---
"@usestrider/browser": patch
---

On Chromium, `Browser.TraceProtocolCommands` set around a screenshot now gives its `Page.captureScreenshot` command a
span under the screenshot's.
