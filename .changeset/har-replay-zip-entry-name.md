---
"@usestrider/browser": patch
---

`Route.fromHar` now reads a zip whose HAR entry has any name ending in `.har`, in any case, such as `Recording.HAR`
from another tool, instead of only `har.har`. A zip with no such entry, or more than one, fails with `InvalidInput`
naming the entries it holds.
