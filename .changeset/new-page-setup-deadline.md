---
"@usestrider/browser": patch
---

`newPage` and a launch no longer lose a new tab when one of its setup commands is
answered later than `Protocol.CommandTimeout`: each waits at least until the
operation's deadline, and a launch waits the same way for the service and
shared workers its browser already has. A tab whose setup hasn't finished when
`newPage` times out is closed: at that deadline on Chromium and stock WebKit, and
on Firefox once its setup gives up. With a launch deadline longer than
`CommandTimeout`, a worker that never answers now fails the launch at its
deadline. `newPage` on stock WebKit also no longer gives up on finding its window
after about 5 s when another page is announced first: it looks until its
deadline, or until the window is gone.
