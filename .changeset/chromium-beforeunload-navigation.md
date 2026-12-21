---
"@usestrider/browser": patch
---

Report `NavigationCanceled` with `why: "beforeunload"` when a Chromium navigation is canceled by its beforeunload prompt. The original document stays available for evaluation.

Preserve the command close reason when a Chromium page closes after a navigation joined its beforeunload prompt.
