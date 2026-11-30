---
"@usestrider/browser": patch
---

`Expect.toHaveURL` takes `waitUntil`, as `goto` does: with `"domContentLoaded"` or `"load"`, it passes once the URL
matches and the page's current document has reached that load state, and a failure reports each URL with its
document's `readiness`. `"commit"`, the default, checks the URL alone, as before.

While locator handlers are registered, a locator expectation the page checks, `toHaveURL` and `toHaveTitle` now fail
with `ExpectationFailed` and their observations, instead of `Timeout`, when their own deadline passes while they wait
for another handler or for a callback that runs under that deadline, as they do without handlers. A callback's own
`Timeout`, from a shorter deadline it sets, still ends the expectation unwrapped.
