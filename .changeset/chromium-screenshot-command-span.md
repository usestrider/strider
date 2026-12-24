---
"@usestrider/browser": patch
---

On Chromium, `Browser.TraceProtocolCommands` set around a screenshot now gives its `Page.captureScreenshot` command a
span under the screenshot's, and the other settings in force around the call, such as `Protocol.withCommandTimeout`,
now apply to that command.
