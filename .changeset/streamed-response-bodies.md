---
"@usestrider/browser": minor
---

Add `body: "stream"` to `NetworkResponse.next` and `NetworkResponse.stream`. The response is delivered when its headers arrive, as a `StreamedResponse` whose `body` is a `Stream` of byte chunks, readable while the subscription's scope is open and bounded by no deadline. It fails with `BodyUnavailable`: `failed` when the load fails, `evicted` when the browser no longer holds the body, as Chromium's and stock WebKit's after its page navigated away, `overLimit` over `BodyLimit`, `redirect` for a redirect hop, and the new `released` when the subscription's scope has closed or its borrowed access is released, before or during the read. Chromium gives each chunk as it arrives, except on a page whose bodies a decoded subscription or a recording also keeps, where it gives the whole body as one chunk once it has loaded, as Firefox and WebKit always do; the new `network.bodyChunks` capability says which. A read of a body whose request failed now fails with `BodyUnavailable`, `why: "failed"`, rather than `evicted`.

This breaks `NetworkResponse`, which is unstable, in two ways. Code that matched `BodyUnavailable` with `why: "evicted"` for a body whose request failed must match `why: "failed"`. Code that switches exhaustively on `BodyUnavailable`'s `why` no longer compiles until it handles `"released"`.
