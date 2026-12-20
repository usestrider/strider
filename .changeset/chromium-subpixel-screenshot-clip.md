---
"@usestrider/browser": patch
---

Chromium screenshots at CSS and device scale now expand a clip side that would round to zero image pixels. The clip
moves inward as needed to capture a pixel at the edge, and clips inside the viewport can include its scrollbars.
