---
"@usestrider/browser": patch
---

On Firefox, a page you create reuses the window of a page that closed, in any context, rather than building a new window each time. The page is still alone in its window and keeps rendering. The browser keeps at most two idle windows, so a headed Firefox can show up to two blank windows; they close with the browser, and as Strider disconnects from a browser it didn't launch. When a page reuses an idle window, creating it is faster and the commands sent to it don't wait behind Firefox building a window; closing a page is faster too.
