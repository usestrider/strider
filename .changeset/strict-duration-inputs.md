---
"@usestrider/browser": minor
---

Reject invalid duration inputs before starting deadline-wrapped effects, typing, checking expectations, or applying network conditions.

`Deadline.within` and `Deadline.withDefaultBudget` now include `Reason.InvalidInput` in their error types. They accept zero, non-negative durations that fit in finite nanoseconds, and explicit positive infinity. If you declared an error type for a deadline-wrapped effect, include `Reason.InvalidInput` or handle that error where you set the budget.

Typing delays and network latency accept zero and must fit in finite milliseconds. Expectation intervals must be positive and fit in finite milliseconds.
