---
"@usestrider/browser": minor
---

An endpoint's path and query are now kept in the URLs asked under it. `Chromium.layerConnect` and `strider --attach`
ask an HTTP endpoint such as `http://host:9222/browser?token=t` at `/browser/json/version?token=t`, where they asked
`/json/version` and dropped the query; `WebKit.layerAttach` reads its page list and opens each page's WebSocket under
the endpoint's path and with its query; and `Firefox.layerConnect` and `strider --attach` keep the query of a WebSocket
endpoint with no path when they add `/session`. A browser served under a path prefix by a proxy or gateway can now be reached.

An HTTP endpoint given with a path that used to be ignored, such as `http://127.0.0.1:9222/json/version`, is now asked
under that path and fails. Pass the browser's origin (`http://127.0.0.1:9222`) or its WebSocket URL instead.
