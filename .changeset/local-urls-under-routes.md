---
"@usestrider/browser": patch
---

On Firefox, with a route in place, loading a `data:` page, a `data:` iframe, or a page with a `data:` icon no longer makes Strider send a command that Firefox rejects, which could delay the next call by tens of milliseconds.
