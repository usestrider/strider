---
"@usestrider/browser": patch
---

On Firefox and stock WebKit, input refused because its point is outside the viewport, as a `mouse.click` there is, no longer leaves the page's input failing. A button held while the viewport shrinks past the pointer is now released; on stock WebKit its `mouseup` arrives at the nearest point inside the viewport.

On stock WebKit, a refused `mouse.wheel` no longer adds its distance to the next one, wheels sent to two pages of a context at once each scroll by their own distance, and releasing a held button or key no longer waits for an open dialog past `Protocol.CommandTimeout`.
