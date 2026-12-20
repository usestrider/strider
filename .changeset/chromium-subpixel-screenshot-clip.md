---
"@usestrider/browser": patch
---

Chromium screenshots at CSS and device scale now expand a clip side whose requested size rounds to zero image
pixels. That side moves inward as needed to capture a pixel at the edge. Sides that already yield a pixel keep
their position and size, and clips inside the viewport can include its scrollbars.
