---
"@usestrider/browser": patch
---

On Chromium, when a page or an out-of-process frame crashes, Strider now ends its protocol session, with the
sessions under it. Commands still waiting on it, such as a recording's capture after a navigation, and any sent to
it after, such as a viewport restore when the page is released, settle at once instead of each waiting out its
deadline; an operation that already had an error of its own, such as a navigation's `net::ERR_ABORTED`, keeps it.
A crashed page's workers and frames end with `PageCrashed`, and a crashed out-of-process frame leaves its page open.
`Protocol.SessionEnded`'s `why` adds `crashed`.
