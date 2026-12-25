---
"@usestrider/browser": patch
---

With a request route on Firefox, answering a request no longer sends a command that Firefox refuses when the request
has no body. Reading the body of a redirect's hop that sent none now gives none, never the first hop's body.
