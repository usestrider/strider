---
"@usestrider/browser": patch
---

`EvaluationThrown` gives a thrown Error's own name and message. An Error with no message, such as `new TypeError()`,
no longer reads as an `Error` whose message is `TypeError`, and a name that isn't an identifier, or a message with a
line starting `at`, is no longer split or cut. On Firefox, an Error whose class sets `name` on its prototype, and an
`AggregateError`, now have their stack. On Chromium, lines of a message that look like stack frames can still be read
as the stack when no frames of the error's own follow them. On Firefox, a rejected promise's Error with no stack and
no message still reads as an `Error` whose message is its name.
