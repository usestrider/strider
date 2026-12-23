---
"@usestrider/browser": patch
---

On Chromium, a worker's requests get timing and sizes in a context created with `requestTiming` or `requestSizes`. The adapter found a context's collectors only through a request's frame, which a dedicated, service, or shared worker's request doesn't have, so `NetworkRequest.timing` and `NetworkRequest.sizes` read every field as `None` for them. It now finds them through the worker too, a service or shared worker's in the context it serves, and drops what a worker kept once it ends.
