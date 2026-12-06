---
"@usestrider/browser": patch
---

Report a dedicated worker's script response on Chromium. Chromium sends the script's request on the page's session and its response, data, and end on the worker's own, under the same request id, so the response, its body, and the request's end were never reported, and `NetworkResponse.next` for the script waited until its deadline. A request the worker sends itself, whose headers as sent and received Chromium reports on the page's or frame's session, now gets its response too.

The script's redirects, which Chromium announces only in the headers the network received, are now reported as hops of their own, each with its response, once the script's final response arrives, or as the script fails, as when a redirect leaves the page's origin. On Chromium, the script's body can be read while the worker runs; once the worker ends, reading it fails with `BodyUnavailable`, `why: "evicted"`.
