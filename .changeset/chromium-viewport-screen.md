---
"@usestrider/browser": patch
---

On Chromium, a declared viewport now sets the page's screen too: `screen.width`, `height`, `availWidth`, and `availHeight` read the viewport's size, and a mobile viewport turns the screen by its shape (`landscape-primary` at 90 degrees when wider than tall, `portrait-primary` at 0 otherwise), so `screen.orientation`, `window.orientation`, and `orientationchange` follow it. Before, they kept the real window's values.
