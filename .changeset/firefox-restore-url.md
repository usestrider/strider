---
"@usestrider/browser": patch
---

On Firefox, going back or forward to a page restored from the back/forward cache reports the URL of the restored document, read in the page, instead of the URL Firefox announces the traversal at. For a page reached through a redirect, Firefox announces the URL before the redirect, so the page's URL stayed at it and the history navigation waited for a `load` that never came.
