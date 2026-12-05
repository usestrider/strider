---
"@usestrider/browser": patch
---

On Chromium, screenshots of one page started together now each return their own image. Chromium applies a capture's
clip to the whole page while it captures, so overlapping clipped screenshots of one page all returned the last clip's
image. Screenshots of one Chromium page now run one at a time, each waiting within its own deadline for the one before
it; screenshots of different pages still run together.
