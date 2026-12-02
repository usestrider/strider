---
"@usestrider/browser": patch
---

`Har.Recording.exportHar` writes the HAR a piece at a time, so a HAR with embedded bodies can be longer than the longest string the JavaScript engine allows (about 512 MB in V8). It used to be encoded as one string, and such an export failed with `WriteFailed` ("Expected a JSON-serializable value").
