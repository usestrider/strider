---
"@usestrider/browser": minor
---

Text in names follows a `::first-letter` rule that leaves `text-transform` alone, such as one that only colors the letter, as browsers do: the letter and the rest change case separately. With such a rule, an uppercased Greek `ήτα` is now named `ΉΤΑ`, not `ΗΤΑ`, and the rule also keeps an outer block's `::first-letter` transform from reaching past its block. A locator or expectation that matched the old name exactly no longer matches it.
