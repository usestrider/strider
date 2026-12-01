---
"@usestrider/browser": minor
---

While locator handlers are registered, an expectation whose own deadline passes while it waits for them now fails
with `ExpectationFailed` and its observations, as it does without handlers. Before, it failed with `Timeout`: for
example, `Expect.toSatisfy` with a handler whose callback was still running at the expectation's deadline. A
callback that runs out of a shorter deadline of its own still ends the expectation with that `Timeout`, unwrapped.
Code that caught `Timeout` from an expectation in that case catches `ExpectationFailed` instead.
