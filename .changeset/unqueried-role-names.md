---
"@usestrider/browser": minor
---

Leave out of a name from content what Chromium leaves out for the roles it knows and role queries don't, such as `comment`, `suggestion`, `sectionheader`, `sectionfooter`, `doc-chapter`, `doc-abstract`, and `doc-tip`. In a button, link, heading, `<label>`, and the like, `one<span role="comment">word</span>two` now reads `onetwo`, not `onewordtwo`. Such an element's `aria-label` still counts, and its `title`, except a `suggestion`'s. The first of these tokens now decides over a later one, so `role="comment button"` gives no content to the name around it. A native `<input>` or `<textarea>` still gives its value, and through `aria-labelledby` or `aria-describedby` every descendant still counts. A role query or name assertion that matched the old name no longer matches, and snapshots show the new names. Which role an element has for `getByRole`, role assertions, and snapshots doesn't change: `<a href="#fn1" role="doc-noteref">` is still a `link`.
