---
"@usestrider/browser": patch
---

Add WebP screenshots: `page.screenshot({ format: "webp", quality })` captures a WebP image on Chromium and Firefox, with a quality from 0 to 100 like JPEG's. Stock WebKit captures PNG only and refuses WebP as `Unsupported`.
