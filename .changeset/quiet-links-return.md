---
"@usestrider/browser": patch
---

The toolkit's `click` no longer waits out its deadline on a link to a slow server in Chromium. A `click` made while a page is still loading waits for it first, and reports the validation messages of the page it clicks.
