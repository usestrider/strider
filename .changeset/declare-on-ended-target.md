---
"@usestrider/browser": minor
---

Declaring something on a closed or crashed page, or a removed context, now fails with `TargetGone` on Chromium and WebKit, as it does on Firefox. It used to succeed and do nothing. This covers routes, emulation, init scripts, bindings, WebSocket routing and observing, console call streams, HAR and trace recording with bodies, and request and response streams with a body. If your code declares on a page or context that may already have gone, catch `TargetGone` or declare before closing it.

A page that closes while something is being declared on it now fails that call with `TargetGone` rather than `BackendFailure`. A context's or the browser's declaration now succeeds when one of its pages, frames or workers closes meanwhile. A step on an installed page clock, and `clock.install`, report `TargetGone` where they reported `BackendFailure`.
