---
"@usestrider/browser": patch
---

Firefox: a `goto` or `reload` sent just as an earlier load is interrupted waits for its own document and response.
Firefox can report the earlier load's document as the new command's, which made the command time out, or return the
earlier document with no response.
