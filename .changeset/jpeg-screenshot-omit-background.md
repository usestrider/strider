---
"@usestrider/browser": patch
---

`page.screenshot` with `format: "jpeg"` now ignores `omitBackground: true` across Chromium, Firefox, and stock WebKit,
returning a white-background JPEG instead of applying a transparent background override that flattened to black on
Chromium or failing with `Unsupported` (`screenshot.omitBackground`) on Firefox and stock WebKit. PNG and WebP keep
their existing `omitBackground` behavior on all three browsers.
