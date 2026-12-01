---
"@usestrider/browser": patch
---

`strider start` and `strider mcp --start` take `--browser-arg`, repeatable, which adds one argument to the launched
browser's command line, in order, and `--headed`, which shows its window. An argument that starts with `-` is joined
with `=`, as in `--browser-arg=--accept-lang=fr`. Both are refused with `--attach`. The session's ready line names them,
and `strider export test` writes them into the exported layer's `args` and `headless: false`.
