---
"@usestrider/browser": patch
---

On headless Linux and macOS Chromium, a popup whose opener gave `window.open` both a width and a height now has that
size, instead of its context's viewport, keeping the viewport's scale and mobile setting, including under a viewport
the context declares later. A call naming one side only, a size the browser didn't give the popup's window, or a
headed or unmeasured platform leaves the popup at its context's viewport. A viewport declared on the popup itself
still sizes it. On Firefox, which doesn't report a popup's window features, such a popup keeps its context's viewport.
