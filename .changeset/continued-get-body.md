---
"@usestrider/browser": patch
---

`Route.continueWith` and `Route.fallthroughWith` now send a body a change sets on a GET or HEAD request, instead of an empty one, and a route below a `fallthroughWith` reads it. A `FormData` body is sent with the `multipart/form-data` content type its serialization produces, boundary included.
