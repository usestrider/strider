---
"@usestrider/browser": patch
---

On stock WebKit, the realms of a page that closes itself (`window.close()`) now end with the page's reason,
`PageClosed { by: "script" }`, instead of `RealmDestroyed`: its dedicated workers' (`worker.closed`) and its
documents' realms alike. A page's realms that end when the page swaps processes, and a worker the page terminates,
still end with `RealmDestroyed`, even when the page closes while that worker is still starting.
