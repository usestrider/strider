---
"@usestrider/browser": patch
---

On stock WebKit, an iframe's initial document request, response, route pause, response body, HAR entry, and committed
navigation response are now reported and attributed to the child frame, matching Chromium and Firefox. Because stock
WebKit emits `Network.requestWillBeSent` for a new iframe's document before `Page.frameNavigated` and emits no
`Page.frameAttached`, the WebKit adapter now discovers missing frame ancestry on demand via `Page.getResourceTree()`
while holding that target's events in wire order, treats `about:` URLs (including `about:srcdoc`) as locally answered
without emitting requests or routes, and avoids planting stale error-page state on failed initial child-frame loads.
