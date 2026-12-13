---
"@usestrider/browser": patch
---

Connecting to a browser no longer shows the endpoint's credentials. The errors of `Chromium.layerConnect`, `Firefox.layerConnect`, `Bidi.layerConnect`, and `WebKit.layerAttach`, and the spans of the HTTP requests that look the browser up, used to include the endpoint's query values, and the errors its username and password, so a hosted browser's token could reach logs and traces. They now follow the diagnostics preset: under `"strict"`, the default, each query value is `REDACTED`, the username and password are left out, and an endpoint that doesn't parse isn't repeated. `Diagnostics.withPreset("local")` shows the endpoint whole.

Under `"strict"`, a failed lookup's span also shows the error beneath it redacted: its causes, its stack, and the fields they hold. A redirect to a `Location` that isn't an HTTP URL fails at once, without repeating it.

`Transport.webSocket` follows the same preset, read as it connects, when a WebSocket's own error names its URL: in `ConnectFailed`, and in the `ConnectionLost` of a connection that opened. The `browser.endpoint` span attribute is `REDACTED` under `"strict"` for an endpoint with no `//` after its scheme, such as `user:password@host`, whose password it used to show.

The `strider` command does the same in the line `start` prints for `--attach` and in the error when the endpoint can't be reached.
