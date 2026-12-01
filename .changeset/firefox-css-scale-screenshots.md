---
"@usestrider/browser": patch
---

Firefox now takes `scale: "css"` in `page.screenshot`, where it was `Unsupported` (`screenshot.cssScale`): the
viewport, a clip, or the full page comes back at one image pixel per CSS pixel. Strider gives
`browsingContext.captureScreenshot` the area's CSS size as its `imageSize`, and Firefox paints the area to fit it.
