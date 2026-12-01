---
"@usestrider/browser": patch
---

Stock WebKit takes JPEG and WebP screenshots. Its inspector writes PNG only, so such a capture is that PNG re-encoded in the page by WebKit's own encoder (`createImageBitmap` and `OffscreenCanvas`), which fetches nothing, so a page's Content-Security-Policy doesn't block it. `quality` applies as on the other browsers, and `screenshot.format` is supported there. A WebKit build whose encoder lacks a format writes PNG in its place, which the capture refuses as `Unsupported`.
