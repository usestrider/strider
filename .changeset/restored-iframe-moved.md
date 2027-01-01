---
"@usestrider/browser": patch
---

On Chromium, a cross-site iframe that moves to its page's site while `page.back()` restores the page now reports only its new document. Before, `frame.evaluate` in it could wait until its deadline, and `page.frames` could show the old document's URL or a child frame that was gone. The same holds for a cross-site iframe inside it, where `frame.evaluate` could also fail because its session had ended.
