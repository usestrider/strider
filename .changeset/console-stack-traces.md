---
"@usestrider/browser": minor
---

Console messages and uncaught exceptions say where they came from. `ConsoleMessage` gains `stackTrace`, the stack the message was written from as `ConsoleMessage.StackFrame`s (function name, URL, 1-based line and column, `0` where the browser doesn't know one, and script id), and `frame`, the id of the frame whose document wrote it, which compares with `Frame.id` and is `none` for a worker's message. `ConsoleMessage.SourceLocation` gains `scriptId`. `UncaughtException` gains `stackTrace` and `location`, which for a script that doesn't parse is the script's URL and line. Frames of code run by `eval` that names no source URL have no URL. Firefox sends no script ids (`console.scriptIds`) and no location for a syntax error (`exceptions.location`), and stock WebKit names no frame for a console message, so `frame` is always `none` there; on Firefox, a frame's messages have no `frame` while it has a dedicated worker running, since Firefox sends the worker's messages as the frame's (`console.frame`).

Constructing a `ConsoleMessage`, an `UncaughtException`, or a `SourceLocation` directly, as a test fixture might, now needs the new fields.
