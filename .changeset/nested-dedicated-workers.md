---
"@usestrider/browser": patch
---

On Chromium and stock WebKit, a dedicated worker that another dedicated worker starts is now handed out by
`BrowserWorker.next` and listed in `page.workers`, and its console messages and evaluations reach Strider. Before,
only the page's own dedicated workers were.
