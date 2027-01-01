---
"@usestrider/browser": patch
---

On Chromium, a page where Strider keeps a session on a cached cross-site iframe, such as one with a route, no longer loses what the iframe logged from a frame it removed in `pageshow`, or in `pagehide` as a restored page was left again, and an exception thrown there names its realm. Such an iframe also has its document when the page is restored again right after it was left. A cross-site iframe below a same-site frame of another is no longer missing on the second restore.
