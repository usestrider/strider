---
"@usestrider/browser": minor
---

An iframe with no layout box, as under `display: none`, now exposes nothing to `getByRole` or to snapshots of its
frame on every browser: without `includeHidden`, a role query that matched there on stock WebKit, or on Firefox in a
cross-site iframe, no longer does. A waiting role query also wakes as soon as the iframe shows.
