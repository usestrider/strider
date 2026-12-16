---
"@usestrider/browser": patch
---

On Chromium, a `page.close({ runBeforeUnload: true })` that a handler refuses now fails with `CloseCanceled` only
once the browser has ended the close, so a close or `goto` made right after it prompts again, including when a
cross-site frame's `beforeunload` handler opened the prompt. Before, Chromium could fold that next close or
navigation into the refused one, and it timed out without a prompt.
