---
"@usestrider/browser": minor
---

Leave out of a name from content what Chromium leaves out for the roles it knows and role queries don't, such as `comment`, `suggestion`, `sectionheader`, `sectionfooter`, `doc-chapter`, `doc-abstract`, and `doc-tip`. In a button, link, heading, `<label>`, and the like, `one<span role="comment">word</span>two` now reads `onetwo`, not `onewordtwo`. Such an element's `aria-label` still counts, and its `title`, except a `suggestion`'s that can't take focus. The first of these tokens now decides over a later one, so `role="comment button"` gives no content to the name around it, and the spaces a `<br>` or a box adds go by it too.

Some names now go by the element rather than its role, as in Chromium, with or without these roles. A native `<input>` or `<textarea>` with text in it gives that text (`<textarea role="combobox">` included), but for a password field and, inside a hidden `aria-labelledby` or `aria-describedby` target, a disabled `search` or `number` field with a `none` or `presentation` role, and an empty one whose role isn't a control's goes on to its title or placeholder. A `<select>`, `<meter>`, or `<progress>` whose role isn't a control's, such as `<select role="button">`, gives none of what it holds, even through `aria-labelledby` or `aria-describedby`; a `<progress>` inside `display: none` still does, and so does a disabled `<select role="none">` or `presentation` one unless a reference names it itself. Otherwise every descendant still counts through a reference.

A role query or name assertion that matched the old name no longer matches, and snapshots show the new names. Which role an element has for `getByRole`, role assertions, and snapshots doesn't change: `<a href="#fn1" role="doc-noteref">` is still a `link`.
