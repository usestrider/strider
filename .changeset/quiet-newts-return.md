---
"@usestrider/browser": patch
---

On Firefox, `page.back()` and `page.forward()` no longer time out where the history entry moves only an iframe. They return the iframe's navigation, whose `frame` is the iframe's id, and a dismissed `beforeunload` prompt in the iframe fails them with `NavigationCanceled`. An iframe going back over a `pushState` entry with the same URL still times out there. A traversal's `Timeout` now says the browser didn't show what it did.

Where a navigation's document is replaced before the call returns, its `url` is now the one that document had as the navigation ended, after any redirects. `goto` and `reload` could report the URL from before a redirect there, and `page.back()` and `page.forward()` `about:blank` or that earlier URL.
