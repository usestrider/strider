---
"@usestrider/browser": minor
---

Text in names follows a `::first-letter` rule that leaves `text-transform` alone, such as one that only colors the letter, as Chromium does: the letter and the rest change case separately. With such a rule, an uppercased Greek `ήτα` is now named `ΉΤΑ`, not `ΗΤΑ`, and the rule also keeps an outer block's `::first-letter` transform from reaching past its block. Firefox and WebKit see only a rule that changes an inherited property, such as color or font size, so they still miss one that sets only a margin, background, float, or border, and one that gives the letter nothing new, such as bold on a bold heading. In a heading that comes first in its parent, WebKit also misses such a rule where the letter is generated or slotted, where the text is directly in a shadow root, or where the text isn't visible. A locator or expectation that matched the old name exactly no longer matches it.
