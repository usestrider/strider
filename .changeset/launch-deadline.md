---
"@usestrider/browser": minor
---

A launch now has a deadline: `Chromium.layer`, `Firefox.layer`, and `WebKit.layer` run as the `Browser.launch` operation, from starting the browser to configuring its default context, under the enclosing `Deadline.within` or the default budget, where before they ignored `Deadline.within` and waited up to 30 seconds of their own for the browser's endpoint. A browser still starting when the deadline passes now fails the launch with `Deadline.Timeout` naming `Browser.launch`, instead of `ConnectionFailed` with stage `handshake`, and the browser is stopped; one that exited still fails with `ProcessExited`. Each later stock WebKit process uses the deadline of the `Browser.newContext` call that starts it.
