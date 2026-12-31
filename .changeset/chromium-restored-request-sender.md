---
"@usestrider/browser": patch
---

On Chromium, routes and request events missed the redirect of an iframe's request still in flight as `page.back()` restored its page from the back/forward cache, and routes could miss a redirect that paused just after its iframe was removed. Both now see them. The redirect of a restored dedicated worker's request also names that worker as its sender, not the page's main frame.
