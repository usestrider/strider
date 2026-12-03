---
"@usestrider/browser": patch
---

An uncaught exception's `name` and `message` are now what the error's own `name` and `message` read in the page.
On Chromium, an error renamed after it was made, such as one renamed `AbortError`, or a `DOMException`, no longer
reads by its constructor's name, a message with several lines is no longer cut at its first, and a thrown
`undefined` reads as an `Error` whose message is `"undefined"`, as it does on Firefox and stock WebKit. An error
whose name is empty reads with the name `""` on Chromium and Firefox rather than `Error`, and on stock WebKit a name
such as `my-name` is no longer read as part of the message.
