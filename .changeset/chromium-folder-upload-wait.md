---
"@usestrider/browser": patch
---

On Chromium, `setInputFiles` with a folder, through a locator or a file chooser, returns once the input holds the folder's files. Before, it could return while Chromium was still listing the folder, and the input read as empty. A file chooser's handler sets them within its own deadline. A page listener that stops the event Strider waits for can still make it fail with `Deadline.Timeout` at its deadline, though the input holds the files: a `cancel`, which Chromium fires only when it declines to list the folder, stopped inside a shadow tree; any of the events from an input under a closed shadow root, stopped on the input's root; a document open before Strider attached, or replaced by `document.open()`, whose page added its listener first; and a page or frame that refused Strider's setup script.
