---
"@usestrider/browser": patch
---

On Chromium, a click or another guarded pointer action whose gesture starts a navigation to another document now returns once its gesture is sent, instead of running to its deadline. After the gesture the action asks the page whether anything covering the element caught it, and Chromium holds the reply to any call into a page that is loading another document until that navigation ends. The page now also reports what it saw as an event as soon as the gesture's first event decides it, and the action takes whichever arrives first. A caught gesture still checks again, and `check` and `uncheck` still read the element's state after their click.
