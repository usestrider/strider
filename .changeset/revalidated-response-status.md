---
"@usestrider/browser": minor
---

A revalidated response reports the status the server sent, 304, served by the network. On Chromium, a reloaded document revalidated with a 304 was reported with the cached response's 200; on stock WebKit, a revalidated subresource's 304 was reported as served by the cache.

Code that reads such a response now sees 304 where it saw 200 on Chromium, and `servedBy: "network"` where it saw `"cache"` on stock WebKit. A check that expects a 2xx status after a reload, such as `response.ok`, now fails for a revalidated page: accept 304 there too.
