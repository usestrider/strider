---
"@usestrider/browser": patch
---

A HAR's request and response `headersSize` is now the header block's bytes as the browser counted them, by the rules `NetworkRequest.sizes` follows, where it wrote -1 for every entry, and a request that failed after its response started keeps the counts made before it failed: both on stock WebKit, and both on Firefox, which now reports `requestHeadersSize` from its native count of the headers it sent, so its `network.sizes.request` capability is `partial`. Chromium reports neither count, so both stay -1 there.
