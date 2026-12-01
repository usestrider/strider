---
"@usestrider/browser": patch
---

Firefox now takes `scale: "css"` in `page.screenshot`, where it was `Unsupported` (`screenshot.cssScale`): the
viewport, a clip, or the full page comes back at one image pixel per CSS pixel, a clip's sides truncated to whole CSS
pixels, as on Chromium, and a clip that meets the area at least one CSS pixel per side, moved inward at the area's
edge. Strider gives `browsingContext.captureScreenshot` the area's CSS size as its `imageSize`, and
Firefox paints the area to fit it. Firefox only scales a capture down, so at a device pixel ratio below 1 a CSS-pixel
capture is still `Unsupported` there, and `screenshot.cssScale` is partial on Firefox.
