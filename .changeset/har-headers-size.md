---
"@usestrider/browser": patch
---

A HAR's request and response `headersSize` is now the header block's bytes as the browser counted them, by the rules `NetworkRequest.sizes` follows, where it wrote -1 for every entry. Stock WebKit counts both blocks, and so does Firefox, which now reports `requestHeadersSize` from its native count of the headers it sent, so its `network.sizes.request` capability is `partial`. A request that fails after its response started keeps the header counts made before it failed, with no body or transfer total. Chromium counts a response's headers over HTTP/1.x but not a request's, so its request `headersSize` stays -1.
