---
"@usestrider/browser": patch
---

On Chromium, a header a route changes now reaches the redirects of a `keepalive` fetch whose document is replaced or removed before the server answers, or that a script aborts. They went out without it.
