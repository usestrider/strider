---
"@usestrider/browser": patch
---

`Route.fromHar` now matches a `multipart/form-data` request body to a recorded one whatever boundary each was sent
with, comparing the two with each one's own boundary delimiters removed. Every byte of their fields and files still
has to match. A browser picks a new boundary for each form it submits, so a replayed form submission matched no
entry and was aborted. Other bodies still match byte for byte.
