---
"@usestrider/browser": minor
---

On Chromium, a proxy given to a context or to a launch's default context now carries link-local destinations, such as `http://169.254.3.4/`. Chromium's implicit bypass rules sent them direct; Strider now lifts those rules with `<-loopback>` and lists loopback (`localhost` and its subdomains, with or without a trailing dot, `127.0.0.0/8`, and `[::1]`) explicitly, so loopback still connects directly.

A link-local request from a proxied Chromium context, which used to connect directly, now goes through the proxy and fails if the proxy can't reach it. To keep one direct, list its address in `proxy.bypass`, such as `169.254.169.254`.
