---
"@usestrider/browser": patch
---

Chromium: screenshot clips and elements now show the part of the page named where the page scrolls to negative
coordinates, as a right-to-left page wider than its viewport does. They showed the part left of or above it, by as
much as the page overflows.
