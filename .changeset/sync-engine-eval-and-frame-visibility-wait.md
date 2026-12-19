---
"@usestrider/browser": patch
---

Reduce protocol round trips for element and iframe lookups and page title reads in Firefox.

Resume waits and actions promptly when an iframe that blocks them becomes visible. This also applies to visibility expectations inside an iframe that starts transparent.
