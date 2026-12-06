---
"@usestrider/browser": patch
---

On Chromium, a proxy given to a context or to a launch's default context now carries link-local destinations, such as `http://169.254.3.4/`. Chromium's implicit bypass rules sent them direct; Strider now lifts those rules with `<-loopback>` and lists loopback (`localhost` and its subdomains, with or without a trailing dot, `127.0.0.0/8`, and `[::1]`) explicitly, so loopback still connects directly.
