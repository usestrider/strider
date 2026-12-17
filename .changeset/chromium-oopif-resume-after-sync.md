---
"@usestrider/browser": patch
---

On Chromium, a cross-site iframe's document commit now folds into the page model before a parent-page evaluation that awaited the frame's load returns. Previously, a paused iframe's initialization gate sent `Runtime.runIfWaitingForDebugger` and waited for its reply before ending the session's initial sync, so `Page.frameNavigated` and `Page.loadEventFired` arrived while the iframe session was still held and could unfold after the parent evaluation's reply returned, leaving `page.frames` showing `about:blank`. Paused iframes and `other` targets now apply their initial snapshot and unhold their session before resuming via `Synced.after`, and restarted service workers resume after the fold flush without briefly holding their already-live session.
