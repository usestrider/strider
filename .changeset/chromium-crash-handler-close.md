---
"@usestrider/browser": patch
---

Fix closing a launched Chromium on Linux sometimes taking about ten seconds after the browser had exited, and leaving
processes behind. Chromium's crash handler, `chrome_crashpad_handler`, can attach to a renderer as the browser closes,
and the two then wait for each other forever. The handler runs outside the browser's process group, so the signals
Strider sends to that group never reached it. When the group outlives the browser, Strider now ends the crash handler
that traces one of its processes, and the close finishes at once.
A crash dump that handler was still writing is lost. Before it signals the handler, Strider checks that the process
runs `chrome_crashpad_handler` outside the browser's group, and, just before the signal, that it is still the same
process and still traces the same process of that group. Other tracers, and crash handlers that trace nothing of this
browser's, are left alone.
