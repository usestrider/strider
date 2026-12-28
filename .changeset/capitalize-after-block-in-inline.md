---
"@usestrider/browser": minor
---

Continue a word in a `capitalize` name past a block inside an inline element, as Chromium does: `one<span><b style="display:block">word</b></span>two` is now named `One Word two`, not `One Word Two`. This holds for a block `::before` or `::after` too. A `display: ruby`, `ruby-base`, or `inline list-item` box is now read as the inline box it is, so `one<ruby>two</ruby>` is named `Onetwo`, not `OneTwo`. White space that `white-space` preserves after a block now ends the word in an inline-block too, so `one<span style="display:inline-block;white-space:pre"><b style="display:block">word</b> </span>two` is named `One Word Two`, not `One Word two`. A role query with an `exact` or case-sensitive regular-expression `name`, or a case-sensitive name assertion, that matched the old name's case no longer does, and snapshots show the new one.
