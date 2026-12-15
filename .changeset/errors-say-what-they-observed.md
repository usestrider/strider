---
"@usestrider/browser": minor
---

Errors now say what they observed in their message, which is what the CLI and the agent toolkit show.
`NameTaken`, `RequestUnavailable`, `ResponseUnavailable`, `RedirectUnavailable`, `RedirectUnknown`, `Overflow`,
and `InvalidState` gain a required `hint`, which their messages include. `ProcessExited`'s message gives the
browser's exit code when it has one and ends with the last 20 lines of its standard error, and
`ExecutableNotFound`'s names the paths searched. A `Timeout` without a hint ends its message with "last observed"
and the kind of its `last` when the value's `_tag` is one of the fixed kinds Strider's actions record, such as
`NotVisible`, including for a value recorded with `Operation.observe`. Only the kind's name is shown, never the
value's fields, and any other value stays out of the message.
