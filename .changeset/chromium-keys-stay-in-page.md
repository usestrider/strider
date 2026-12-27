---
"@usestrider/browser": minor
---

On Chromium, a key sent with `press`, `pressSequentially`, or `hold` now goes to the page only. It no longer runs the
browser's own shortcuts, so a page gets keys such as `Control+T` and `F5` that the browser took before, and on macOS an
unhandled `Delete` or `Escape` no longer opens `chrome://help`. What stops working: `F5` and `Control+R` no longer
reload, `Alt+ArrowLeft` no longer goes back, and `Escape` no longer leaves fullscreen or releases pointer lock. Use
`page.reload`, `page.back`, and `document.exitFullscreen()` or `document.exitPointerLock()` in the page instead.
