---
"@usestrider/browser": patch
---

Fix a Chromium page that could crash, or lose emulated focus in one of its frames, when a frame is removed or navigates, or when a popup closes. Chromium keeps focus emulation once per page in each renderer, and turns it off when any session that turned it on closes. On Chromium builds without commit fa7ae2505fff, a frame that navigates into the page's renderer can still crash the page if it's removed before Strider switches its focus emulation off.
