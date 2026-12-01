---
"@usestrider/browser": patch
---

A trace's `context-options` header now states the emulation its context was created with: `viewport`,
`deviceScaleFactor`, `isMobile`, and `userAgent`, each where it was declared. It was always `{}`. Extra HTTP headers,
credentials, and cookies stay out of it.
