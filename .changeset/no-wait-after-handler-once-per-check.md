---
"@usestrider/browser": patch
---

A locator handler registered with `noWaitAfter: true` now runs at most once per action attempt, and once per
assertion check, rather than before every check. Before, a handler whose trigger stayed visible, such as one on
`body`, ran again before each check and discarded it, so an action whose target took more than one check to become
ready, a drag's destination included, never reached its input and timed out. An action runs the handler again when it
tries again: its last check before input found the target not ready, or its input guard stopped the gesture before
the page saw it. An assertion's check after the callback runs without it, and a later check runs it again if its
trigger is visible, so an overlay that returns during the assertion is still dismissed.

An expectation whose deadline passes while it waits for a locator handler's trigger to be hidden now names that
trigger in the new `ExpectationFailed.handlerTrigger` field, and its message says it was waiting for the trigger.
