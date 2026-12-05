---
"@usestrider/browser": patch
---

On Firefox, a launched browser's local upload path with no file now fails with `Locator.FileUnreadable` naming the path, in `Locator.setInputFiles` and in a file chooser's decision, instead of an `Unsupported` that named `input.setFiles` as unimplemented. The docs of `Locator.setInputFiles`, `FileChooser`, and `FileInput.local` say what each browser does with such a path, and `Page.withUserGesture` notes that Firefox doesn't grant a gesture again after the page used one up until an evaluation without a gesture runs.
