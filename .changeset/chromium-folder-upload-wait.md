---
"@usestrider/browser": patch
---

On Chromium, `setInputFiles` with a folder, through a locator or a file chooser, returns once the input holds the folder's files. Before, it could return while Chromium was still listing the folder, and the input read as empty.
