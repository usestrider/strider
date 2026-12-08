---
"@usestrider/browser": minor
---

`Locator.setInputFiles` and a file chooser's `select` now check a selection against its input, and fail with `InvalidInput` for a local folder on an input without `webkitdirectory`, and for a local file, bytes, or more than one local folder on an input with it; a `FileInput.remote` path's kind is left to the browser. On a refusal the input's selection isn't changed and no `input` or `change` event fires. Before, Chromium set a folder on a plain input as one file and dropped a file given to a directory input while reporting success, Firefox and stock WebKit set the file, and every browser's chooser took either.

`FileChooser.Pending`'s `select`, and `FileChooser.choose`, can now fail: with `FileChooserError` for a selection the chooser can't take (`InvalidInput`, or `Unsupported` for a local folder where the browser takes files only), and, when the chooser's input can't be read, with `FileChooserError` (`EvaluationThrown`, `BackendFailure`, `Unsupported`, or `PromptBlocking`), `Target.TargetGone`, or `Deadline.Timeout`. `FileChooserErrorReason` gains `Unsupported`, `EvaluationThrown`, `BackendFailure`, and `PromptBlocking`. A folder in a selection sent to an attached browser is `InvalidInput` rather than `FileUnreadable`.
