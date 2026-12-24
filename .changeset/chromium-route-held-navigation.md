---
"@usestrider/browser": patch
---

On Chromium, a route added while a page's navigation waits on the server is now in force when `route` returns: a
request the old document started in the first milliseconds afterwards could reach the server.
