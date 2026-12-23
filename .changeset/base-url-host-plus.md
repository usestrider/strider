---
"@usestrider/browser": minor
---

A relative URL pattern's host after `//` is now kept as written when the written or the normalized host contains a
`+`, as one decoded from `%2B` or a full-width plus does. Before, `"//a%2Bb.example/items/:id"` joined to a context's
`baseURL` became `https://a+b.example/items/:id`, which isn't a valid `URLPattern` and failed with `InvalidInput`; now
it is `https://a%2Bb.example/items/:id`, as its absolute spelling is, and matches `https://a+b.example/items/7`. A
glob's host is kept as written too, so `"//A+B.example:443/**"`, which was lowercased and lost its default port, no
longer matches `https://a+b.example/x`; `"//a+b.example/**"` still does.
