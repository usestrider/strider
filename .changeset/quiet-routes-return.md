---
"@usestrider/browser": patch
---

On Chromium, what a cross-site iframe does in `pageshow` as `page.back()` or `page.forward()` restores its page from the back/forward cache is now covered by the page's routes, the bindings exposed before the page was left, and overrides such as extra HTTP headers and the user agent. Before, such a request could reach the server unrouted, and a binding call was lost and never settled. A restored cross-site iframe's console messages are also each reported once, those it logs in `pagehide` among them; before, those from before the page was left were reported again. A browser message, such as a blocked image, is also no longer reported again each time a cross-site iframe loads another document.
