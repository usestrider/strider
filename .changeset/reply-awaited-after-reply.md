---
"@usestrider/browser": patch
---

Fix an operation that could time out although the browser had answered it, when one reply was awaited as another returned while events were still being processed. A popup opened in a context that records response bodies could be left this way, with no URL.
