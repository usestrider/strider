---
"@usestrider/browser": patch
---

Add `tagged`, `outline`, and `waitForFonts` to `Page.PdfOptions`, and `page.pdfStream`. `tagged: true` prints an
accessible PDF with its structure tags, and `outline: true` adds an outline of the document's headings, built from
those tags, so it needs `tagged: true` and fails with `InvalidInput` without it; both are sent to Chromium explicitly
and are `Unsupported` on Firefox (`pdf.tagged`, `pdf.outline`). `pdf` and `pdfStream` now wait, under the deadline in
force, for the page's fonts to finish loading (`document.fonts.ready`) before printing; `waitForFonts: false` prints at
once, except on Firefox, whose print waits for a font still loading. `pdfStream` returns the PDF as a stream of bytes:
on Chromium the chunks are read as the stream is pulled and the browser's handle is closed when the stream ends,
fails, or is interrupted; on Firefox the stream is the whole document in one chunk.
