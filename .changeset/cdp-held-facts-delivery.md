---
"@usestrider/browser": patch
---

On Chromium, wait for held document facts to reach the model before returning from operations such as `evaluate`,
`dispatchInput`, `setInputFiles`, `contentFrame`, `realm`, `settled`, `createPage`, `createUserContext`, and
`activatePage`. Before, when Chromium delivered a child frame's `Network.responseReceivedExtraInfo` after
`Page.frameNavigated` and the reply to an evaluation awaiting `frame.onload`, the evaluation could return before the
new document's commit and navigation reached `page.frames` and `PageNavigation.history`.
