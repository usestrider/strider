---
"@usestrider/browser": minor
---

A launched browser's local upload path with no file is now refused with `Locator.FileUnreadable` naming the path in a file chooser's decision too, as `Locator.setInputFiles` already did, whenever a `FileSystem` was captured: the chooser is canceled. Before, Chromium and stock WebKit put the missing file on the input. Without a `FileSystem`, Firefox's refusal of such a path is now `Locator.FileUnreadable` naming it, instead of an `Unsupported` that named `input.setFiles` as unimplemented. `Page.withUserGesture` notes that Firefox doesn't grant a gesture again after the page used one up until an evaluation without a gesture runs.
