---
"@usestrider/browser": minor
---

An uncaught exception's `name` and `message` are now what the error's `name` and `message` read in the page, read
from what the browser sends with the error, without running code in the page. What each reports changes:

- Chromium, a `DOMException` such as `new DOMException("bad", "AbortError")`: `name` was `DOMException`, now
  `AbortError`.
- Chromium, an error renamed after it was made (`e.name = "AbortError"`), or through its class's prototype: `name`
  was `Error` or the class's name, now the name it was given.
- Chromium and Firefox, an error renamed `""`: `name` was `Error`, now `""`; on Firefox, `message` was `": unnamed"`,
  now `unnamed`.
- Stock WebKit, an error renamed with a name such as `my-name`: `name` was `Error` and `message` was
  `"my-name: hyphenated"`, now `my-name` and `hyphenated`.
- Chromium, a message with several lines, such as `new Error("line1\nline2")`: `message` was `line1`, now the whole
  message.
- Chromium, a thrown `undefined`: `message` was `""`, now `"undefined"`, as on Firefox and stock WebKit.
- Chromium, a thrown `null`: `message` was `"Uncaught"`, now `"null"`.
- Chromium, a thrown non-Error object such as `{ code: 1 }`: `name` was `Object` (with `message` `"Object"`), now
  `Error` (with `message` `"Object"`); a thrown function's `name` was `Function` and `message` was its first line,
  now `Error` and its full description.

On Chromium, a subclass of `Error` that sets no `name` of its own, such as `class ValidationError extends Error {}`,
still reads as its class's name, `ValidationError`, where Firefox and stock WebKit read `Error`: Chromium sends only
its class's name for it. On stock WebKit, an error with an empty message such as `new TypeError()` renders as its bare
name, the same as the thrown string `"TypeError"`, so it reads as `Error` with message `"TypeError"`.
