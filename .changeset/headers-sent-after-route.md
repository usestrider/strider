---
"@usestrider/browser": patch
---

On Firefox and stock WebKit, `NetworkRequest.headersSent` for a request a route continued with changed headers now
gives the headers the route sent, instead of the ones the page asked for: a header the route removed is no longer
listed, and one it set is. On Firefox, for a request a route paused, it now waits for the response, which carries
the headers as sent.
