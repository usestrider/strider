---
"@usestrider/browser": patch
---

A relative URL pattern joined to a context's `baseURL` now matches the base's part as literal text. Before, a `*` or
`:name` in the base's path or query, as in `https://example.com/wiki/Special:Random`, both chose whether the joined
pattern was a glob, a `URLPattern` or an exact URL, and acted as syntax, so `""` or `"?q=1"` matched other pages too.
Now the pattern's own text alone decides its form, in routes, WebSocket routes, HAR recording's `url` and event
filters. Percent-encoded dot segments in a relative pattern (`%2e%2e`, `.%2e`, `%2e.`, `%2e`) resolve as `..` and `.`
do, as they do in a link.
