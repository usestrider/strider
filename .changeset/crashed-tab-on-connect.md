---
"@usestrider/browser": patch
---

Connecting to a Chromium that has a crashed tab no longer leaves that tab listed as a page whose every operation waits forever. Chromium answers none of a crashed tab's page commands until it has a renderer again, and its crash was reported before the connection attached. Adopting a page now asks the browser first whether its renderer is live, and a tab whose renderer is gone ends as `PageCrashed` and isn't listed by `browser.pages`. A page that crashes while it is being adopted ends the same way. An out-of-process frame whose renderer crashed is now left out alone: what is applied to its live page, such as extra HTTP headers or emulation, no longer waits on it until its deadline; navigating the frame again loads it with its routes (including routes added or removed while crashed) and pre-crash settings in force, and reconciles overrides and init scripts changed while crashed for subsequent requests and documents.
