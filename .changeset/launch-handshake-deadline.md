---
"@usestrider/browser": patch
---

A launch's commands that connect to the browser now wait for their replies until the launch's deadline, not for
`Protocol.CommandTimeout`, so a slow browser no longer fails a launch that has time left. A command still unanswered
at the deadline fails the launch with `Deadline.Timeout` naming it, rather than `ConnectionFailed`. Attaching is
unchanged.
