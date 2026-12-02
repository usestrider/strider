---
"@usestrider/browser": patch
---

On Firefox, a `goto` or `reload` now ends once Firefox reports its navigation's outcome, even if Firefox never
answers the navigation command. Firefox 158 can leave the command unanswered when the previous page's `load` fires
just as a navigation that fails starts, such as one to a host that doesn't resolve; the `goto` then waited until its
deadline instead of failing with the navigation's error.
