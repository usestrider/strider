---
"@usestrider/browser": patch
---

Fix closing a launched Chromium on Linux sometimes taking about ten seconds after the browser had exited, and leaving
processes behind. Chromium's crash handler, `chrome_crashpad_handler`, can attach to a renderer as the browser closes,
and the two then wait for each other forever. The handler runs outside the browser's process group, so the signals
Strider sends to that group never reached it. When the group outlives the browser, Strider now ends the crash handler
that traces one of its processes, and the close finishes at once.
A crash dump that handler was still writing is lost. Before it signals the handler, Strider checks that the process
runs `chrome_crashpad_handler` outside the browser's group. Just before the signal, it checks again that the handler
traces the same process of that group, and then that each of the two has the same group and start time. These checks
are separate, so the handler can stop tracing that process while they are made, and still be ended.
