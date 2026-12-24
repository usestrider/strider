---
"@usestrider/browser": minor
---

`fill` now fails with `BackendFailure` (`method: "insertText"`) on every browser when none of its text went in
because the element stopped taking text first: the page replaced it, made it read-only or non-editable as it took
focus or in its own `beforeinput` handler, or the `editable` check was turned off for a read-only field. Chromium
reported success in all of these, and stock WebKit in the `beforeinput` case, leaving the element unchanged. Fill the
element the page settles on, or wait for it to be ready, before filling; to have the page's own handler write the
text, cancel `beforeinput`. On Chromium, a canceled `beforeinput` that an earlier listener hides can still go unseen
in a document that was open before Strider attached or that `document.open()` rewrote.
