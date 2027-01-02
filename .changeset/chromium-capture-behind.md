---
"@usestrider/browser": patch
---

On Chromium, a screenshot of a page behind another page of its context, such as a popup's opener, is now answered. It
could go unanswered until the operation's deadline. The page isn't brought to the front.
