---
"@usestrider/browser": minor
---

Add `browser.closed`, which waits as long as the connection to the browser lives and then says why it ended (`BrowserClosed` or `ConnectionLost`), `browser.isConnected`, and `browser.close`, which ends the browser itself for every client, whether the layer launched it or connected to it. Closing an attached browser's layer still only disconnects. Stock WebKit has no command that ends the browser, so there `close` fails with `Unsupported`, naming `browser.close`. `BrowserError` has two new reasons, `Unsupported` and `BackendFailure`, for a `close` that fails. `Chromium.layerConnect` and `strider attach` now look up an HTTP endpoint's WebSocket through the proxy `HTTP_PROXY` or `HTTPS_PROXY` names (and their lower-case forms), unless `NO_PROXY` lists the host; the WebSocket is still connected to directly.

Two changes can need a caller's attention. `BrowserError`'s reason has two new members, so an exhaustive match on it needs cases for `Unsupported` and `BackendFailure`. And where `HTTP_PROXY` or `HTTPS_PROXY` is set, `Chromium.layerConnect` and `strider attach` now ask the proxy for the endpoint's `/json/version`, a local endpoint included: add its host, such as `localhost` or `127.0.0.1`, to `NO_PROXY` to keep asking it directly.
