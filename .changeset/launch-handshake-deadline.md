---
"@usestrider/browser": patch
---

The commands a launch sends to connect to its browser now wait for their replies until the launch's deadline, not
for `Protocol.CommandTimeout`, so a slow reply to one no longer fails a launch that has time left. One still
unanswered at the deadline fails the launch with `Deadline.Timeout` naming it, rather than `ConnectionFailed`.
Setting up a tab isn't one of these commands, and attaching is unchanged.
