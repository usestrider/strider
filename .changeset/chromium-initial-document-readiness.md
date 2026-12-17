---
"@usestrider/browser": patch
---

On Chromium, a page created with `newPage`, a `noopener` popup, and a page Strider attaches to after it loaded now
report their documents' readiness, child frames' included, instead of staying `loading`, so a wait for the page to
load returns rather than timing out.
