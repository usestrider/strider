---
"@usestrider/browser": minor
---

On stock WebKit, `fill`, `clear`, `focus`, `press`, `pressSequentially`, and `selectText` now focus an element in a
cross-origin frame: the step that focuses it runs as a user gesture, which WebKit requires there, and the page sees
user activation from it.

`fill`, `clear`, `press`, and `pressSequentially` now fail with `WrongElement`, sending nothing, when the element
doesn't keep the focus, as a hidden, inert, or disabled element whose check was turned off, instead of sending the
input to whichever element has the focus. On Firefox and stock WebKit, a `fill` also fails with `BackendFailure`
(`method: "insertText"`) when the page's editing command reports that it inserted nothing. Chromium's command
reports nothing, and stock WebKit's can report an insertion into an element that took none, so there such a fill
still succeeds unchanged.
