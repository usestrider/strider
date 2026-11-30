---
"@usestrider/browser": patch
---

Add `clickCount` to `Locator.click`, for triple clicks; `steps` to `Locator.click`, `Locator.dblclick` and `Mouse.click`, the moves from the pointer's position before the press; and the `"back"` and `"forward"` buttons to `Mouse.Button`, which a page sees as `MouseEvent.button` 3 and 4. `dblclick` takes the new `Locator.DblclickOptions`, which has no `clickCount`. The new capability `input.sideButtons` says which backends can send the back and forward buttons: on stock WebKit, whose Automation delivers them as the middle button, a click or hold with either fails with `Unsupported` before anything is sent.
