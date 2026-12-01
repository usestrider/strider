---
"@usestrider/browser": patch
---

On Chromium, a document's request now ends as failed with `net::ERR_ABORTED` when the next navigation commits before
its load finished. Chromium reports no end for such a request, so it stayed in flight: its HAR entry was
`_incomplete`, and `NetworkRequest.end` and body reads waited until their deadline. Its HAR entry now has no body, as
on Firefox. The document's other requests, such as keepalive fetches and beacons, still end on their own.
