---
"@usestrider/browser": patch
---

On Chromium, a click, or another pointer action, whose gesture starts a navigation to another document now returns once its input is sent. It ran to its deadline when the navigation started before the action had checked that its gesture landed on the element, because Chromium answers no call into a page that is loading another until that navigation ends.
