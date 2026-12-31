---
"@usestrider/browser": patch
---

Memory no longer grows with requests still in flight when their page navigates or closes, or when their frame or worker goes away. Strider now forgets them once 1,000 newer requests have ended, so if a page restored from the back/forward cache after that finishes such a request, its end isn't reported. A request for a worker's script that is terminated while loading is kept until its page navigates or closes.
