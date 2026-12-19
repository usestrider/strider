---
"@usestrider/browser": patch
---

On stock WebKit, navigation succeeds when entering or leaving a document with a different `Cross-Origin-Opener-Policy`, including after a redirect. Request and response events arrive in order and are emitted once per hop. The redirect chain is preserved, and the final response body remains readable.
