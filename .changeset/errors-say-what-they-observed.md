---
"@usestrider/browser": minor
---

Errors now say what they observed in their message, which is what the CLI and the agent toolkit show.
`NameTaken`, `RequestUnavailable`, `ResponseUnavailable`, `RedirectUnavailable`, `RedirectUnknown`, `Overflow`,
and `InvalidState` gain a required `hint`, which their messages include. `ProcessExited`'s message gives the
browser's exit code when it has one and ends with the last 20 lines of its standard error, and
`ExecutableNotFound`'s names the paths searched. A `Timeout` without a hint ends its message with "last observed"
and the kind of its `last` when that is one of the kinds Strider's actions record, such as `NotVisible`; any other
value, including one recorded with `Operation.observe`, stays out of the message.
