---
"@usestrider/browser": patch
---

`Route.fulfill` now sends the response's status text, which every browser dropped before. Without one, the response
gets its status's standard reason phrase, or `Unknown` for an unassigned status: Firefox and WebKit no longer report
an empty status text, and Chromium no longer refuses a status it has no phrase for, such as 430, which made the
server's response reach the page instead. An informational status such as 100 can now be fulfilled; before, the
route fell back to the server's response. On Chromium, `Route.continueWith` at the `response` phase can now change
only a response's status, which Chromium refused without its headers. A changed status now gets its standard phrase
on Chromium and Firefox, where Firefox reported an empty status text. On Chromium, a status or header change to a
response that failed with a network error is refused instead of being dropped.
