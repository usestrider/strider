---
"@usestrider/browser": minor
---

An action's `modifiers` are now exactly its gesture's modifiers, replacing the ones held, as Playwright's are. A click, press, hover, drag, or tap that names `modifiers` releases the held modifier keys the list leaves out before its gesture and presses them again after, so `click({ modifiers: [] })` while Shift is held is a plain click, and `press("a", { modifiers: [] })` types `a`. Leaving `modifiers` out still carries what is held. A character its layout types with Shift, such as `"A"`, still gets Shift. If the gesture fails or times out, the lifted keys are pressed again at once. A hover with `modifiers` now presses their keys around it, as the other actions do. This breaks a call that passes `modifiers` while another modifier is held and relied on keeping it.
