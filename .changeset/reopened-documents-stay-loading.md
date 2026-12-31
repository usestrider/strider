---
"@usestrider/browser": patch
---

On Chromium, a page or frame that reopened its document with `document.open()` before Strider attached to it, as before `layerConnect` or while `page.back()` restored a cross-site iframe, is now reported as loading until it loads again, rather than complete. Evaluating in a frame that a cross-site iframe adds as `page.back()` restores it, as from a `pageshow` handler, no longer sometimes times out.
