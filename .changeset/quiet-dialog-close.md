---
"@usestrider/browser": patch
---

On stock WebKit, closing a page no longer takes about 30 seconds while a dialog is open on it, or on a popup of its context that Strider
has sent input to, or while its script never yields and it has no init script, route, or emulation of its own. A setting held
longer than the budget of the call that made it, such as an emulated color scheme or a route, is now taken back when
its scope closes, and a release that fails is logged.
