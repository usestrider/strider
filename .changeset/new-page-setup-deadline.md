---
"@usestrider/browser": patch
---

`newPage` and a launch no longer lose a new tab when one of its setup commands is answered later than
`Protocol.CommandTimeout`: each waits until the operation's deadline if that is later, and a launch waits the same way
for the service and shared workers its browser already has. On Chromium, a tab whose setup hasn't finished when
`newPage` times out is closed. With a launch deadline longer than `CommandTimeout`, a worker that never answers now fails the launch at
its deadline.
