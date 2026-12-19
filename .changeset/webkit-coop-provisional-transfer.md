---
"@usestrider/browser": patch
---

On stock WebKit, navigations to or from a document that changes `Cross-Origin-Opener-Policy` (direct, after a redirect, or over HTTPS with `Cross-Origin-Embedder-Policy` and `acceptInsecureCerts`) now commit instead of failing with `NavigationFailed` ("Load request cancelled"). WebKitGTK cancels the committed target's document request after creating the provisional target and transfers the response under fresh process-local request and loader ids; Strider now parks and rebinds the request and navigation onto the provisional target, preserving the navigation id, redirect chain, timing baseline, and response body reads.
