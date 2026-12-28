---
"@usestrider/browser": patch
---

Continue a word in a `capitalize` name past a block inside an inline element, as Chromium does: `one<span><b style="display:block">word</b></span>two` is now named `One Word two`, not `One Word Two`. This holds for a block `::before` or `::after` too. A `display: ruby`, `ruby-base`, or `inline list-item` box is now read as the inline box it is, so `one<ruby>two</ruby>` is named `Onetwo`, not `OneTwo`.
