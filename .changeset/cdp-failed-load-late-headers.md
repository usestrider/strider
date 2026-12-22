---
"@usestrider/browser": patch
---

On Chromium, a response whose load fails after the server answered, as a 204, a download, or an error status with an
empty body does, has the headers the network received even when Chromium sends them after the failure. Before, such a
response could be missing its `Set-Cookie` fields. Its `RequestFailed` is now reported after the response, and a
download's navigation end waits for the response's headers as any other navigation's does.
