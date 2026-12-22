---
"@usestrider/browser": patch
---

`Route.continueWith` and `Route.fallthroughWith` now send a body a change sets on a GET or HEAD request, instead of an empty one, and a route below a `fallthroughWith` reads it. A `FormData` body, or a raw body that states no content type, is sent with the content type its serialization produces, such as `multipart/form-data` with the form's boundary, and the routes below see that header. A changed body is read once, so a stream body's source runs once, and a later route that changes something else keeps it. A `Content-Type` a change sets itself still wins.
