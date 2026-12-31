---
"@usestrider/browser": patch
---

Removing a WebSocket route or observation now reaches the iframes opened while it is being removed, and on Chromium
the popups (a popup opened by a script on Firefox isn't reached yet). A removed route no longer leaves their sockets
connecting forever, a removed observation no longer leaves them with the replaced `WebSocket`, and they no longer keep
a `__strider_ws_` global. Every `remove` of an observation now returns only once it has been removed: a second call
waits for the first, and interrupting a caller no longer cuts the removal short. An iframe that goes away meanwhile no
longer leaves the page's other iframes observed.
