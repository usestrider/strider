---
"@usestrider/browser": patch
---

On Chromium, `goto` in a context other than the browser's default one fails with `Unsupported` for
`chrome://apps`, `chrome://extensions`, `chrome://help`, `chrome://history`, `chrome://password-manager`, and
`chrome://settings`, in any spelling, instead of sending a navigation that makes the browser exit. The default
context still opens them.
