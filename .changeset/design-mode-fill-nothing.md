---
"@usestrider/browser": minor
---

In a design-mode document, `fill` and `clear` now fail with `BackendFailure` when nothing was inserted or deleted
because the element stopped taking text first, as when the page turns design mode off in its `beforeinput` handler.
They reported success, leaving the text unchanged: a fill with text on Chromium and stock WebKit, and an empty fill or
`clear` on every browser. A fill with text fails with `method: "insertText"`, an empty one with `method: "input"`. To
have the page's own handler change the text, cancel `beforeinput`.
On stock WebKit, an ordinary `fill` now also fails when an earlier window listener stops `beforeinput` and leaves the
element unable to take text.
