---
"@usestrider/browser": patch
---

Stock WebKit now lists the correct expiry for persistent cookies. A listed cookie keeps its expiry when set back. Stock WebKit browsers attached through the remote inspector now keep cookies set with a future expiry. Previously, those cookies were dropped immediately as expired.
