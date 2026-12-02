---
"@usestrider/browser": patch
---

Firefox launches now write `accessibility.tagged_pdf_output.enabled` as `false`, unless the launch profile, the launch's `prefs`, or a line of the caller's own in a kept profile's `user.js` sets it. Firefox's PDFs are now untagged, as `page.pdf` asks for there, and a print no longer builds an accessibility tree of the page, which Firefox's parent process could refuse, killing the page's process mid-print.
