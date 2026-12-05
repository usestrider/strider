---
"@usestrider/browser": patch
---

On Chromium, a page whose renderer crashes now ends its protocol session with it, so a command in flight on the
page, such as a `goto` or a recording's capture, and the page's release fail at once with `PageCrashed` instead of
each waiting out its deadline. `Protocol.SessionEnded`'s `why` adds `crashed`.
