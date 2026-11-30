---
"@usestrider/browser": patch
---

`Expect.toHaveURL` takes `waitUntil`, as `goto` does: with `"domContentLoaded"` or `"load"`, it passes once the URL
matches and the page's current document has reached that load state, and a failure reports each URL with its
document's `readiness`. `"commit"`, the default, checks the URL alone, as before.

An expectation that runs while locator handlers are registered, and whose deadline passes after it has made a check
while it waits for a handler, now fails with `ExpectationFailed` and its observations instead of `Timeout`, as it
does without handlers.
