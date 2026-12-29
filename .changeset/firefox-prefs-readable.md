---
"@usestrider/browser": minor
---

Firefox launch preferences that Firefox dropped without a word now apply or fail the launch. A tab, backspace, or form
feed in a name or string applies. A number that isn't a whole one within 32 bits, such as `1.5`, and a name or string
with a NUL character or half of a surrogate pair, fail the launch with `InvalidInput`. A launch given such a value used
to start, so give a decimal preference as a string, such as `"1.5"`.
