---
"@usestrider/browser": patch
---

Add `body: "stream"` to `NetworkResponse.next` and `NetworkResponse.stream`. The response is delivered when its headers arrive, as a `StreamedResponse` whose `body` is a `Stream` of byte chunks, readable while the subscription's scope is open and bounded by no deadline. It fails with `BodyUnavailable`: `failed` when the load fails, `evicted` when the browser no longer holds the body, as stock WebKit's after its page navigated away, `overLimit` over `BodyLimit`, and `redirect` for a redirect hop. Every backend gives the whole body as one chunk once it has loaded; the new `network.bodyChunks` capability says so. A read of a body whose request failed now fails with `BodyUnavailable`, `why: "failed"`, rather than `evicted`.
