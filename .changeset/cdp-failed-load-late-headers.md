---
"@usestrider/browser": patch
---

On Chromium, a response whose load fails after the server answered, as a 204, a download, or an error status with an
empty body does, has the headers the network received even when Chromium sends them after the failure. Before, such a
response could be missing its `Set-Cookie` fields. Such a response, and a download's, now waits for the late headers
before it is reported, with its `RequestFailed` and its navigation's end after it.

A dedicated worker's fetch whose response headers may have been lost, because the page's or frame's session that
delivers them lost events before the response, is reported once its load ends with the headers it has; before, a
finished one could wait until its session ended. A loss of events on the worker's own session no longer reports its
fetch's response without the `Set-Cookie` the page's session delivers after it.
