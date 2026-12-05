---
"@usestrider/browser": patch
---

On Chromium, a popup whose opener gave `window.open` a width or height now has that size, instead of its context's
viewport, keeping the viewport's scale and mobile setting. A viewport declared on the popup itself still sizes it. On
Firefox, which doesn't report a popup's window features, such a popup keeps its context's viewport.
