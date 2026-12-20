---
"@usestrider/browser": patch
---

On Chromium, `page.screenshot({ scale: "css" })` includes visible scrollbars. It covers the same viewport area as
`scale: "device"` at one image pixel per CSS pixel.
