---
"@usestrider/browser": minor
---

An auth route's `Route.provideCredentials` is submitted once across a request and its redirect chain, as a context's
configured credentials already are: a later challenge on that chain, as when the server rejects the pair, gets the
server's response, such as its `401` page. A rejected pair used to be submitted again at every challenge, so on
Chromium the navigation failed with `net::ERR_TOO_MANY_RETRIES`, and on Firefox it never settled until its deadline.
A route can no longer submit a second pair for the same request.
