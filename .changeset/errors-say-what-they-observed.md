---
"@usestrider/browser": minor
---

Errors now say what they observed in their message, which is what the CLI and the agent toolkit show.
`NameTaken`, `RequestUnavailable`, `ResponseUnavailable`, `RedirectUnavailable`, `RedirectUnknown`, `Overflow`,
and `InvalidState` gain a required `hint`, which their messages include. `ProcessExited`'s message ends with the
last 20 lines of the browser's standard error. A `Timeout` without a hint ends its message with "last observed"
and the tag of its `last` when that is one of Strider's own observations; a watched value stays out of the message.
