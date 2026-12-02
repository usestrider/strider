---
"@usestrider/browser": patch
---

`NetworkRequest.Sizes.responseBodySize`, and a HAR's response `bodySize`, is now the body as sent, content-coded, without its chunked transfer framing. Firefox and stock WebKit counted the framing, so an empty chunked body measured 5 bytes and a chunked body's HAR `compression` came out negative and was left out. Firefox now reports its native body size. Stock WebKit counts a chunked body only with its framing, so there the size is its decoded size where the response has no content coding, and `None` (`bodySize: -1` in a HAR) where it has one; its `network.sizes.responseBody` capability is now `partial`, and Firefox's is `supported`. `responseTransferSize` still counts the whole response as received.
