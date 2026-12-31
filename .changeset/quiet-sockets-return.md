---
"@usestrider/browser": patch
---

Removing a WebSocket route or observation now reaches the iframes and popups opened while it is being removed. A
removed route no longer leaves their sockets connecting forever, a removed observation no longer leaves them with the
replaced `WebSocket`, and they no longer keep a `__strider_ws_` global.
