---
"@usestrider/browser": patch
---

On Chromium, `NetworkRequest.sizes` now counts a response's headers over HTTP/1.x, and its body as sent, without
transfer framing: the decoded size where it has no content coding, and, where it has one, the bytes received after
its headers over HTTP/1.x without chunking. Both were always `None` before. So a HAR on Chromium writes the body's
`bodySize` and `content.compression` instead of -1 and none, and `NetworkResponse.BodyLimit` holds a content-coded
body to its size as sent, as on Firefox and stock WebKit, instead of its decoded size. A content-coded body sent
chunked or over HTTP/2 or HTTP/3, and headers over HTTP/2 or HTTP/3, still have no count.
