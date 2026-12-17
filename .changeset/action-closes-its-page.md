---
"@usestrider/browser": patch
---

A locator action whose own input closes its page now completes: a click on a button whose `click` handler calls
`window.close()` no longer fails with `TargetGone` on Firefox, or now and then with `unknown: Rejected (The session
ended: detached)` on Chromium, and a `fill` whose `input` handler closes the page no longer fails with `Rejected
(The insertion guard could not confirm the native input)`. This holds for `click`, `dblclick`, `tap`, `hover`,
`dragTo`, `check`, `uncheck`, `fill`, `clear`, `press`, and `pressSequentially`; `selectOption`, which returns the
values it selected, fails with `TargetGone`. An action whose page closes before the browser takes all of its input,
such as a click whose press closes the page on Firefox and stock WebKit, fails with `TargetGone` and the page's close
reason instead of a protocol error. So does a `clear` that presses Delete, as in a text input, when an `input`
handler closes the page on those two browsers, since the deletion fires `input` before the key's release; on Chromium
it completes. A `clear` that sets the value directly, as in a date input, completes on all three. On stock WebKit, a
guarded `fill` (a non-input, non-textarea element in a `designMode` document) in an unbootstrapped initial document
(such as an initial `window.open()` popup before navigation) that already has undo history still fails with `TargetGone`
and the page's close reason if earlier capture listeners hide both `beforeinput` and `input` via a saved or
non-configurable (or non-function/accessor) `Event.prototype.stopImmediatePropagation` and the page closes during the
fill.
