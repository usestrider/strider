---
"@usestrider/browser": patch
---

On Chromium, a response whose load fails after the server answered, as a 204, a download, or an error status with an
empty body does, has the headers the network received even when Chromium sends them after the failure. Before, such a
response could be missing its `Set-Cookie` fields. Such a response, and a download's, now waits for the late headers
before it is reported, with its `RequestFailed` and its navigation's end after it.

A worker's fetch whose session lost events before its response is reported once its load ends, finished or failed,
with the headers it has; before, it could wait until its session ended.
