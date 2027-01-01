---
"@usestrider/browser": patch
---

On Chromium, the `initScripts.reusedWindow` capability now reports `partial`, as it does on Firefox: an init script doesn't run again in the first document of a same-origin popup that keeps its opener, or of a same-origin iframe whose window the page reads before it loads. Firefox's description of it now says that of popups only one that keeps its opener is missed.
