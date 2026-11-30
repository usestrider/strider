---
"@usestrider/browser": minor
---

Console messages and uncaught exceptions say where they came from. `ConsoleMessage` gains `stackTrace`, the stack the message was written from as `ConsoleMessage.StackFrame`s (function name, URL, 1-based line and column, and script id), and `frame`, the id of the frame whose document wrote it, which compares with `Frame.id` and is `none` for a worker's message. `ConsoleMessage.SourceLocation` gains `scriptId`. `UncaughtException` gains `stackTrace` and `location`, which for a script that doesn't parse is the script's URL and line. Frames of code run by `eval` have no URL. Firefox sends no script ids (`console.scriptIds`) and no location for a syntax error (`exceptions.location`), and stock WebKit names the main frame for a message with only primitive arguments (`console.frame`).

Constructing a `ConsoleMessage`, an `UncaughtException`, or a `SourceLocation` directly, as a test fixture might, now needs the new fields.
