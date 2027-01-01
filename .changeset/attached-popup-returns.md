---
"@usestrider/browser": patch
---

On a Chromium that Strider attached to, `window.open` and a click on a link that keeps its opener no longer hang. Chromium held the new popup while reporting that it wasn't waiting, so it was never resumed.
