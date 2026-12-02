---
"@usestrider/browser": patch
---

Stock WebKit, launched, now gives the real reason it refuses `page.close({ runBeforeUnload: true })`: WebKit
answers leave for every page under automation, so the `beforeunload` prompt never opens. It said before that
WebKit's Automation closes a page without asking it. The option stays `Unsupported` there.
