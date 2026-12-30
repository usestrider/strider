---
"@usestrider/browser": patch
---

On Firefox, `page.back()` and `page.forward()` no longer time out where the history entry moves only an iframe. They return the iframe's navigation, whose `frame` is the iframe's id, and a dismissed `beforeunload` prompt in the iframe fails them with `NavigationCanceled`. Going back from a `#fragment` entry to a URL without one still times out there, for the page or an iframe, as do an iframe going forward to such an entry, and one going back or forward over a `pushState` entry with the same URL. A traversal's `Timeout` now says the browser didn't show what it did.

Where a navigation's document is replaced before the call returns, its `url` is now the one that document had as the navigation ended, after any redirects. `goto` and `reload` could report the URL from before a redirect there, and `page.back()` and `page.forward()` `about:blank` or that earlier URL.
