---
"@usestrider/browser": minor
---

An action's `modifiers` are now exactly its gesture's modifiers, replacing the ones held, as Playwright's are. A click, press, hover, drag, or tap that names `modifiers` releases the held modifier keys the list leaves out before its gesture and presses them again after, so `click({ modifiers: [] })` while Shift is held is a plain click, and `press("a", { modifiers: [] })` types `a`. Leaving `modifiers` out still carries what is held. On stock WebKit, a pointer action whose gesture has no modifiers is no longer refused for a held modifier. A hover with `modifiers` now presses their keys around it, as the other actions do. This breaks a call that passes `modifiers` while another modifier is held and relied on keeping it.
