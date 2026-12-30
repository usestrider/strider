---
"@usestrider/browser": patch
---

On Chromium, what a cross-site iframe does in `pageshow` as `page.back()` or `page.forward()` restores its page from the back/forward cache is now covered by the page's routes, exposed bindings, and overrides such as extra HTTP headers and the user agent. Before, such a request could reach the server unrouted, and a binding call was lost and never settled.
