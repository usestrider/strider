---
"@usestrider/browser": patch
---

Report `NavigationCanceled` with `why: "beforeunload"` when a Chromium navigation is canceled by its beforeunload prompt. The original document stays available for evaluation.

Preserve the command close reason when a Chromium page closes after a navigation joined its beforeunload prompt.

Report `CloseCanceled` when a close is pending and Chromium accepts a second beforeunload prompt for a navigation that leaves the page open. The close settles even if the navigation fails, becomes a download, returns no content, or is replaced.
