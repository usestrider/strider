---
"@usestrider/browser": patch
---

`Popup.opener` gives a popup's opener when the opener crashed before the popup was reported, including on Chromium
after the crashed page's session ended, and when it was a frame of that page, until the opener's context is removed.
A popup newly opened by an owned page is now closed with the scope that acquired that page even when the browser
reports the page or frame that opened it after the popup, or the popup opened before `newPage` returned, and so are
the popups it opened meanwhile. A popup waiting for its scripts' settings is reported on such an opener's popups once
it is ready. A popup no longer keeps its opener's page in memory once the opener closed or its context was removed.
