---
"@usestrider/browser": patch
---

Fix a second download on Firefox from a page written with `setContent`. After a link on that page navigated to a download, Firefox gave the page's window a new realm without a navigation. Strider kept the old, dead realms, so the next locator action on the page timed out while resolving. Strider now uses the new realm for the same document.
