---
"@usestrider/browser": patch
---

On stock WebKit, the `network.challenges` capability limitation and the `Unsupported` reason for `cancelChallenges` now
note that an HTTP authentication challenge waits on the MiniBrowser or is cancelled, and nothing over the inspector or
Automation can answer it.
