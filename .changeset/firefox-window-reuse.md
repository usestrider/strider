---
"@usestrider/browser": patch
---

On Firefox, a page you create reuses the window of a page that closed, in any context, rather than building a new window each time. The page is still alone in its window and keeps rendering. The browser keeps at most two idle windows, so a headed Firefox can show up to two blank windows; they close with the browser, and as Strider disconnects from a browser it didn't launch. Creating and closing pages is faster, and the commands sent to a new page no longer wait behind Firefox building its window.
