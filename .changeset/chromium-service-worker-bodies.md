---
"@usestrider/browser": patch
---

On Chromium, the body of a response a service worker made can now be read while bodies are collected, by
`NetworkResponse` with a body decoder and by HAR recordings. It failed before with "No data found for resource with
given identifier". Chromium keeps no such body where bodies are kept past a navigation, so in a context where a
service worker has attached, the adapter reads it as its load finishes through a second session on the page's or
frame's target, and keeps it; a navigation that commits before that read still drops it. A popup's initial
document, when a service worker serves it, still has no body on Chromium. Contexts without a service
worker are unchanged.
