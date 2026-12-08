---
"@usestrider/browser": patch
---

`Page.readHtml` now serializes every node at the top of the document in order, so a comment or processing
instruction before or after the `<html>` element is kept instead of dropped.
