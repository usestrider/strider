---
"@usestrider/browser": patch
---

On Firefox and stock WebKit, input refused because its point is outside the viewport, as a `mouse.click` there is, no longer leaves the page's input failing, and on stock WebKit a refused `mouse.wheel` no longer adds its distance to the next one. A button held while the viewport shrinks past the pointer is now released; on stock WebKit its `mouseup` arrives at the nearest point inside the viewport. There too, pages of one context no longer share a mouse or a wheel: another page's pointer no longer moves where a page's button is released, and wheels on two pages at once no longer mix. A held input's release there no longer waits for an open dialog past `Protocol.CommandTimeout`.
