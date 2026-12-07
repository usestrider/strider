---
"@usestrider/browser": patch
---

`Har.Recording.exportHar` writes the HAR a piece at a time, so a HAR with embedded bodies can be longer than the longest string the JavaScript engine allows (about 512 MB in V8). It used to be encoded as one string, and such an export failed with `WriteFailed` ("Expected a JSON-serializable value").

A failed or interrupted export now removes the HAR file it was writing, rather than leaving it truncated, and doesn't restore a file that was at the path before. A zip (`content: "attach"` without `resourcesDir`) is still built in memory first, so a HAR that can't be encoded leaves a file already at the path as it was.
