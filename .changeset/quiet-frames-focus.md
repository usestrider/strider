---
"@usestrider/browser": patch
---

Fix a Chromium page crashing, or a frame losing its emulated focus, as another frame of the page is removed, navigates, or its popup closes. Chromium keeps focus emulation once per page in each renderer and turns it off as any session that turned it on closes (the crash is fixed in Chromium by commit fa7ae2505fff). Until then, a frame that navigates into the page's renderer and is removed before Strider can switch its focus emulation off can still crash the page.
