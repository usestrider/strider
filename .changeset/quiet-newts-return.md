---
"@usestrider/browser": patch
---

On Firefox, `page.back()` and `page.forward()` no longer time out where the history entry moves only an iframe. They return the iframe's navigation, whose `frame` is the iframe's id, and a dismissed `beforeunload` prompt in the iframe fails them with `NavigationCanceled`. An iframe going back over a `pushState` entry with the same URL still times out there. A traversal's `Timeout` now says the browser didn't show what it did, and a navigation whose document was replaced before the call returned no longer reports `about:blank` as its `url`.
