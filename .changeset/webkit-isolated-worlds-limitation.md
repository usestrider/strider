---
"@usestrider/browser": patch
---

Stock WebKit's `isolatedWorlds` limitation now says that neither its inspector nor its automation commands offer a world besides the page's, and that a caller's function runs there only through a main-world call it chooses, such as `evaluateInMainWorld` or `evaluateHandleInMainWorld`. `Locator.evaluate`, `evaluateHandle`, and `evaluateAll` document the same refusal.
