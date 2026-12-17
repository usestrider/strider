---
"@usestrider/browser": minor
---

Closing a Firefox launched in a `userDataDir` now takes back the preferences the launch wrote there: the launch profile's, Strider's own, such as the headless pointer's, and `prefs`. Each gets the value it had before, or is unset, and Strider's blocks leave `user.js`. Before, Firefox saved them into the directory's `prefs.js`, so a later launch there kept them, and a value of yours that the launch overrode was lost. Cookies, storage, history, and preferences changed to another value while Firefox ran are kept. If the program is killed first, or taking them back fails, which doesn't fail the close, the next launch in that directory takes them back. A launch now fails with `ConnectionFailed`, at the stage `refused`, when the directory's `user.js` or `prefs.js` exists but can't be read. To keep a preference for every launch in a directory, set it in the directory's own `user.js`.
