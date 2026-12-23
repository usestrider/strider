---
"@usestrider/browser": minor
---

A relative URL pattern joined to a context's `baseURL` now matches the base's part as literal text. Before, a `*` or
`:name` in the base's path or query, as in `https://example.com/wiki/Special:Random`, both chose whether the joined
pattern was a glob, a `URLPattern` or an exact URL, and acted as syntax, so `""` or `"?q=1"` matched other pages too.
Now the pattern's own text alone decides its form, in routes, WebSocket routes, HAR recording's `url` and event
filters, and a route asks the browser to pause the requests that form covers. An empty query the base ends with (`?`)
is kept, a named pattern joined to an IPv6 base compiles, and a relative pattern with no `*` or `:name` of its own
matches the URL `goto` resolves the same text to, leaving out the base's username and password, which a request's
URL never carries. A route whose `URLPattern` has an optional group after a path segment, such as `/api/:id?`, now pauses `/api` too, also when the group's name has letters outside ASCII, as in `/api/:café?`. Percent-encoded dot segments in a relative glob or `URLPattern` (`%2e%2e`, `.%2e`, `%2e.`, `%2e`) resolve as `..` and `.`
do, as they do in a link. A route on a URL without an authority, such as `resource:/assets/:id`, matches its requests
again. A pattern that relied on a `*` or `:name` in the base's path or query to match several URLs now writes that
part itself, as an absolute pattern or in its relative text.
