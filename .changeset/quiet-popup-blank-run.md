---
"@usestrider/browser": patch
---

On Chromium, the `initScripts.reusedWindow` capability now reports `partial`, as it does on Firefox: an init script doesn't run again in the first document of a same-origin popup that keeps its opener, or of a same-origin iframe whose window or document the page reads while it is still blank, as through `contentWindow`. Firefox's description of it now says that of popups only one that keeps its opener is missed.
