---
"@usestrider/browser": minor
---

On stock WebKit, `fill`, `clear`, `focus`, `press`, `pressSequentially`, and `selectText` now focus an element in a
cross-origin frame: the step that focuses it runs as a user gesture, which WebKit requires there, and the page sees
user activation from it.

Some calls that succeeded before, sending their input to whichever element had the focus, now fail with `WrongElement`
and send nothing:

- `press` and `pressSequentially` on an element that can't take the focus, or whose focus handler moves it, while
  another element has it. With nothing specific focused, the keys are still sent, so `press("Escape")` on a
  plain `<div>` works as before: they go where the browser sends them, usually the page's `body`, or the root element
  (`<html>`) when it has the focus.
- `fill` and `clear` on an element that can't keep the focus with its checks turned off, as one with
  `visibility: hidden`, an inert one, or a disabled one, or whose focus handler moves the focus elsewhere.

The same holds in each document above an element in a frame, as when a focus handler moves the focus out of the frame.

To migrate, act on the element that takes the focus, or focus it first. To send keys to whichever element has the
focus, use `page.keyboard.press` or `page.keyboard.pressSequentially`.

On Firefox and stock WebKit, a `fill` also fails with `BackendFailure` (`method: "insertText"`) when the page's editing
command reports that it inserted nothing. Chromium's command reports nothing, and stock WebKit's can report an
insertion into an element that took none, such as one a `beforeinput` handler made uneditable, so there such
a fill still succeeds unchanged.
