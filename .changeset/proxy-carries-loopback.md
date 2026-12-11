---
"@usestrider/browser": minor
---

A context's proxy, and a launch's `defaultContext.proxy`, now carries loopback destinations (`localhost`, `*.localhost`, `127.0.0.1`, and `::1`) on Chromium, launched Firefox, and stock WebKit, where they used to go direct. To reach a local server directly, list it in `proxy.bypass`, as in `bypass: ["localhost"]`. An attached Firefox sends loopback directly unless its own profile sets `network.proxy.allow_hijacking_localhost`.
