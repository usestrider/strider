---
"@usestrider/browser": minor
---

On Chromium, request interception is now enabled only while a route or challenge handling needs it, so pages load
faster: a page of 100 images takes about a quarter less time to load. A route declared on a live page is still in force when its
declaration returns, except that a route added while a dialog is open, on a page with no route yet, can miss the
request the page's script starts as that dialog returns.

The new `UserContext.Options` field `cancelChallenges` cancels an HTTP authentication challenge no route answers, so
the page gets the server's response. It defaults to `true` on Firefox and `false` on Chromium. This changes
Chromium's default: a navigation to a page whose challenge no route answers now fails with
`net::ERR_INVALID_AUTH_CREDENTIALS` instead of committing at the server's `401`. Pass `cancelChallenges: true` to keep
the old behavior. A reclaimed context keeps the setting it was claimed with, unless the reclaim sets it.
