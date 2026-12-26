---
"@usestrider/browser": patch
---

A worker or out-of-process iframe that ends while Strider is still setting it up is now recorded as ended before
what the browser sent afterwards, so a Chromium iframe no longer keeps the URL of a document it left, and a WebKit
worker that a navigation ends during its setup keeps the console messages it sent first. If its parent's setup
hasn't recorded it yet, its end is recorded in order with the parent's events, and a worker recorded this way keeps
its console messages.

On WebKit, a page that switches processes during setup now becomes ready. If setup fails in the page's current
process, waiting operations receive the error instead of timing out.
