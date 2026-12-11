---
"@usestrider/browser": patch
---

A video recording closed before its first frame now writes a file on Chromium and polled WebKit instead of failing with "The recording ended before receiving a frame". Chromium, whose screencast sends no frame until a static page repaints, takes a screenshot of the viewport, and WebKit lets its capture in flight finish, within the recording's finish budget. A recording still fails when its page or session ended before any frame.
