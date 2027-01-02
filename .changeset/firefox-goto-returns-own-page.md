---
"@usestrider/browser": patch
---

On Firefox, a `goto` or `reload` sent while another load's response was arriving no longer succeeds on the page it
replaced. It waits for its own document.
