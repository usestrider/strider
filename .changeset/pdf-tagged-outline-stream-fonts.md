---
"@usestrider/browser": minor
---

Add `tagged`, `outline`, and `waitForFonts` to `Page.PdfOptions`, and `page.pdfStream`. `tagged: true` prints an
accessible PDF with its structure tags, and `outline: true` adds an outline of the document's headings, built from
those tags, so it needs `tagged: true` and fails with `InvalidInput` without it; both are sent to Chromium explicitly
and are `Unsupported` on Firefox (`pdf.tagged`, `pdf.outline`). `pdfStream` returns the PDF as a stream of bytes: on
Chromium the chunks are read as the stream is pulled and the browser's handle is closed when the stream ends, fails,
or is interrupted; on Firefox the stream is the whole document in one chunk.

`pdf` and `pdfStream` now wait by default, under the deadline in force, until the page's fonts have finished loading,
loaded or failed (`document.fonts.ready`), before printing, so a page whose font never loads now fails with
`Timeout` where it printed before. `waitForFonts: false` skips that wait and keeps the old timing, though the
browser's print may still wait on its own: Firefox's waits for a font still loading.

Cleanup that runs apart from an operation, such as releasing what the browser holds after the operation ended, now
waits for its replies under the protocol client's own timeout rather than the deadline of the adapter call it started
from.
