---
"@usestrider/browser": patch
---

Load Effect's experimental `effect/encoding/Zip` module only when an operation reads or writes an archive: `Route.fromHar` replaying a zipped HAR, a HAR recording saved as a zip, and a trace export. Importing the package root, `Browser`, `Route`, or a backend's entry point no longer loads it, so a change to that module can't keep a program that never touches an archive from loading. These operations fail with the same errors as before.
