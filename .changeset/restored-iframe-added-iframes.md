---
"@usestrider/browser": patch
---

Chromium: a cross-site iframe that a restored cross-site iframe added, or navigated to another site, is no longer missing from `page.frames` after the page is restored again, and what it logs is reported. A log entry of an iframe added while the page was being restored is reported as that iframe's, not the page's. And where Strider reads a page's frames again after losing messages, while an iframe is moving to a process of its own, a later navigation of that iframe is no longer sent to its parent's session.
