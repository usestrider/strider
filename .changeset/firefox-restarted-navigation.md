---
"@usestrider/browser": patch
---

On Firefox, a `goto` that starts while the previous page is still loading, such as just after a navigation that
failed on a certificate error, now commits instead of failing as superseded. Firefox can restart that navigation
under a second identity that commits the first one's response without a request of its own; it was taken for a
new navigation unless a late `load` of the previous page came first.
