---
"@usestrider/browser": patch
---

`Popup.opener` gives a popup's opener when the opener crashed before the popup was reported, including on Chromium
after the crashed page's session ended, and when it was a frame of that page, until the opener's context is removed.
A popup whose opener is reported after it is now closed with the scope that acquired the opener, like any other
popup. A popup no longer keeps its opener's page in memory once the opener closed or its context was removed.
