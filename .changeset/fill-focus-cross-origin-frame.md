---
"@usestrider/browser": minor
---

On stock WebKit, `fill`, `clear`, `focus`, `press`, `pressSequentially`, and `selectText` now focus an element in a
cross-origin frame: the step that focuses it runs as a user gesture, which WebKit requires there, and the page sees
user activation from it.

`fill`, `clear`, `press`, and `pressSequentially` now fail with `WrongElement`, sending nothing, when the element
doesn't keep the focus, as an element with `visibility: hidden`, an inert one, or a disabled one whose check was
turned off, or when a frame above it doesn't have the focus on the frame that leads to it, as when a focus handler
moved the focus out of the element's frame, instead of sending the input to whichever element has the focus. On Firefox and stock WebKit, a `fill` also fails with `BackendFailure`
(`method: "insertText"`) when the page's editing command reports that it inserted nothing. Chromium's command
reports nothing, and stock WebKit's can report an insertion into an element that took none, so there such a fill
still succeeds unchanged.
