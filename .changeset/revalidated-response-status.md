---
"@usestrider/browser": patch
---

A revalidated response reports the status the server sent, 304, served by the network. On Chromium, a reloaded document revalidated with a 304 was reported with the cached response's 200; on stock WebKit, a revalidated subresource's 304 was reported as served by the cache.
