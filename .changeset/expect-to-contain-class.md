---
"@usestrider/browser": patch
---

Add `Expect.toContainClass`, which retries until the one match's class list holds every class name in a string, in
any order, or, given a list, until as many elements match as the list has entries, each holding its entry's class
names in order. The names are split on ASCII whitespace, as the `class` attribute is, so other whitespace, such as a
nonbreaking space, is part of a name.
