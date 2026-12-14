---
"@usestrider/browser": patch
---

Granting or denying `local-network-access` on Chromium now also sets `local-network` and `loopback-network`, the permissions Chromium checks a public page's requests to private and loopback addresses against, so a granted page can fetch `127.0.0.1`. The three names join `UserContext.Permission`, and the capability `permissions.localNetwork` says where they can be set: Firefox refuses them.
