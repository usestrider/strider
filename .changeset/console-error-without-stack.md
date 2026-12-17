---
"@usestrider/browser": minor
---

On Chromium, a console message's `text` reads an `Error` argument as its name and whole message, without its stack,
as on Firefox and WebKit: `console.log(new Error("boom"))` now reads `Error: boom`, where it read `Error: boom`
followed by a line for each stack frame. An `Error` inside a preview, such as an array's item, reads the same way,
except that Firefox reads it as its class (`[Error]`), and Chromium and stock WebKit shorten a long `Error` inside a
preview around 100 characters, ending it with `…`. On Chromium, a line of the message that starts with four spaces and
`at ` can be lost when the message's own last lines are stack frames, or when a preview shortens the error partway
through that line. Code that read the stack from `text` gets it no longer.
