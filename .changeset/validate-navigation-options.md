---
"@usestrider/browser": patch
---

Validate navigation readiness options at runtime. Page and frame operations reject invalid `waitUntil` values before contacting the browser, and `goto` also validates `referer`, `referrerPolicy`, and `accept`. `PageNavigation.next` rejects an invalid load state when subscribing, and `Expect.toHaveURL` dies with an error naming the invalid option when the expectation runs. `PageNavigation.LoadState` and `Page.ReferrerPolicy` are available as schemas as well as types.
