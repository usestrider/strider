---
"@usestrider/browser": minor
---

Declaring something on a closed page or a removed context now fails with `TargetGone` on Chromium and WebKit, as it does on Firefox. On Chromium and WebKit it used to succeed and do nothing. This covers routes, emulation, init scripts, bindings, WebSocket routing and observing, console call streams, HAR and trace recording with bodies, and request and response streams with a body. On Chromium, declaring on a crashed page fails as `PageCrashed`. If your code declares on a page or context that may already have gone, catch `TargetGone` or declare before closing it.

A page's own declaration that can't be written because the page closed meanwhile fails with `TargetGone` rather than `BackendFailure`. A context's or the browser's declaration now succeeds when a page closes meanwhile, provided everything else is written and the connection holds.

`clock.install` on a closed page or removed context now fails with `TargetGone`: it used to succeed on Chromium and WebKit, and fail as `BackendFailure` on Firefox. A step on a clock whose page has closed fails with `TargetGone` too.
