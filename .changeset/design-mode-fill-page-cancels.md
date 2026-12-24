---
"@usestrider/browser": patch
---

In a design-mode document, `fill` and `clear` now succeed and keep the page's text when a `window` listener the page
added before the fill cancels input meant for the element and writes the text itself. `clear` and `fill("")` failed
when it canceled `beforeinput`, and a `clear` whose Delete `keydown` it canceled pressed Delete a second time, wiping
the page's text while reporting success. A fill with text could insert it over the page's text on Chromium, or fail
when the listener turned design mode off there, or replaced the element on stock WebKit.
