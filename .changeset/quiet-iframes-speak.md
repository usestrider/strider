---
"@usestrider/browser": patch
---

On Chromium, report what a cross-site iframe logs and throws as `page.back()` or `page.forward()` restores its page, where the iframe then moves to its parent's renderer or is removed before the restore has finished. This holds where Strider attaches to the iframe again as soon as the page is left: where the page has a route, a binding, an init script, or an override in force (a viewport aside), or one of its cached iframes has a request in flight.
