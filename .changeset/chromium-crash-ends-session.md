---
"@usestrider/browser": patch
---

On Chromium, when a page or an out-of-process frame crashes, Strider now ends its protocol session, with the
sessions under it. Commands still waiting on it when it ends, such as a recording's capture after a navigation, and
any sent after that, such as a viewport restore when the page is released, settle then instead of each waiting out
its deadline; an operation that already had an error of its own, such as a navigation's `net::ERR_ABORTED`, keeps it.
A crashed frame's session ends as soon as the crash is handled. A crashed page's ends once the page is reported as
crashed: while another page's response is still waiting for its headers, a command on the crashed page can stay
pending until that response is released or the command reaches its own deadline.
A crashed page's workers and frames end with `PageCrashed`, and a crashed out-of-process frame leaves its page open.
`Protocol.SessionEnded`'s `why` adds `crashed`.
