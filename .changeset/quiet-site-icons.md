---
"@usestrider/browser": patch
---

A page no longer reports the request Firefox and Chromium make on their own for a site's `/favicon.ico` after a load: no request or response event, route call, or HAR entry, on any backend. The request goes to the network untouched. A page's own `fetch` or `<img>` of `/favicon.ico` is still reported and routed.
