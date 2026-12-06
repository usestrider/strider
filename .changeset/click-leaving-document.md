---
"@usestrider/browser": patch
---

On Chromium, a click or another guarded pointer action whose gesture starts a navigation to another document now returns once its gesture is sent, instead of running to its deadline. After the gesture the action learns whether anything covering the element caught it, and Chromium holds the answer to any call into a page that is loading another document until that navigation ends. The page now sends that answer as an event as soon as the gesture's first event decides it. A caught gesture still checks again, and `check` and `uncheck` still read the element's state after their click.
