---
"@usestrider/browser": minor
---

On Firefox, `page.back()` and `page.forward()` no longer return `None` after 1 s when the page is slow to load or adds
a history entry as it shows: they wait for it within the operation's deadline. They return `None` only when there is no
such history entry, and fail with the browser's error if Firefox rejects the traversal otherwise. Dismissing a
`beforeunload` prompt fails them with `NavigationCanceled`.
