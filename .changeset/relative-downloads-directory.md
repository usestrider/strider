---
"@usestrider/browser": patch
---

Accept a relative `downloads: { directory }` and a relative WebKit `video.directory`. Both used to fail with `InvalidInput`, since the browser runs in a working directory of its own. Strider now resolves a relative directory against the program's working directory, with Effect's `Path`, before the browser sees it, so `{ directory: "./downloads" }` saves into `downloads` beside the program. Without `Path` in the browser's layer, a relative directory still fails with `InvalidInput`.
