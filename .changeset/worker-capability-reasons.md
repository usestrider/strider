---
"@usestrider/browser": patch
---

The refusal of `workers.service` and `workers.shared` on Firefox and stock WebKit now says what each browser reports: Firefox reports these workers' realms with no context, user context, or scope, and a subscription to a user context receives none of them; WebKit's inspector lists neither kind of worker.
