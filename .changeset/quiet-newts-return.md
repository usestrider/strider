---
"@usestrider/browser": patch
---

On Firefox, `page.back()` and `page.forward()` no longer time out where the history entry moves only an iframe. They return the iframe's navigation, whose `frame` is the iframe's id, and a dismissed `beforeunload` prompt in the iframe fails them with `NavigationCanceled`.
