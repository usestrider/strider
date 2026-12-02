---
"@usestrider/browser": patch
---

Stock WebKit's refusal of a native HTML drag now gives its cause: WebKitGTK hands a started drag to GTK's drag and drop, which Automation's synthesized mouse doesn't drive.
