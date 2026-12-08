---
"@usestrider/browser": patch
---

Add the capability `initScripts.reusedWindow`, partial on Firefox: a same-origin iframe's or popup's first document keeps its initial `about:blank` window, and WebDriver BiDi runs preload scripts only in a new window, so an init script runs once, in the blank document, and the loaded document gets no run of its own. `InitScript`'s documentation states the caveat.
