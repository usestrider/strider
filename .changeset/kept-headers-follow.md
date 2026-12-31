---
"@usestrider/browser": patch
---

On Chromium, a header a route changes now reaches the redirects of a `keepalive` fetch whose document is replaced or removed before the server answers, or that a script aborts. They went out without it. It still doesn't where the page closes first, or where an iframe from another site sent the fetch and is replaced or removed. Such a redirect that a route matches also no longer hangs on a page with a dedicated worker.
