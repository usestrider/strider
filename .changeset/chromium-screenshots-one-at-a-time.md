---
"@usestrider/browser": patch
---

On Chromium, screenshots of one page started together now each return their own image. Chromium applies a capture's
clip to the whole page while it captures, so overlapping clipped screenshots of one page all returned the last clip's
image. Screenshots of one Chromium page now run one at a time: each waits, within its own deadline, until Chromium has
answered the one before it or given up on it, even if that one's caller was interrupted or timed out, or until the
page's main document is replaced. Screenshots of different pages still run together.
