---
"@usestrider/browser": patch
---

Stock WebKit's refusal of permission grants and resets, and its `permissions` and `permissions.anyOrigin` capability
entries, now give the actual reason: neither its inspector nor its Automation protocol grants permissions, apart from
a camera and microphone switch for the whole context. They used to say it has no Emulation domain.
