---
"@usestrider/browser": patch
---

On Firefox, a request an `EventSource` makes now has the `eventSource` resource type, as on Chromium and WebKit, instead of `other`. WebDriver BiDi gives it no destination or initiator type, so Strider recognizes it by its `Accept: text/event-stream` header; a `fetch()` that sends the same header stays `fetch`.
