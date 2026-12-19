---
"@usestrider/browser": patch
---

On Chromium, service workers and dedicated workers with init scripts now exit their `beforeScriptExecution` debugger
pause with `Debugger.disable` alone once setup finishes, instead of sending `Debugger.resume` followed by
`Debugger.disable` (keeping `Debugger.resume` alone only while a service worker's global has no `serviceWorker` yet).
This prevents a Chromium 155 renderer `SIGILL` crash when a worker script has no executable top-level statements, such
as an empty file or a file containing only hoisted declarations.
