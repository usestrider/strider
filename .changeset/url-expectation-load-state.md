---
"@usestrider/browser": patch
---

`Expect.toHaveURL` takes `waitUntil`, as `goto` does: with `"domContentLoaded"` or `"load"`, it passes once the URL
matches and the page's current document has reached that load state, and a failure reports each URL with its
document's `readiness`. `"commit"`, the default, checks the URL alone, as before.

While locator handlers are registered, an expectation now fails with `ExpectationFailed` and its observations,
instead of `Timeout`, when its own deadline passes while it waits for another handler or for a callback that runs
under that deadline, as it does without handlers. A callback's own `Timeout`, from a shorter deadline it sets, still
ends the expectation unwrapped.
