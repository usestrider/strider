---
"@usestrider/browser": patch
---

On Chromium, PDFs of one page asked for together now all print. Chromium left a print unanswered when a second one of
the same page was sent before its answer, so that caller waited out its deadline. Prints of one Chromium page, by
`page.pdf` and `page.pdfStream`, now run one at a time: each waits, within its own deadline, until Chromium has
answered the one before it or that one's command has timed out, even if its caller was interrupted or timed out. Prints
of different pages, and screenshots, still run alongside.
