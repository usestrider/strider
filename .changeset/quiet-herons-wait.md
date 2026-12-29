---
"@usestrider/browser": patch
---

On stock WebKit, an evaluation, action, or read right after a page load fails now waits for WebKit's error page,
when the browser shows one, and runs in it. Before, it could fail with `TargetGone` because the error page replaced
the document while it was on its way. The navigation itself still fails at once.
