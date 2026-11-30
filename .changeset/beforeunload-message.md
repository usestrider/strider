---
"@usestrider/browser": patch
---

A `Dialog.BeforeUnload` now has a `message`, the text the browser reports for the prompt: empty on Chromium, and
Firefox's fixed sentence. It is the browser's own, not the text a page's `beforeunload` listener sets.
