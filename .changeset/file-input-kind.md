---
"@usestrider/browser": minor
---

`Locator.setInputFiles` and a file chooser's `select` now check a selection against its input before anything is sent, and fail with `InvalidInput` for a folder on an input without `webkitdirectory`, and for a file, or more than one folder, on an input with it. Before, Chromium set a folder on a plain input as one file and dropped a file given to a directory input while reporting success, Firefox and stock WebKit set the file, and every browser's chooser took either. `FileChooser.Pending`'s `select` can now fail with `FileChooserError`. A folder in a selection sent to an attached browser is `InvalidInput` rather than `FileUnreadable`.
