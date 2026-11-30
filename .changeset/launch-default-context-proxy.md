---
"@usestrider/browser": patch
---

A launch's `defaultContext` takes a `proxy`, which becomes the browser's proxy for its default context: Chromium's `--proxy-server` and `--proxy-bypass-list`, the Firefox session's proxy, and stock WebKit's first process's environment. It was refused with `Unsupported` before. The default context answers the proxy's challenges with its credentials where the backend's contexts can, and a context created later without a proxy connects directly rather than through the launch's.
