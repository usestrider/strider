---
"@usestrider/browser": patch
---

Add `Download.page`, `Download.path`, and `Download.delete`. `page` is the page the download came from, the `Page`
itself where the program controls it. `path` waits for the download to complete and gives the path of the file the
browser wrote. A context's default temporary download directory is removed when the context closes, and `path` then
fails with `TargetGone`; a `{ directory }` of yours keeps the file, and `path` still returns it. `delete` waits for
the download to end and removes its file, in your directory even after its context closed; running it again does
nothing, and `path`, `saveAs`, and `stream` then fail with the new `DownloadDeleted` reason. A `saveAs` already
copying when `delete` runs finishes first.
