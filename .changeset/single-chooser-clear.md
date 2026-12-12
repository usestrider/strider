---
"@usestrider/browser": patch
---

`FileChooser.choose([])` clears a single file chooser's input, as it already did for a multiple one, instead of failing with `InvalidInput` and canceling the chooser. A single chooser given two or more files is still canceled with `InvalidInput`.
