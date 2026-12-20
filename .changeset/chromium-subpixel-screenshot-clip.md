---
"@usestrider/browser": patch
---

On Chromium, CSS-scale screenshots expand a positive subpixel clip side to one CSS pixel and shift it inward at the
edge of the capture area. A clip that overlaps the last pixel can now capture it without timing out.
