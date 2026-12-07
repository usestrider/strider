---
"@usestrider/browser": patch
---

`Download.saveAs` creates the directories on the way to its path that don't exist yet. Before, saving into a directory that didn't exist failed with a `DownloadError` (`BackendFailure`, NotFound).
